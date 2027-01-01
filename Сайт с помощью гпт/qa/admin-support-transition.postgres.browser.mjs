import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const queueGroups = ["New", "In_Progress", "Resolved"];
const longMessage = "Начало обращения. "
  + "Синтетическое описание ситуации для проверки полного текста. ".repeat(18)
  + "Конец обращения.";
const note = "Внутренняя заметка: проверить материалы после занятия.";

async function seedQueue(db) {
  const login = 'fixture-support-' + randomBytes(8).toString("hex");
  const password = randomBytes(24).toString("hex");
  await db.query(
    "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Тестовый', 'Администратор', $1, $2)",
    [login, createHash("sha256").update(password).digest("hex")],
  );
  const { rows: [{ id: studentId }] } = await db.query(
    "INSERT INTO students (first_name, last_name, email) VALUES ('Тестовый', 'Ученик', 'queue-fixture@example.invalid') RETURNING id",
  );

  const requests = [];
  for (const [status, prefix] of [["New", "Новое"], ["In_Progress", "В работе"], ["Resolved", "Архив"]]) {
    // Insert the newest row first, so the test cannot pass with insertion order.
    const pair = status === "New" ? [3, 0] : [5, 2];
    for (const hour of pair) {
      const target = status === "New" && hour === 0;
      const topic = target ? "Проверка длинного обращения" : prefix + " · " + (hour === pair[0] ? "позднее" : "раннее");
      const message = target ? longMessage : "Другое синтетическое обращение.";
      const created = new Date(Date.UTC(2026, 0, 1, hour)).toISOString();
      const { rows: [{ id }] } = await db.query(
        "INSERT INTO support_requests (student_id, topic, message_text, status, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [studentId, topic, message, status, created],
      );
      requests.push({ id, status, topic, hour, target });
    }
  }
  return { login, password, requests, studentId, target: requests.find(row => row.target) };
}

async function signIn(page, origin, admin) {
  await page.goto(origin + "/#account");
  await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator("#staff-login-form");
  await form.locator('[name="role"]').selectOption("Admin");
  await form.getByLabel("Логин").fill(admin.login);
  await form.getByLabel("Пароль").fill(admin.password);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/staff/login" && r.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).staff.role, "Admin");
}

async function openQueue(page) {
  const queue = page.getByRole("region", { name: "Очередь обращений" });
  if (!(await queue.isVisible())) await page.locator('[data-staff-page="support"]:visible').first().click();
  await queue.waitFor({ state: "visible" });
  return queue;
}

async function checkGroups(queue, requests) {
  for (const status of queueGroups) {
    const expected = requests.filter(r => r.status === status);
    expected.sort((a, b) => status === "Resolved" ? b.hour - a.hour : a.hour - b.hour);
    const group = queue.locator('[data-admin-support-group="' + status + '"]');
    await group.click();
    assert.equal(await group.getAttribute("aria-pressed"), "true");
    assert.equal(await group.locator("span").last().innerText(), String(expected.length));
    const panel = queue.locator('[data-admin-support-panel="' + status + '"]');
    await panel.waitFor({ state: "visible" });
    assert.deepEqual(await panel.locator("article.admin-support-card h3").allTextContents(), expected.map(r => r.topic));
  }
}

