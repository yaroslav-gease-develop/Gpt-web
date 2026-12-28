import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

async function seed(db) {
  const password = randomBytes(18).toString("hex");
  const passwordHash = createHash("sha256").update(password).digest("hex");
  const { rows: students } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Первый'), ('Тестовый', 'Второй') RETURNING id",
  );
  for (const [index, student] of students.entries()) {
    await db.query("INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, $2, $3)",
      [student.id, `fixture-unread-${index}`, passwordHash]);
  }
  const { rows: [{ id: teacher }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель') RETURNING id",
  );
  const { rows: [{ id: chatId }] } = await db.query(
    `INSERT INTO chats (student_id, teacher_id, chat_type, target_role, title)
     VALUES ($1, $2, 'StudentTeacher', 'Teacher', 'Тестовый чат') RETURNING id`,
    [students[0].id, teacher],
  );
  await db.query(
    `INSERT INTO chat_messages (chat_id, sender_role, sender_name, sender_student_id, message_text)
     VALUES ($1, 'Teacher', 'Тестовый преподаватель', NULL, 'Контрольное сообщение'),
            ($1, 'Student', 'Тестовый первый', $2, 'Своё сообщение'),
            ($1, 'System', 'Система', NULL, 'Системное сообщение')`,
    [chatId, students[0].id],
  );
  return { password, students, chatId };
}

async function signIn(page, index, password) {
  const form = page.locator("#login-form");
  await form.getByLabel("Логин").fill(`fixture-unread-${index}`);
  await form.getByLabel("Пароль").fill(password);
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/login"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  return response.json();
}

