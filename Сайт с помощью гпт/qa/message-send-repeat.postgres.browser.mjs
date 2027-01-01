import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

async function seedConversations(db, role) {
  const { rows: [{ id: studentId }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  const { rows: [{ id: teacherId }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель') RETURNING id",
  );
  const password = randomBytes(24).toString("hex");
  const passwordHash = createHash("sha256").update(password).digest("hex");
  await db.query("INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, 'fixture-student', $2)",
    [studentId, passwordHash]);
  await db.query("INSERT INTO staff_accounts (role, teacher_id, login, password_hash) VALUES ('Teacher', $1, 'fixture-teacher', $2)",
    [teacherId, passwordHash]);
  let curatorId = null;
  let adminId = null;
  if (role === "Curator") {
    const { rows: [curator] } = await db.query(
      "INSERT INTO curators (first_name, last_name) VALUES ('Тестовый', 'Куратор') RETURNING id",
    );
    curatorId = curator.id;
    await db.query("INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, 'fixture-curator', $2)",
      [curatorId, passwordHash]);
  } else if (role === "Admin") {
    const { rows: [admin] } = await db.query(
      "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Тестовый', 'Администратор', 'fixture-admin', $1) RETURNING id",
      [passwordHash],
    );
    adminId = admin.id;
  }
  const peer = role === "Student" ? "Teacher" : role;
  const { rows } = await db.query(
    `INSERT INTO chats (student_id, teacher_id, curator_id, admin_id, chat_type, target_role, title)
     VALUES ($1, $2, $3, $4, $5, $6, 'Исходный чат'),
            ($1, $2, $3, $4, $5, $6, 'Соседний чат')
     RETURNING id`,
    [studentId, peer === "Teacher" ? teacherId : null, curatorId, adminId, "Student" + peer, peer],
  );
  return { password, chatId: rows[0].id, otherId: rows[1].id };
}

async function signIn(page, origin, role, password) {
  const student = role === "Student";
  await page.goto(origin + "/#account");
  await page.getByRole("tab", { name: student ? "Ученик" : "Команда", exact: true }).click();
  const form = page.locator(student ? "#login-form" : "#staff-login-form");
  if (!student) await form.getByRole("combobox", { name: /^Роль/ }).selectOption(role);
  await form.getByLabel("Логин").fill("fixture-" + role.toLowerCase());
  await form.getByLabel("Пароль").fill(password);
  const endpoint = student ? "/api/auth/login" : "/api/staff/login";
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === origin + endpoint && response.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  await page.goto(origin + (student ? "/#messages" : "/#staff-messages"));
}

async function verifyRepeat(page, db, origin, role) {
  const { password, chatId, otherId } = await seedConversations(db, role);
  await signIn(page, origin, role, password);

  const endpoint = origin + "/api/messages";
  const input = page.locator("#message-form textarea");
  const submit = page.locator("#message-form [type=submit]");
  const thread = page.locator("#message-list");
  const status = page.locator("#message-send-status");
  const openChat = (id) => page.locator(`[data-conversation-id="${id}"]`).click();
  const messageCount = async (id, text) => (await db.query(
    "SELECT count(*)::int AS count FROM chat_messages WHERE chat_id = $1 AND message_text = $2", [id, text],
  )).rows[0].count;
  const waitForStatus = (expected) => status.filter({ hasText: expected }).waitFor();
  const refresh = async (id) => {
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url().startsWith(endpoint + "?")
        && new URL(response.url()).searchParams.get("conversationId") === String(id)),
      page.locator("#messages-refresh-button").click(),
    ]);
    assert.ok(response.ok());
  };
  const duplicateText = "Проверка потери подтверждения";
  const offlineText = "Проверка сбоя до сохранения";
  const bubble = (text) => thread.getByText(text, { exact: true });
  const posts = [];
  let failure = "after-write";
  await page.route(endpoint, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push(route.request().postDataJSON());
    const mode = failure;
    failure = null;
    if (mode === "before-write") return route.abort("connectionreset");
    if (mode === "forbidden") return route.fulfill({ status: 403, json: {} });
    if (mode === "after-write" || mode === "503-after-write") {
      const result = await route.fetch();
      if (result.status() !== 201) return route.fulfill({ response: result });
      if (mode === "503-after-write") return route.fulfill({ status: 503, json: {} });
      return route.abort("connectionreset");
    }
    return route.continue();
  });

  await openChat(chatId);
  await input.fill(duplicateText);
  await submit.click();
  await waitForStatus("Доставка не подтверждена");
  assert.equal(await messageCount(chatId, duplicateText), 1);

  await refresh(chatId);
  await bubble(duplicateText).waitFor();
  assert.equal(await input.inputValue(), duplicateText);
  await openChat(otherId);
  await thread.getByText("В этом чате пока нет сообщений.").waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await messageCount(otherId, duplicateText), 0);
  await openChat(chatId);
  await bubble(duplicateText).waitFor();
  assert.equal(await input.inputValue(), duplicateText);

  await submit.click();
  await waitForStatus("Сообщение отправлено");
  await refresh(chatId);
  assert.equal(await messageCount(chatId, duplicateText), 1, "The manual retry duplicated a saved message");
  assert.equal(await bubble(duplicateText).count(), 1);
  assert.equal(await input.inputValue(), "");
  assert.ok(posts[0].attemptId);
  assert.equal(posts[1].attemptId, posts[0].attemptId);

  await input.fill(duplicateText);
  await page.locator("#message-form").evaluate((form) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await waitForStatus("Сообщение отправлено");
  await refresh(chatId);
  assert.equal(posts.length, 3, "A second click started another request while the first was pending");
  assert.notEqual(posts[2].attemptId, posts[0].attemptId);
  assert.equal(await messageCount(chatId, duplicateText), 2);
  await bubble(duplicateText).nth(1).waitFor();
  assert.equal(await bubble(duplicateText).count(), 2);

  failure = "before-write";
  await input.fill(offlineText);
  await submit.click();
  await waitForStatus("Доставка не подтверждена");
  assert.equal(await messageCount(chatId, offlineText), 0);
  assert.equal(await input.inputValue(), offlineText);
  await submit.click();
  await waitForStatus("Сообщение отправлено");
  await refresh(chatId);
  assert.equal(posts[4].attemptId, posts[3].attemptId);
  assert.equal(await messageCount(chatId, offlineText), 1);
  await bubble(offlineText).waitFor();
  assert.equal(await bubble(offlineText).count(), 1);
  assert.equal(await messageCount(otherId, offlineText), 0);

  // A rejected write and a lost acknowledgement need different database assertions.
  for (const [mode, expectedRows, notice] of [
    ["forbidden", 0, "Сообщение отклонено. Черновик сохранён."],
    ["503-after-write", 1, "Доставка не подтверждена"],
  ]) {
    const text = "Проверка " + mode;
    const before = posts.length;
    failure = mode;
    await input.fill(text);
    await submit.click();
    await waitForStatus(notice);
    assert.equal(await messageCount(chatId, text), expectedRows);
    assert.equal(await input.inputValue(), text);
    assert.equal(posts.length, before + 1);
    await submit.click();
    await waitForStatus("Сообщение отправлено");
    await refresh(chatId);
    assert.equal(posts.length, before + 2);
    assert.ok(posts[before].attemptId);
    assert.equal(posts[before + 1].attemptId, posts[before].attemptId);
    assert.equal(await messageCount(chatId, text), 1);
    assert.equal(await messageCount(otherId, text), 0);
    await bubble(text).waitFor();
    assert.equal(await bubble(text).count(), 1);
    assert.equal(await input.inputValue(), "");
  }
}

test("retry saves one message per explicit attempt", { timeout: 180_000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-dev-shm-usage"],
  });
  try {
    t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
    for (const role of ["Student", "Teacher", "Curator", "Admin"]) {
      for (const width of [390, 1440]) {
        await t.test(`${role} · ${width} CSS px`, async () => {
          await withTemporaryDatabase("message_send_repeat", (db, url) => withApp(url, async (origin) => {
            const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
            try {
              await context.route("**/*", (route) =>
                new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
              const page = await context.newPage();
              page.setDefaultTimeout(7500);
              await verifyRepeat(page, db, origin, role);
            } finally {
              await context.close();
            }
          }));
        });
      }
    }
  } finally {
    await browser.close();
  }
});
