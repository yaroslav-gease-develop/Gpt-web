import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import pg from "pg";
import { chromium } from "playwright-core";

const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
const course = "Математика QA";
const lesson = "Уравнения QA";
const initialLink = "https://drive.google.com/file/d/fixture-qa-first/view";
const correctionLink = "https://drive.google.com/file/d/fixture-qa-correction/view";
const feedback4 = "Проверь знак перед вторым слагаемым.";
const feedback5 = "Знак исправлен, ход решения верный.";

function localDatabaseUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  assert.ok(url && ["postgres:", "postgresql:"].includes(url.protocol)
    && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    && !url.search && !url.hash,
  "STARTUP_TEST_DATABASE_URL must point to a dedicated loopback PostgreSQL instance without URL options.");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

async function startApp(databaseUrl, verify) {
  const app = spawn(process.execPath, [server], {
    env: { NODE_ENV: "test", PORT: "0", DATABASE_URL: databaseUrl, AUTO_MIGRATE: "true", STRICT_DB_STARTUP: "true" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(app, "close").catch(() => undefined);
  try {
    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Local app did not become ready in 15 seconds.")), 15000);
      app.once("error", () => {
        clearTimeout(timeout);
        reject(new Error("Could not start the local app."));
      });
      app.once("close", (code) => {
        clearTimeout(timeout);
        reject(new Error("Local app exited before listening (code " + code + ")."));
      });
      let output = "";
      app.stdout.on("data", (chunk) => {
        output = (output + chunk).slice(-4096);
        const port = output.match(/running on port (\d+)/)?.[1];
        if (port) {
          clearTimeout(timeout);
          resolve(port);
        }
      });
    });
    const origin = "http://127.0.0.1:" + port;
    const health = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).database, "postgres");
    await verify(origin);
  } finally {
    app.kill();
    await closed;
  }
}

async function seedHomework(db) {
  const password = randomBytes(24).toString("hex");
  const studentLogin = "qa-student-" + randomBytes(8).toString("hex");
  const teacherLogin = "qa-teacher-" + randomBytes(8).toString("hex");
  const hash = createHash("sha256").update(password).digest("hex");
  const { rows: [{ id: teacher }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель') RETURNING id",
  );
  const { rows: [{ id: student }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  await db.query("INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, $2, $3)",
    [student, studentLogin, hash]);
  await db.query("INSERT INTO staff_accounts (role, teacher_id, login, password_hash) VALUES ('Teacher', $1, $2, $3)",
    [teacher, teacherLogin, hash]);
  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, teacher_id, total_lessons) VALUES ('math', $1, $2, 1) RETURNING id",
    [course, teacher],
  );
  const { rows: [{ id: enrollment }] } = await db.query(
    "INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2) RETURNING id", [courseId, student],
  );
  const { rows: [{ id: lessonId }] } = await db.query(
    "INSERT INTO lessons (course_id, lesson_number, title) VALUES ($1, 1, $2) RETURNING id", [courseId, lesson],
  );
  const { rows: [{ id: template }] } = await db.query(
    "INSERT INTO homework_templates (course_id, lesson_id, teacher_id, title, file_url) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [courseId, lessonId, teacher, "Практика по уравнениям QA", "https://drive.google.com/file/d/fixture-qa-task/view"],
  );
  const { rows: [{ id: assignment }] } = await db.query(
    "INSERT INTO homework_assignments (template_id, student_id, enrollment_id, teacher_id) VALUES ($1, $2, $3, $4) RETURNING id",
    [template, student, enrollment, teacher],
  );
  return { studentLogin, teacherLogin, password, enrollment, assignment };
}

async function submit(page, endpoint, action) {
  // A real success from the application must precede every UI state check.
  const [response] = await Promise.all([
    page.waitForResponse(item => item.request().method() === "POST" && endpoint.test(new URL(item.url()).pathname)),
    action(),
  ]);
  assert.equal(response.status(), 200, "Unexpected response for " + new URL(response.url()).pathname);
}

async function signIn(page, origin, credentials, teacher = false) {
  page.setDefaultTimeout(7500);
  await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + "/#account");
  if (teacher) await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator(teacher ? "#staff-login-form" : "#login-form");
  if (teacher) await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Teacher");
  try {
    await form.getByLabel("Логин").fill(teacher ? credentials.teacherLogin : credentials.studentLogin);
    await form.getByLabel("Пароль").fill(credentials.password);
  } catch {
    throw new Error("Could not fill the local " + (teacher ? "teacher" : "student") + " login form.");
  }
  await submit(page, teacher ? /^\/api\/staff\/login$/ : /^\/api\/auth\/login$/,
    () => form.getByRole("button", { name: "Войти", exact: true }).click());
  await form.waitFor({ state: "hidden" });
}