async function openRequest(queue, row, status) {
  await queue.locator('[data-admin-support-group="' + status + '"]').click();
  const panel = queue.locator('[data-admin-support-panel="' + status + '"]');
  const card = panel.locator("article.admin-support-card").filter({
    has: panel.page().getByRole("heading", { name: row.topic, exact: true }),
  });
  await card.getByText("Открыть обращение", { exact: true }).click();
  assert.equal(await card.locator(".admin-support-message").innerText(), longMessage);
  const message = await card.locator(".admin-support-message").evaluate(element => ({
    horizontalOverflow: element.scrollWidth > element.clientWidth + 1,
    verticalOverflow: element.scrollHeight > element.clientHeight + 1,
  }));
  assert.deepEqual(message, { horizontalOverflow: false, verticalOverflow: false });
  assert.equal(await card.page().evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  return card.locator('[data-support-request-id="' + row.id + '"]');
}

async function messageCounts(db) {
  const { rows: [counts] } = await db.query(
    "SELECT (SELECT count(*) FROM chat_messages)::int AS chat, (SELECT count(*) FROM live_stream_messages)::int AS streams",
  );
  return counts;
}

async function verifyTransition(page, db, origin) {
  const errors = [];
  const writes = [];
  page.setDefaultTimeout(7500);
  page.on("pageerror", error => errors.push(error.message));
  // The fixture uses only the local server. Remote assets cannot trigger real traffic.
  await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());

  const { login, password, requests, studentId, target } = await seedQueue(db);
  const beforeMessages = await messageCounts(db);
  await signIn(page, origin, { login, password });
  const queue = await openQueue(page);
  await checkGroups(queue, requests);
  const first = await openRequest(queue, target, "New");

  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === origin && url.pathname.startsWith("/api/") && !["GET", "HEAD"].includes(request.method())) {
      writes.push([request.method(), url.pathname]);
    }
  });
  await first.getByLabel("Статус").selectOption("In_Progress");
  await first.getByLabel("Заметка администратора").fill(note);
  const savePath = "/api/admin/support/" + target.id;
  const [saveResponse, refreshResponse] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + savePath && r.request().method() === "POST"),
    page.waitForResponse(r => r.url() === origin + "/api/staff/workspace" && r.request().method() === "GET"),
    first.getByRole("button", { name: "Сохранить / обработать" }).click(),
  ]);
  assert.equal(saveResponse.status(), 200);
  const saved = await saveResponse.json();
  assert.deepEqual(
    [saved.ok, saved.source, saved.supportRequestId, saved.status],
    [true, "database", target.id, "In_Progress"],
  );
  assert.equal(refreshResponse.status(), 200);
  target.status = "In_Progress";
  await page.waitForFunction(() => {
    const newCount = document.querySelector('[data-admin-support-group="New"] span:last-child');
    const progressCount = document.querySelector('[data-admin-support-group="In_Progress"] span:last-child');
    return newCount?.textContent === "1" && progressCount?.textContent === "3";
  });
  await checkGroups(queue, requests);

  const [reloaded] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/staff/workspace" && r.request().method() === "GET"),
    page.reload(),
  ]);
  assert.equal(reloaded.status(), 200);
  const apiRow = (await reloaded.json()).supportRequests.find(row => row.supportRequestId === target.id);
  assert.deepEqual([apiRow?.status, apiRow?.adminNote], ["In_Progress", note]);
  const reopenedQueue = await openQueue(page);
  await checkGroups(reopenedQueue, requests);
  const reopened = await openRequest(reopenedQueue, target, "In_Progress");
  assert.equal(await reopened.getByLabel("Статус").inputValue(), "In_Progress");
  assert.equal(await reopened.getByLabel("Заметка администратора").inputValue(), note);
  const { rows: [row] } = await db.query(
    "SELECT student_id, status, message_text, admin_note FROM support_requests WHERE id = $1", [target.id],
  );
  assert.deepEqual(row, { student_id: studentId, status: "In_Progress", message_text: longMessage, admin_note: note });
  assert.deepEqual(await messageCounts(db), beforeMessages, "The note must not produce a message");
  assert.deepEqual(writes, [["POST", savePath]], "The status change must issue only one mutation");
  assert.deepEqual(errors, []);
}

test("isolated support QA rejects a non-loopback database configuration", async () => {
  const key = "STARTUP_TEST_DATABASE_URL";
  const original = process.env[key];
  process.env[key] = "postgresql://qa_fixture@not-loopback.invalid/postgres";
  try {
    await assert.rejects(withTemporaryDatabase("support_invalid_host", () => assert.fail("Unexpected connection")),
      /isolated loopback PostgreSQL instance/);
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

test("admin support queue persists a status change and an internal note in PostgreSQL",
  { timeout: 120_000 }, async suite => {
    for (const width of [360, 768, 1440]) {
      await suite.test(width + " CSS px", async scenario => {
        await withTemporaryDatabase("admin_support_transition", async (db, url) => {
          await withApp(url, async origin => {
            const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
            try {
              scenario.diagnostic("Chromium " + browser.version());
              const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
              await verifyTransition(page, db, origin);
            } finally {
              await browser.close();
            }
          });
        });
      });
    }
  });
