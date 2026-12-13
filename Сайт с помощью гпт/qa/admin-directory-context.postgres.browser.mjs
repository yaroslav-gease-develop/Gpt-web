import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const searchTerms = {
  students: "СинтетическийУченик",
  teachers: "СинтетическийПедагог",
};
const noMatch = "СинтетическийЗапросБезРезультатов";
const renamed = "СинтетическоеНовоеИмя";

async function seedDirectory(db) {
  const admins = ["Первый", "Второй"].map((lastName) => ({
    lastName,
    login: `fixture-admin-${randomBytes(8).toString("hex")}`,
    password: randomBytes(24).toString("hex"),
  }));
  for (const { lastName, login, password } of admins) {
    await db.query(
      "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Тестовый', $1, $2, $3)",
      [lastName, login, createHash("sha256").update(password).digest("hex")],
    );
  }

  const { rows: students } = await db.query(
    `INSERT INTO students (first_name, last_name, email)
     SELECT CASE WHEN n <= 24 THEN $1 ELSE 'Другой' END,
            'Ученик ' || lpad(n::text, 2, '0'), 'student-' || n || '@example.invalid'
     FROM generate_series(1, 30) AS n RETURNING id, last_name`,
    [searchTerms.students],
  );
  const { rows: teachers } = await db.query(
    `INSERT INTO teachers (first_name, last_name, email)
     SELECT CASE WHEN n <= 24 THEN $1 ELSE 'Другой' END,
            'Педагог ' || lpad(n::text, 2, '0'), 'teacher-' || n || '@example.invalid'
     FROM generate_series(1, 30) AS n RETURNING id, last_name`,
    [searchTerms.teachers],
  );
  const { rows: courses } = await db.query(
    "INSERT INTO courses (slug, title) VALUES ('fixture-math', 'Тестовая математика'), ('fixture-physics', 'Тестовая физика') RETURNING id",
  );
  await db.query(
    `INSERT INTO course_enrollments (course_id, student_id)
     SELECT CASE WHEN ordinal % 2 = 1 THEN $1::int ELSE $2::int END, student_id
     FROM unnest($3::int[]) WITH ORDINALITY AS fixture(student_id, ordinal)`,
    [courses[0].id, courses[1].id, students.toSorted((a, b) => a.last_name.localeCompare(b.last_name)).map(({ id }) => id)],
  );
  return {
    admins,
    courses,
    studentId: students.find(({ last_name }) => last_name === "Ученик 12").id,
    teacherId: teachers.find(({ last_name }) => last_name === "Педагог 12").id,
  };
}