async function openHomework(page, origin) {
  const courseUrl = origin + "/#course-math";
  if (page.url() === courseUrl) await page.reload();
  else await page.goto(courseUrl);
  const card = page.locator("#lesson-list article").filter({ hasText: lesson });
  await card.locator("button[data-homework-lesson-id]").click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

async function review(page, score, comment) {
  await page.locator('[data-staff-page="homework"]').click();
  const correction = score === "5";
  if (correction) await page.locator('[data-staff-homework-mode="corrections"]').click();
  await page.locator("[data-staff-open-course]").filter({ hasText: course }).click();
  await page.locator("[data-staff-open-lesson]").filter({ hasText: lesson }).click();
  const form = page.locator(correction ? "[data-staff-correction-review-form]" : "[data-staff-homework-review-form]");
  const card = page.locator("article").filter({ has: form });
  const expectedLink = correction ? correctionLink : initialLink;
  assert.equal(await card.getByRole("link", { name: "Работа ученика" }).getAttribute("href"), expectedLink);
  await card.locator("summary").click();
  await form.getByLabel("Оценка").fill(score);
  await form.getByLabel("Комментарий").fill(comment);
  await submit(page, correction ? /^\/api\/staff\/corrections\/\d+\/review$/ : /^\/api\/staff\/homeworks\/\d+\/review$/,
    () => form.locator("button[type=submit]").click());
}

async function verifyHomework(origin, db, credentials, t) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-gpu", "--disable-dev-shm-usage"],
  });
  try {
    t.diagnostic("Chromium " + browser.version());
    const student = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
    const teacher = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await signIn(student, origin, credentials);
    let dialog = await openHomework(student, origin);
    const initial = dialog.locator("[data-homework-submit-form]");
    await initial.getByRole("textbox").fill(initialLink);
    await submit(student, /^\/api\/homeworks\/\d+\/submit$/, () => initial.getByRole("button", { name: "Сохранить" }).click());
    await dialog.getByText("На проверке", { exact: true }).first().waitFor();
    assert.equal(await dialog.locator("[data-correction-submit-form]").count(), 0);

    await signIn(teacher, origin, credentials, true);
    await review(teacher, "4", feedback4);
    dialog = await openHomework(student, origin);
    const first = dialog.locator(".homework-history-card").filter({ hasText: feedback4 });
    await first.waitFor();
    assert.match(await first.innerText(), /4\s*\/\s*10/);
    const beforeCorrection = await db.query("SELECT progress_percent::int AS progress FROM course_enrollments WHERE id = $1",
      [credentials.enrollment]);
    assert.deepEqual(beforeCorrection.rows, [{ progress: 0 }]);
    const correction = dialog.locator("[data-correction-submit-form]");
    assert.equal(await correction.count(), 1);
    await correction.getByRole("textbox").fill(correctionLink);
    await submit(student, /^\/api\/homeworks\/\d+\/correction\/submit$/,
      () => correction.getByRole("button", { name: "Сохранить" }).click());
    await dialog.locator(".homework-history-card").filter({ hasText: "На проверке" }).waitFor();

    await teacher.reload();
    await review(teacher, "5", feedback5);
    dialog = await openHomework(student, origin);
    const history = dialog.locator(".homework-history-card");
    await history.filter({ hasText: "Зачтено" }).waitFor();
    assert.equal(await history.count(), 2);
    assert.match(await history.nth(0).innerText(), /4\s*\/\s*10/);
    assert.match(await history.nth(1).innerText(), /5\s*\/\s*10/);
    assert.ok((await history.nth(0).innerText()).includes(feedback4));
    assert.ok((await history.nth(1).innerText()).includes(feedback5));
    assert.deepEqual(await history.locator("[data-copy-homework-link]").evaluateAll(
      buttons => buttons.map(button => button.dataset.copyHomeworkLink)), [initialLink, correctionLink]);
    assert.equal(await dialog.locator("button[type=submit]:enabled").count(), 0, "A third attempt must not be editable");

    const persisted = await db.query(
      `SELECT (SELECT count(*)::int FROM homework_assignments WHERE enrollment_id = $1 AND status <> 'Cancelled') AS assignments,
              (SELECT progress_percent::int FROM course_enrollments WHERE id = $1) AS progress,
              (SELECT count(*)::int FROM homework_corrections WHERE assignment_id = $2) AS corrections`,
      [credentials.enrollment, credentials.assignment],
    );
    assert.deepEqual(persisted.rows, [{ assignments: 1, progress: 100, corrections: 1 }]);
  } finally {
    await browser.close();
  }
}

test("homework revision through the real UI and temporary loopback PostgreSQL", { timeout: 90000 }, async (t) => {
  const url = localDatabaseUrl(process.env.STARTUP_TEST_DATABASE_URL);
  const control = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = "yar_homework_" + randomBytes(8).toString("hex");
  let created = false;
  try {
    await control.connect();
    await control.query('CREATE DATABASE "' + name + '"');
    created = true;
    url.pathname = "/" + name;
    const database = new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    try {
      await startApp(url.href, async origin => {
        const credentials = await seedHomework(database);
        await verifyHomework(origin, database, credentials, t);
      });
    } finally {
      await database.end();
    }
  } finally {
    try {
      if (created) {
        await control.query('DROP DATABASE "' + name + '"');
        const result = await control.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
        assert.equal(result.rowCount, 0, "Temporary database must be removed");
      }
    } finally {
      await control.end();
    }
  }
});
