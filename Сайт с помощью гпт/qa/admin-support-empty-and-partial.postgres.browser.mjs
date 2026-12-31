import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const groups = [
  ["New", "Новых обращений пока нет."],
  ["In_Progress", "Сейчас нет обращений в работе."],
  ["Resolved", "Архив обращений пока пуст."],
];
const fixtureMessage = "Синтетическое обращение без темы";

async function seedAdmin(db) {
  const login = `fixture-support-${randomBytes(8).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  await db.query(
    "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Тестовый', 'Администратор', $1, $2)",
    [login, createHash("sha256").update(password).digest("hex")],
  );
  return { login, password };
}

async function insertRequestWithoutTopic(db) {
  const student = await db.query(
    "INSERT INTO students (first_name, last_name, email) VALUES ('Тестовый', 'Ученик', 'support-fixture@example.invalid') RETURNING id",
  );
  // The checked schema allows support_requests.topic to be NULL.
  const { rows: [request] } = await db.query(
    "INSERT INTO support_requests (student_id, message_text) VALUES ($1, $2) RETURNING id, topic, status",
    [student.rows[0].id, fixtureMessage],
  );
  assert.equal(request.topic, null);
  assert.equal(request.status, "New");
  return request.id;
}

async function observeWorkspace(page, origin, action) {
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url() === `${origin}/api/staff/workspace`
      && entry.request().method() === "GET"),
    action(),
  ]);
  assert.equal(response.status(), 200);
  return response.json();
}

async function signIn(page, origin, admin) {
  await page.goto(`${origin}/#account`);
  await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator("#staff-login-form");
  await form.locator('[name="role"]').selectOption("Admin");
  await form.getByLabel("Логин").fill(admin.login);
  await form.getByLabel("Пароль").fill(admin.password);
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url() === `${origin}/api/staff/login`
      && entry.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).staff.role, "Admin");
}

async function expectVisibleOnScreen(page, control) {
  await control.scrollIntoViewIfNeeded();
  const bounds = await control.boundingBox();
  const { width, height } = page.viewportSize();
  assert.ok(bounds && bounds.x >= -1 && bounds.y >= -1
    && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1,
  "The queue control is visible within the viewport");
  assert.equal(await control.isEnabled(), true);
}

async function verifyGroups(page, queue, requestId) {
  for (const [status, emptyText] of groups) {
    const tab = queue.locator(`[data-admin-support-group="${status}"]`);
    const panel = queue.locator(`[data-admin-support-panel="${status}"]`);
    await expectVisibleOnScreen(page, tab);
    await tab.click();
    assert.equal(await tab.getAttribute("aria-pressed"), "true");
    const hasRequest = status === "New" && requestId !== undefined;
    assert.equal(await tab.locator("span").last().innerText(), hasRequest ? "1" : "0");

    await panel.waitFor({ state: "visible" });
    const cards = panel.locator("article.admin-support-card");
    assert.equal(await cards.count(), hasRequest ? 1 : 0);
    if (hasRequest) {
      const card = cards.first();
      await card.getByRole("heading", { name: "Обращение", exact: true }).waitFor();
      const open = card.getByText("Открыть обращение", { exact: true });
      await open.click();
      const message = card.locator(".admin-support-message");
      await message.waitFor();
      assert.equal(await message.innerText(), fixtureMessage);
      assert.equal(await card.locator(`[data-support-request-id="${requestId}"]`).count(), 1);
      assert.equal(await card.getByLabel("Тема").inputValue(), "");
      await expectVisibleOnScreen(page, card.getByRole("button", { name: "Сохранить / обработать" }));
    } else {
      await panel.getByText(emptyText, { exact: true }).waitFor();
    }

    assert.doesNotMatch(await panel.innerText(), /\b(?:undefined|NaN)\b/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "The queue has no horizontal page overflow");
  }
}

async function verifyQueue(page, db, origin) {
  const errors = [];
  const writes = [];
  page.setDefaultTimeout(7500);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/admin/support/")) {
      writes.push(request.method());
    }
  });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());

  const admin = await seedAdmin(db);
  const emptyWorkspace = await observeWorkspace(page, origin, () => signIn(page, origin, admin));
  assert.deepEqual(emptyWorkspace.supportRequests, []);
  const openQueue = () => page.locator('[data-staff-page="support"]:visible').first().click();
  await openQueue();
  const queue = page.getByRole("region", { name: "Очередь обращений" });
  await queue.waitFor();
  await verifyGroups(page, queue);

  const requestId = await insertRequestWithoutTopic(db);
  const populatedWorkspace = await observeWorkspace(page, origin, () => page.reload());
  assert.deepEqual(populatedWorkspace.supportRequests.map(({ supportRequestId, status, topic }) =>
    ({ supportRequestId, status, topic })), [{ supportRequestId: requestId, status: "New", topic: null }]);
  if (!(await queue.isVisible())) await openQueue();
  await verifyGroups(page, queue, requestId);
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  const { rows } = await db.query("SELECT id, topic, status, admin_note FROM support_requests");
  assert.deepEqual(rows, [{ id: requestId, topic: null, status: "New", admin_note: null }]);
}

test("admin support queue shows empty states and a request without a topic using PostgreSQL",
  { timeout: 120_000 }, async (suite) => {
    for (const width of [360, 1440]) {
      await suite.test(`${width} CSS px`, async (scenario) => {
        await withTemporaryDatabase("admin_support_empty", async (db, url) => {
          await withApp(url, async (origin) => {
            const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
            try {
              scenario.diagnostic(`Chromium ${browser.version()}`);
              const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
              await verifyQueue(page, db, origin);
            } finally {
              await browser.close();
            }
          });
        });
      });
    }
  });
