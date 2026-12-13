import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const shortName = "Тестовая БезКонтактов";
const longName = `Тестовая ${"Анна-Мария-".repeat(14)}Иванова`;
const outsideName = "Тестовый ДругойКурс";

async function seedCurator(db, suffix) {
  const login = `fixture-students-${suffix}`;
  const password = randomBytes(24).toString("hex");
  const { rows: [{ id: curatorId }] } = await db.query(
    "INSERT INTO curators (first_name, last_name) VALUES ('Тестовый', $1) RETURNING id",
    [suffix],
  );
  await db.query(
    "INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, $2, $3)",
    [curatorId, login, createHash("sha256").update(password).digest("hex")],
  );
  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, curator_id) VALUES ($1, $2, $3) RETURNING id",
    [`fixture-students-${suffix}`, `Тестовый курс ${suffix}`, curatorId],
  );
  return { login, password, courseId };
}

async function seedStudent(db, courseId, name, email = null) {
  const [firstName, lastName] = name.split(" ");
  const { rows: [{ id }] } = await db.query(
    "INSERT INTO students (first_name, last_name, email) VALUES ($1, $2, $3) RETURNING id",
    [firstName, lastName, email],
  );
  await db.query("INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2)", [courseId, id]);
  return { id, name, email };
}

async function verifyRoster(browser, origin, width, curator, expected) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  try {
    context.setDefaultTimeout(8000);
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/#account`);
    await page.getByRole("tab", { name: "Команда", exact: true }).click();
    const form = page.locator("#staff-login-form");
    await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Curator");
    await form.getByLabel("Логин").fill(curator.login);
    await form.getByLabel("Пароль").fill(curator.password);
    const [login, workspace] = await Promise.all([
      page.waitForResponse((response) =>
        response.url() === `${origin}/api/staff/login` && response.request().method() === "POST"),
      page.waitForResponse((response) =>
        response.url() === `${origin}/api/staff/workspace` && response.request().method() === "GET"),
      form.getByRole("button", { name: "Войти", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    const profile = await login.json();
    assert.equal(profile.source, "database");
    assert.equal(profile.staff?.role, "Curator");
    assert.equal(workspace.status(), 200);
    const payload = await workspace.json();
    assert.deepEqual(payload.students.map((student) => ({
      id: student.studentId, name: student.studentName, email: student.email,
    })).sort((a, b) => a.id - b.id), expected);
    assert.ok(payload.students.every((student) => student.courseId === curator.courseId));

    await page.locator('#staff-side-nav [data-staff-page="students"]').click();
    const content = page.locator("#staff-workspace-content");
    if (expected.length === 0) {
      await content.getByText("Ученики по вашим курсам пока не найдены.", { exact: true }).waitFor();
      assert.equal(await content.locator(".staff-card").count(), 0);
    } else {
      for (const student of expected) {
        const heading = page.getByRole("heading", { name: student.name, exact: true });
        const card = content.locator(".staff-card").filter({ has: heading });
        await card.waitFor();
        await card.getByText(student.email ?? "Контакты не указаны", { exact: true }).waitFor();
        await card.locator("summary").filter({ hasText: "Комментарий к ученику" }).click();
        const save = card.getByRole("button", { name: "Сохранить", exact: true });
        await save.scrollIntoViewIfNeeded();
        const box = await save.boundingBox();
        assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1,
          "Кнопка сохранения должна помещаться на экране");
        await save.click({ trial: true });
      }
      assert.equal(await content.locator(".staff-card").count(), expected.length);
    }
    assert.equal(await content.getByText(outsideName, { exact: true }).count(), 0);
    assert.doesNotMatch(await content.innerText(), /\b(?:undefined|NaN)\b/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "Страница не должна прокручиваться по горизонтали");
    assert.deepEqual(errors, [], "Необработанные ошибки Chromium");
  } finally {
    await context.close();
  }
}

test("Список учеников куратора со штатным входом и локальной PostgreSQL", { timeout: 180_000 }, async (t) => {
  await withTemporaryDatabase("curator_students", async (db, url) => {
    await withApp(url, async (origin) => {
      const empty = await seedCurator(db, "empty");
      const populated = await seedCurator(db, "populated");
      const outside = await seedCurator(db, "outside");
      const expected = [
        await seedStudent(db, populated.courseId, shortName),
        await seedStudent(db, populated.courseId, longName, "fixture@example.invalid"),
      ];
      await seedStudent(db, outside.courseId, outsideName);
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH,
        args: ["--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
        for (const width of [360, 1440]) {
          await t.test(`${width} CSS px · пустой список`, () => verifyRoster(browser, origin, width, empty, []));
          await t.test(`${width} CSS px · неполные данные и длинное имя`,
            () => verifyRoster(browser, origin, width, populated, expected));
        }
      } finally {
        await browser.close();
      }
    });
  });
  t.diagnostic("Временная база удалена, отсутствие проверено в pg_database.");
});