async function verify(page, db, origin, t, width) {
  const fixture = await seed(db);
  const historyRequests = [];
  const countPath = "/api/messages/unread-count";
  const historyPath = "/api/messages";
  const isResponse = (path) => (response) => new URL(response.url()).pathname === path;
  const badge = page.locator("[data-open-messages] .side-link__badge").first();
  const badgeCount = (value) => badge.filter({ hasText: new RegExp(`^${value}$`) }).waitFor({ state: "attached" });
  const reads = async () => (await db.query("SELECT COUNT(*)::int AS count FROM chat_reads")).rows[0].count;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === historyPath) historyRequests.push(request);
  });
  await page.route("**/*", (route) =>
    route.request().url().startsWith(origin + "/") ? route.continue() : route.abort(),
  );

  const unauthorized = await page.request.get(origin + countPath);
  assert.equal(unauthorized.status(), 401);
  let releaseCount;
  const delayedCount = new Promise((resolve) => { releaseCount = resolve; });
  let countRequested;
  const countStarted = new Promise((resolve) => { countRequested = resolve; });
  const delayFirstCount = async (route) => {
    countRequested();
    await delayedCount;
    await route.continue();
  };
  await page.route(`**${countPath}`, delayFirstCount, { times: 1 });
  await page.goto(origin + "/#account");
  const countResponse = page.waitForResponse(isResponse(countPath));
  page.setDefaultTimeout(7500);
  const firstProfile = await signIn(page, 0, fixture.password);
  await countStarted;
  assert.equal(await page.locator("#logout-button").isVisible(), true);
  assert.equal(historyRequests.length, 0);
  assert.equal(await reads(), 0);
  releaseCount();
  const firstCount = await countResponse;
  const countBody = await firstCount.body();
  assert.deepEqual(JSON.parse(countBody), { unreadTotal: 1 });
  assert.match(firstCount.headers()["cache-control"], /private, no-store/);
  await badgeCount(1);

  assert.ok(firstProfile.account.authToken);
  const fakeId = await page.request.get(origin + countPath, {
    headers: { "X-Student-Id": String(fixture.students[1].id), "X-Auth-Token": firstProfile.account.authToken },
  });
  assert.equal(fakeId.status(), 401);

  await page.route(`**${historyPath}?*`, (route) => route.abort("connectionreset"), { times: 1 });
  const messages = page.locator("[data-open-messages]:visible").first();
  if (width === 390) {
    await messages.tap();
  } else {
    await messages.focus();
    await page.keyboard.press("Enter");
  }
  const retry = page.getByRole("button", { name: "Повторить", exact: true }).filter({ visible: true });
  await retry.waitFor();
  assert.equal(historyRequests.length, 1);
  assert.equal(await reads(), 0);

  const started = performance.now();
  const [historyResponse] = await Promise.all([
    page.waitForResponse(isResponse(historyPath)),
    retry.press("Enter"),
  ]);
  assert.equal(historyResponse.status(), 200);
  await page.locator("#message-list").getByText("Контрольное сообщение", { exact: true }).waitFor();
  const elapsed = Math.round(performance.now() - started);
  assert.equal(historyRequests.length, 2);
  assert.equal((await historyResponse.json()).conversations.length, 1);
  assert.equal(await reads(), 1);
  await badgeCount(0);

  await page.goto(origin + "/#account");
  const rejection = page.waitForResponse(isResponse(countPath));
  await page.route(`**${countPath}`, (route) => route.fulfill({ status: 401, json: {} }), { times: 1 });
  await page.reload();
  assert.equal((await rejection).status(), 401);
  assert.equal(new URL(page.url()).hash, "#account");
  await db.query(
    "INSERT INTO chat_messages (chat_id, sender_role, sender_name, message_text) VALUES ($1, 'Teacher', 'Тестовый преподаватель', 'Новое сообщение')",
    [fixture.chatId],
  );
  let releasePreviousCount;
  const previousCountHeld = new Promise((resolve) => { releasePreviousCount = resolve; });
  let resolvePreviousCount;
  let rejectPreviousCount;
  const previousCountReady = new Promise((resolve, reject) => {
    resolvePreviousCount = resolve;
    rejectPreviousCount = reject;
  });
  let finishPreviousCount;
  const previousCountFinished = new Promise((resolve) => { finishPreviousCount = resolve; });
  await page.route(`**${countPath}`, async (route) => {
    try {
      const response = await route.fetch({ timeout: 5000 });
      resolvePreviousCount(await response.json());
      await previousCountHeld;
      await route.fulfill({ response });
    } catch (error) {
      rejectPreviousCount(error);
    } finally {
      finishPreviousCount();
    }
  }, { times: 1 });
  try {
    await page.reload();
    assert.deepEqual(await previousCountReady, { unreadTotal: 1 });
    await page.locator("#logout-button").click();
    await badge.waitFor({ state: "detached" });

    const secondCount = page.waitForResponse(isResponse(countPath));
    await signIn(page, 1, fixture.password);
    assert.deepEqual(await (await secondCount).json(), { unreadTotal: 0 });
    await badgeCount(0);
  } finally {
    releasePreviousCount();
  }
  await previousCountFinished;
  await badgeCount(0);
  assert.equal(historyRequests.length, 2);
  assert.equal(await reads(), 1);
  t.diagnostic(`${width} px: login badge 1 JSON / ${countBody.length} bytes; manual retry to visible history ${elapsed} ms`);
}

