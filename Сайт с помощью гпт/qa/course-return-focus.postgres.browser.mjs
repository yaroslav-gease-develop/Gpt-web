import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

async function seedCourse(db, origin) {
  const { rows: [{ id: studentId }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  const password = randomBytes(24).toString("hex");
  await db.query(
    "INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, 'fixture-course', $2)",
    [studentId, createHash("sha256").update(password).digest("hex")],
  );
  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, total_lessons) VALUES ('math', 'Синтетический курс', 2) RETURNING id",
  );
  await db.query("INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2)", [courseId, studentId]);
  for (const [number, title] of [[1, "Пробный урок"], [2, "Учебный конспект"]]) {
    const notes = origin + "/styles.css?fixture-lesson=" + number;
    await db.query(
      "INSERT INTO lessons (course_id, lesson_number, title, notes_url) VALUES ($1, $2, $3, $4)",
      [courseId, number, title, notes],
    );
  }
  return password;
}

async function visibleCourseFocus(page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    const rect = element.getBoundingClientRect();
    const topbar = document.querySelector(".topbar");
    const sidebar = document.querySelector(".sidebar");
    const top = getComputedStyle(topbar).position === "sticky" ? topbar.getBoundingClientRect().bottom : 0;
    const bottom = getComputedStyle(sidebar).position === "fixed" ? sidebar.getBoundingClientRect().top : innerHeight;
    return {
      tag: element.tagName,
      inCourse: Boolean(element.closest(".course-page")) && !element.matches(".course-page"),
      visible: element.matches(":focus-visible") && getComputedStyle(element).outlineStyle !== "none",
      unobscured: rect.top >= top && rect.bottom <= bottom,
    };
  });
}

async function verify(page, context, origin, password, diagnostic) {
  let releaseLogin;
  let receivedLogin;
  const delayed = new Promise((resolve) => { releaseLogin = resolve; });
  const loginReached = new Promise((resolve) => { receivedLogin = resolve; });
  await page.route(origin + "/api/auth/login", async (route) => {
    const response = await route.fetch();
    receivedLogin(response.status());
    await delayed;
    await route.fulfill({ response });
  });

  try {
    await page.goto(origin + "/#home");
    await page.getByRole("button", { name: "Выбрать пробный урок" }).press("Enter");
    await page.getByRole("button", { name: "Открыть пробный урок курса «ЕГЭ Математика»" }).press("Enter");
    await page.locator("[data-preview-lesson] h3:focus-visible").waitFor();
    const secondNotes = page.locator("#lesson-list article").nth(1).getByRole("button", { name: "Конспект", exact: true });
    assert.equal(await secondNotes.isEnabled(), false, "The second lesson remains locked while browsing as a guest");

    await page.locator("#course-sign-in").press("Enter");
    const login = page.locator("#login-form");
    await login.getByLabel("Логин").fill("fixture-course");
    await login.getByLabel("Пароль").fill(password);
    await login.getByRole("button", { name: "Войти", exact: true }).press("Enter");
    assert.equal(await loginReached, 200);
    await page.locator("#return-to-course").press("Enter");
    await page.waitForURL(/#course-math$/);
    await page.locator("[data-preview-lesson] h3:focus-visible").waitFor();
    const history = await page.evaluate(() => ({ id: history.state.tutorRoute.id, length: history.length }));

    releaseLogin();
    await page.waitForFunction(() => {
      const row = document.querySelectorAll("#lesson-list .lesson-row")[1];
      return row?.querySelector("[data-material-url]")?.disabled === false;
    });
    const afterLogin = await visibleCourseFocus(page);
    diagnostic("After sign-in: " + JSON.stringify(afterLogin));
    assert.deepEqual(afterLogin, { tag: "H3", inCourse: true, visible: true, unobscured: true });
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("#lesson-list")), true);

    for (let i = 0; i < 8 && !await secondNotes.evaluate((button) => button === document.activeElement); i += 1) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await secondNotes.evaluate((button) => button === document.activeElement), true);
    const [note] = await Promise.all([context.waitForEvent("page"), page.keyboard.press("Enter")]);
    await note.waitForURL(/fixture-lesson=2$/);
    await note.close();

    await page.goBack();
    await page.waitForURL(/#account$/);
    await page.locator("#return-to-course:focus-visible").waitFor();
    await page.goForward();
    await page.waitForURL(/#course-math$/);
    await page.waitForFunction(() => document.activeElement.dataset.materialUrl?.endsWith("fixture-lesson=2"));
    const afterHistory = await visibleCourseFocus(page);
    diagnostic("After browser Forward: " + JSON.stringify(afterHistory));
    assert.deepEqual(afterHistory, { tag: "BUTTON", inCourse: true, visible: true, unobscured: true });
    assert.deepEqual(await page.evaluate(() => ({ id: history.state.tutorRoute.id, length: history.length })), history);
  } finally {
    releaseLogin();
    await page.unroute(origin + "/api/auth/login");
  }
}

test("a student can resume keyboard navigation after signing in while returning to a course", { timeout: 90000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--disable-dev-shm-usage"] });
  try {
    t.diagnostic("Chromium " + browser.version());
    for (const width of [390, 1440]) {
      await t.test(width + " CSS px", async (testCase) => {
        await withTemporaryDatabase("course_focus", (db, url) => withApp(url, async (origin) => {
          const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
          try {
            await context.route("**/*", (route) =>
              new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
            const page = await context.newPage();
            page.setDefaultTimeout(7500);
            await verify(page, context, origin, await seedCourse(db, origin), (s) => testCase.diagnostic(s));
          } finally {
            await context.close();
          }
        }));
      });
    }
  } finally {
    await browser.close();
  }
});