async function signIn(page, origin, admin) {
  await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator("#staff-login-form");
  await form.locator('[name="role"]').selectOption("Admin");
  await form.getByLabel("Логин").fill(admin.login);
  await form.getByLabel("Пароль").fill(admin.password);
  const [response] = await Promise.all([
    page.waitForResponse((entry) => entry.url() === `${origin}/api/staff/login` && entry.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  const { staff } = await response.json();
  assert.equal(staff.role, "Admin");
  return staff.staffId;
}

async function expectCount(directory, count) {
  await directory.getByText(`${count} показано`, { exact: true }).waitFor();
  assert.equal(await directory.locator("[data-admin-directory-card]:visible").count(), count);
}

async function expectScroll(page, before) {
  const after = await page.evaluate(() => scrollY);
  assert.ok(Math.abs(after - before) <= 2, `Directory scroll changed from ${before} to ${after}`);
}

async function openCard(summary) {
  // Cards use content-visibility, so layout can shift as Chromium scrolls the target into view.
  // Capture the scroll position at the opening action, before the browser opens the details.
  await summary.evaluate((node) => {
    node.addEventListener("click", () => {
      node.dataset.qaScrollBeforeOpen = String(scrollY);
    }, { capture: true, once: true });
  });
  await summary.click();
  const before = Number(await summary.getAttribute("data-qa-scroll-before-open"));
  assert.ok(before > 500, "Fixture must exercise a scrolled list");
  return before;
}

async function verifyDirectory(page, origin, { section, id, field, saveLabel, successText }) {
  const directory = page.locator(`[data-admin-directory="${section}"]`);
  const search = directory.getByRole("searchbox");
  const term = searchTerms[section];
  const card = directory.locator(`article:has(input[name="${field}"][value="${id}"])`);
  const summary = card.locator("summary").first();

  await expectCount(directory, 30);
  await search.fill(term);
  await expectCount(directory, 24);
  await summary.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
  const before = await openCard(summary);
  await card.locator("details[open]").waitFor();
  await page.keyboard.press("Escape");
  await card.locator("details[open]").waitFor({ state: "hidden" });
  assert.equal(await search.inputValue(), term);
  await expectCount(directory, 24);
  await expectScroll(page, before);

  const beforeSave = await openCard(summary);
  const form = card.locator(`form:has(input[name="${field}"])`);
  const name = form.locator('[name="firstName"]');
  await name.fill(renamed);
  const [write, refresh] = await Promise.all([
    page.waitForResponse((entry) => entry.url() === `${origin}/api/admin/${section}` && entry.request().method() === "POST"),
    page.waitForResponse((entry) => entry.url() === `${origin}/api/staff/workspace` && entry.request().method() === "GET"),
    form.getByRole("button", { name: saveLabel, exact: true }).press("Enter"),
  ]);
  assert.equal(write.status(), 200);
  assert.equal(refresh.status(), 200);
  await page.getByText(successText, { exact: true }).waitFor();
  await expectCount(directory, 23);
  assert.equal(await search.inputValue(), term);
  assert.equal(await card.isVisible(), false);
  await expectScroll(page, beforeSave);

  await search.fill(noMatch);
  await expectCount(directory, 0);
  await directory.getByText("По этому поиску ничего не найдено.").waitFor();
  await expectPrivateDirectoryData(page, [noMatch]);
  await directory.getByRole("button", { name: "Сбросить поиск" }).click();
  await expectCount(directory, 30);
  assert.equal(await search.inputValue(), "");
  await search.fill(term);
  await expectCount(directory, 23);
}

async function expectPrivateDirectoryData(page, markers) {
  const persisted = await page.evaluate(() => {
    const values = (storage) => Object.keys(storage).map((key) => [key, storage.getItem(key)]);
    return JSON.stringify([location.href, values(localStorage), values(sessionStorage)]);
  });
  for (const marker of markers) {
    assert.equal(
      persisted.includes(marker) || persisted.includes(encodeURIComponent(marker)),
      false,
      "Synthetic directory data must stay out of the URL and browser storage",
    );
  }
}

async function verifyScenario(page, origin, fixture) {
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const navigate = (section) => page.locator(`[data-staff-page="${section}"]:visible`).first().click();
  const students = page.locator('[data-admin-directory="students"]');
  const teachers = page.locator('[data-admin-directory="teachers"]');

  await page.goto(`${origin}/#account`);
  const firstAdmin = await signIn(page, origin, fixture.admins[0]);
  await navigate("students");
  await verifyDirectory(page, origin, {
    section: "students", id: fixture.studentId, field: "studentId",
    saveLabel: "Сохранить", successText: "Ученик сохранён.",
  });
  const courseFilter = page.locator('[data-staff-filter="course"]');
  await courseFilter.selectOption(String(fixture.courses[0].id));
  await expectCount(students, 12);
  await courseFilter.selectOption(String(fixture.courses[1].id));
  await expectCount(students, 11);
  await courseFilter.selectOption("");
  await expectCount(students, 23);

  await navigate("teachers");
  await verifyDirectory(page, origin, {
    section: "teachers", id: fixture.teacherId, field: "teacherId",
    saveLabel: "Сохранить преподавателя", successText: "Преподаватель сохранён.",
  });
  await navigate("students");
  assert.equal(await students.getByRole("searchbox").inputValue(), searchTerms.students);
  await expectCount(students, 23);
  await navigate("teachers");
  assert.equal(await teachers.getByRole("searchbox").inputValue(), searchTerms.teachers);
  await expectCount(teachers, 23);

  await expectPrivateDirectoryData(page, [
    ...Object.values(searchTerms), renamed, "student-12@example.invalid", "teacher-12@example.invalid",
  ]);

  await navigate("account");
  await page.locator("[data-staff-logout]").click();
  const secondAdmin = await signIn(page, origin, fixture.admins[1]);
  assert.notEqual(firstAdmin, secondAdmin);
  for (const [section, directory] of [["students", students], ["teachers", teachers]]) {
    await navigate(section);
    await expectCount(directory, 30);
    assert.equal(await directory.getByRole("searchbox").inputValue(), "");
  }
  assert.deepEqual(errors, []);
}

test("admin directory preserves search and scroll with the real local app and PostgreSQL", { timeout: 240_000 }, async (t) => {
  for (const width of [360, 1440]) {
    await t.test(`${width} CSS px`, async (scenario) => {
      await withTemporaryDatabase("admin_directory", async (db, url) => {
        await withApp(url, async (origin) => {
          const fixture = await seedDirectory(db);
          const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
          try {
            scenario.diagnostic(`Chromium ${browser.version()}`);
            const page = await browser.newPage({ viewport: { width, height: 760 }, reducedMotion: "reduce" });
            await verifyScenario(page, origin, fixture);
          } finally {
            await browser.close();
          }
          const { rows } = await db.query(
            `SELECT first_name FROM students WHERE id = $1
             UNION ALL SELECT first_name FROM teachers WHERE id = $2`,
            [fixture.studentId, fixture.teacherId],
          );
          assert.deepEqual(rows.map(({ first_name }) => first_name), [renamed, renamed]);
        });
      });
    });
  }
});