async function verifyBadgeAfterBack(page, db, origin, width) {
  const fixture = await seed(db);
  const historyPath = "/api/messages";
  const countPath = "/api/messages/unread-count";
  const isHistory = (response) => new URL(response.url()).pathname === historyPath;
  const badge = page.locator("[data-open-messages] .side-link__badge").first();
  const reads = async () => (await db.query("SELECT COUNT(*)::int AS count FROM chat_reads")).rows[0].count;
  const messages = async () => (await db.query("SELECT COUNT(*)::int AS count FROM chat_messages")).rows[0].count;
  const messageCount = await messages();
  let historyRequests = 0;
  let sentMessages = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === historyPath) {
      if (request.method() === "GET") historyRequests++;
      if (request.method() === "POST") sentMessages++;
    }
  });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );

  await page.goto(origin + "/#account");
  const countResponse = page.waitForResponse((response) => new URL(response.url()).pathname === countPath);
  await signIn(page, 0, fixture.password);
  assert.deepEqual(await (await countResponse).json(), { unreadTotal: 1 });
  await badge.filter({ hasText: /^1$/ }).waitFor();
  assert.equal(historyRequests, 0);
  assert.equal(await reads(), 0);

  let receiveHistory;
  let rejectHistory;
  const historyReady = new Promise((resolve, reject) => {
    receiveHistory = resolve;
    rejectHistory = reject;
  });
  let releaseHistory;
  const allowDelivery = new Promise((resolve) => { releaseHistory = resolve; });
  await page.route((url) => url.pathname === historyPath, async (route) => {
    try {
      const response = await route.fetch({ timeout: 5000 });
      receiveHistory(response.status());
      await allowDelivery;
      await route.fulfill({ response });
    } catch (error) {
      rejectHistory(error);
    }
  }, { times: 1 });

  const messageLink = page.locator("[data-open-messages]:visible").first();
  const text = page.locator("#message-list").getByText("Контрольное сообщение", { exact: true });
  try {
    await (width === 390 ? messageLink.tap() : messageLink.press("Enter"));
    assert.equal(await historyReady, 200);
    assert.equal(await reads(), 1);
    assert.equal(await text.isVisible(), false);

    await page.goBack();
    await page.waitForURL("**/#account");
    const focus = await page.evaluateHandle(() => document.activeElement);
    const delivered = page.waitForResponse(isHistory);
    releaseHistory();
    assert.equal((await delivered).status(), 200);
    await badge.filter({ hasText: /^0$/ }).waitFor();
    assert.equal(new URL(page.url()).hash, "#account");
    assert.equal(await page.locator("[data-open-account].is-active").count(), 1);
    assert.equal(await page.evaluate((element) => document.activeElement === element, focus), true);
    await focus.dispose();
    assert.equal(await text.isVisible(), false);
    assert.equal(historyRequests, 1);

    const refreshed = page.waitForResponse(isHistory);
    await page.goForward();
    assert.equal((await refreshed).status(), 200);
    await text.waitFor();
    assert.equal(await page.locator("#message-form textarea").isEnabled(), true);
    assert.equal(new URL(page.url()).hash, "#messages");
    await page.goBack();
    await page.waitForURL("**/#account");
    assert.equal(await text.isVisible(), false);
    assert.equal(historyRequests, 2);
    assert.equal(sentMessages, 0);
    assert.equal(await messages(), messageCount);
  } finally {
    releaseHistory();
  }
}

test("student badge loads separately from the authorized message history", { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-dev-shm-usage"],
  });
  try {
    for (const width of [390, 1440]) {
      await t.test(`${width} × 900`, () => withTemporaryDatabase("message_badge", async (db, url) => {
        await withApp(url, async (origin) => {
          const page = await browser.newPage({
            viewport: { width, height: 900 },
            hasTouch: width === 390,
            isMobile: width === 390,
          });
          try {
            await verify(page, db, origin, t, width);
          } finally {
            await page.close();
          }
        });
      }));
    }
  } finally {
    await browser.close();
  }
});

test("student badge refreshes when a read completes after browser Back", { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-dev-shm-usage"],
  });
  try {
    for (const width of [390, 1440]) {
      await t.test(`${width} × 900`, () => withTemporaryDatabase("message_badge_back", async (db, url) => {
        await withApp(url, async (origin) => {
          const page = await browser.newPage({
            viewport: { width, height: 900 },
            hasTouch: width === 390,
            isMobile: width === 390,
          });
          page.setDefaultTimeout(7500);
          try {
            await verifyBadgeAfterBack(page, db, origin, width);
          } finally {
            await page.close();
          }
        });
      }));
    }
  } finally {
    await browser.close();
  }
});
