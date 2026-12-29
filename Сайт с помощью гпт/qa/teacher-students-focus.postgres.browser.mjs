import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";
import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const rosterHash = "#staff-students";
const workspacePath = "/api/staff/workspace";
const fixture = { login: "fixture-roster-focus", course: "Тестовый курс фокуса", student: "Тестовый Ученик" };

async function seedTeacher(db) {
  const password = randomBytes(24).toString("hex");
  const { rows: [{ id: teacherId }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель') RETURNING id",
  );
  await db.query(
    "INSERT INTO staff_accounts (role, teacher_id, login, password_hash) VALUES ('Teacher', $1, $2, $3)",
    [teacherId, fixture.login, createHash("sha256").update(password).digest("hex")],
  );
  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, teacher_id) VALUES ($1, $2, $3) RETURNING id",
    [fixture.login, fixture.course, teacherId],
  );
  const { rows: [{ id: studentId }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  await db.query("INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2)", [courseId, studentId]);
  // Give the workspace enough height to restore a nonzero scroll position on reload.
  await db.query(
    `WITH roster AS (
       INSERT INTO students (first_name, last_name)
       SELECT 'Тестовый', 'Ученик ' || n FROM generate_series(1, 24) AS n
       RETURNING id
     )
     INSERT INTO course_enrollments (course_id, student_id) SELECT $1, id FROM roster`,
    [courseId],
  );
  return password;
}

async function signIn(page, origin, password) {
  await page.goto(`${origin}/#account`);
  await page.getByRole("tab", { name: "Команда", exact: true }).click();
  const form = page.locator("#staff-login-form");
  await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Teacher");
  await form.getByLabel("Логин").fill(fixture.login);
  await form.getByLabel("Пароль").fill(password);
  const [login, workspace] = await Promise.all([
    page.waitForResponse(`${origin}/api/staff/login`),
    page.waitForResponse(`${origin}${workspacePath}`),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200);
  const profile = await login.json();
  assert.equal(profile.source, "database");
  assert.equal(profile.staff.role, "Teacher");
  assert.equal(workspace.status(), 200);
  await page.locator(".app.is-staff-teacher").waitFor();
}

async function assertRoster(page, origin) {
  const title = page.getByRole("heading", { name: "Мои ученики", exact: true });
  await title.waitFor();
  const content = page.locator("#staff-workspace-content");
  await content.getByRole("heading", { name: fixture.course, exact: true }).waitFor();
  await content.getByText(fixture.student, { exact: true }).waitFor();
  assert.equal(page.url(), origin + "/" + rosterHash);
  assert.equal(await page.locator('#staff-side-nav [data-staff-page="students"].is-active').count(), 1);
  return title;
}

async function assertFocusVisible(element, step) {
  const state = await element.evaluate((target) => {
    const active = document.activeElement;
    const box = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    const topbar = document.querySelector(".topbar");
    const sidebar = document.querySelector(".sidebar");
    const top = getComputedStyle(topbar).position === "sticky" ? topbar.getBoundingClientRect().bottom : 0;
    const bottom = getComputedStyle(sidebar).position === "fixed" ? sidebar.getBoundingClientRect().top : innerHeight;
    const inset = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    return {
      active: target === active,
      actual: active.id || active.tagName,
      outlined: target.matches(":focus-visible") && style.outlineStyle !== "none" && inset > 0,
      inView: box.top - inset >= Math.max(0, top) - 1 && box.bottom + inset <= bottom + 1,
    };
  });
  assert.ok(state.active && state.outlined && state.inView, `${step}: ${JSON.stringify(state)}`);
}

async function verifyTeacher(browser, origin, width, password, operation) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  try {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const login = await context.newPage();
    login.setDefaultTimeout(8000);
    await signIn(login, origin, password);
    await login.close();

    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    if (operation === "обновление") {
      await page.goto(origin + "/" + rosterHash);
      await assertRoster(page, origin);
      assert.equal(await page.evaluate(() => {
        window.scrollTo({ top: 100, behavior: "instant" });
        return scrollY;
      }), 100);
    }

    if (operation === "медленный ответ") {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      await page.route(origin + workspacePath, async (route) => {
        await gate;
        await route.continue();
      });
      try {
        await page.goto(origin + "/" + rosterHash, { waitUntil: "domcontentloaded" });
        const title = page.getByRole("heading", { name: "Мои ученики", exact: true });
        await assertFocusVisible(title, "До ответа списка");
        await page.keyboard.press("Tab");
        const refresh = page.locator("[data-staff-refresh]");
        await assertFocusVisible(refresh, "Пользователь перевёл фокус до ответа");
        release();
        await assertRoster(page, origin);
        await assertFocusVisible(refresh, "Фокус сохранился после ответа");
        await page.locator('#staff-side-nav [data-staff-page="homework"]').click();
        await page.waitForURL(`${origin}/#staff-homework`);
        await page.getByRole("heading", { name: "Домашние задания", exact: true }).waitFor();
      } finally {
        release();
      }
      return;
    }

    const historyLength = await page.evaluate(() => history.length);
    const [profile, workspace] = await Promise.all([
      page.waitForResponse(origin + "/api/staff/me"),
      page.waitForResponse(origin + workspacePath),
      operation === "обновление" ? page.reload() : page.goto(origin + "/" + rosterHash),
    ]);
    assert.equal(profile.status(), 200);
    assert.equal(workspace.status(), 200);
    const title = await assertRoster(page, origin);
    assert.equal(await page.evaluate(() => history.length), historyLength + Number(operation !== "обновление"));
    await assertFocusVisible(title, operation);
    await page.keyboard.press("Tab");
    await assertFocusVisible(page.locator("[data-staff-refresh]"), "Первый Tab");
  } finally {
    await context.close();
  }
}

async function verifyGuest(browser, origin, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  try {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(origin + "/" + rosterHash);
    await page.getByText("Войдите в аккаунт сотрудника, чтобы открыть этот раздел.", { exact: true }).waitFor();
    await page.locator("#staff-login-form").waitFor();
    assert.equal(page.url(), origin + "/#account");
    assert.equal(await page.getByRole("heading", { name: fixture.student, exact: true }).count(), 0);
  } finally {
    await context.close();
  }
}

test("Фокус списка учеников преподавателя через локальную PostgreSQL", { timeout: 180_000 }, async (t) => {
  await withTemporaryDatabase("teacher_students_focus", async (db, url) => {
    await withApp(url, async (origin) => {
      const password = await seedTeacher(db);
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH,
        args: ["--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
        for (const width of [390, 1440]) {
          for (const operation of ["прямая ссылка", "обновление", "медленный ответ"]) {
            await t.test(`${width} CSS px · ${operation}`, () => verifyTeacher(browser, origin, width, password, operation));
          }
          await t.test(`${width} CSS px · гостевой вход`, () => verifyGuest(browser, origin, width));
        }
      } finally {
        await browser.close();
      }
    });
  });
  t.diagnostic("Временная база удалена, отсутствие проверено в pg_database.");
});
