import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const longDescription = Array(14).fill(
  "Объясните порядок действий и приведите пример решения, которое можно проверить по шагам.",
).join(" ");

async function createTeacher(db, suffix, lastName) {
  const login = `fixture-homework-${suffix}`;
  const password = randomBytes(24).toString("hex");
  const { rows: [{ id }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', $1) RETURNING id",
    [lastName],
  );
  await db.query(
    "INSERT INTO staff_accounts (role, teacher_id, login, password_hash) VALUES ('Teacher', $1, $2, $3)",
    [id, login, createHash("sha256").update(password).digest("hex")],
  );
  const title = `Тестовый курс ${lastName}`;
  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, teacher_id) VALUES ($1, $2, $3) RETURNING id",
    [login, title, id],
  );
  return { id, login, password, courseId, title };
}

async function createLesson(db, teacher, number, title, description) {
  const { rows: [{ id }] } = await db.query(
    "INSERT INTO lessons (course_id, lesson_number, title) VALUES ($1, $2, $3) RETURNING id",
    [teacher.courseId, number, title],
  );
  const homeworkTitle = `Задание · ${title}`;
  const { rows: [{ id: template }] } = await db.query(
    `INSERT INTO homework_templates (course_id, lesson_id, teacher_id, title, description)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [teacher.courseId, id, teacher.id, homeworkTitle, description],
  );
  return { id, template, title, homeworkTitle, description };
}

async function assignSubmittedHomework(db, teacher, lesson, name) {
  const { rows: [{ id: student }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', $1) RETURNING id",
    [name],
  );
  const { rows: [{ id: enrollment }] } = await db.query(
    "INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2) RETURNING id",
    [teacher.courseId, student],
  );
  const { rows: [{ id }] } = await db.query(
    `INSERT INTO homework_assignments (template_id, student_id, enrollment_id, teacher_id, status)
     VALUES ($1, $2, $3, $4, 'Submitted') RETURNING id`,
    [lesson.template, student, enrollment, teacher.id],
  );
  await db.query(
    "INSERT INTO homework_submissions (assignment_id, file_url) VALUES ($1, $2)",
    [id, "https://example.invalid/fixture-homework"],
  );
  return { ...lesson, assignmentId: id, studentName: `Тестовый ${name}` };
}

async function seedHomework(db) {
  const first = await createTeacher(db, "north", "Север");
  const second = await createTeacher(db, "south", "Юг");
  const empty = await createLesson(db, first, 1, "Урок без работ", null);
  const sparse = await createLesson(db, first, 2, "Уравнения и проверка", null);
  const long = await createLesson(db, first, 3, "Порядок действий", longDescription);
  const other = await createLesson(db, second, 1, sparse.title, "Описание второго курса.");
  return {
    first, second, empty,
    firstWorks: [
      await assignSubmittedHomework(db, first, sparse, "ИзСевернойГруппы"),
      await assignSubmittedHomework(db, first, long, "СДлиннымУсловием"),
    ],
    secondWorks: [await assignSubmittedHomework(db, second, other, "ИзЮжнойГруппы")],
  };
}

async function openTeacherWorkspace(page, origin, teacher) {
  await page.goto(`${origin}/#account`);
  await page.getByRole("tab", { name: "Команда", exact: true }).click();
  const form = page.locator("#staff-login-form");
  await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Teacher");
  await form.getByLabel("Логин").fill(teacher.login);
  await form.getByLabel("Пароль").fill(teacher.password);

  const [workspace] = await Promise.all([
    page.waitForResponse((response) =>
      response.url() === `${origin}/api/staff/workspace` && response.request().method() === "GET"),
    page.waitForResponse((response) =>
      response.url() === `${origin}/api/staff/login` && response.request().method() === "POST")
      .then(async (login) => {
        assert.equal(login.status(), 200);
        const profile = await login.json();
        assert.equal(profile.source, "database");
        assert.equal(profile.staff?.role, "Teacher");
      }),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(workspace.status(), 200);
  return workspace.json();
}

function checkHomeworkResponse(payload, teacher, works, empty) {
  const expected = works.map(({ assignmentId, id: lessonId, description }) => ({
    assignmentId, lessonId, description, courseId: teacher.courseId, status: "Submitted",
  }));
  const items = payload.homeworks.map((work) => ({
    assignmentId: work.homeworkAssignmentId,
    lessonId: work.lessonId,
    description: work.homeworkDescription,
    courseId: work.courseId,
    status: work.homeworkStatus,
  }));
  assert.deepEqual(items.sort((left, right) => left.assignmentId - right.assignmentId), expected);
  const counts = works.map(({ id }) => [id, 1]);
  if (empty) counts.unshift([empty.id, 0]);
  assert.deepEqual(payload.homeworkStats.map((stat) => [stat.lessonId, stat.homeworkTotal]), counts);
}

async function verifyHomeworkList(browser, origin, width, teacher, works, empty) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  try {
    context.setDefaultTimeout(8000);
    const unexpectedWrites = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.method() === "GET" || (request.method() === "POST" && url.pathname === "/api/staff/login")) {
        return route.continue();
      }
      unexpectedWrites.push(`${request.method()} ${url.pathname}`);
      return route.abort();
    });

    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const payload = await openTeacherWorkspace(page, origin, teacher);
    checkHomeworkResponse(payload, teacher, works, empty);

    await page.locator('#staff-side-nav [data-staff-page="homework"]').click();
    const content = page.locator("#staff-workspace-content");
    const courses = content.locator("[data-staff-open-course]");
    assert.equal(await courses.count(), 1);
    await courses.filter({ hasText: teacher.title }).click();
    const lessons = content.locator("[data-staff-open-lesson]");
    assert.equal(await lessons.count(), works.length + Number(Boolean(empty)));

    if (empty) {
      await lessons.filter({ hasText: empty.title }).click();
      await content.getByText("По этому уроку пока нет работ в базе.", { exact: true }).waitFor();
      assert.equal(await content.locator(".staff-card").count(), 0);
      await content.getByRole("button", { name: "К урокам", exact: true }).click();
    }

    for (const work of works) {
      await lessons.filter({ hasText: work.title }).click();
      const card = content.locator(".staff-card");
      assert.equal(await card.count(), 1);
      await card.getByRole("heading", { name: work.homeworkTitle, exact: true }).waitFor();
      await card.getByText(work.studentName, { exact: true }).waitFor();
      await card.getByText("На проверке", { exact: true }).waitFor();
      await card.locator("p").getByText(work.description ?? work.title, { exact: true }).waitFor();
      await card.locator("summary").click();
      const review = card.getByRole("button", { name: "Проверить", exact: true });
      await review.scrollIntoViewIfNeeded();
      const box = await review.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1,
        "Кнопка проверки должна помещаться на экране");
      await review.click({ trial: true });
      assert.doesNotMatch(await content.innerText(), /\b(?:undefined|NaN)\b/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        "Страница не должна прокручиваться по горизонтали");
      await content.getByRole("button", { name: "К урокам", exact: true }).click();
    }
    assert.deepEqual(errors, [], "Необработанные ошибки браузера");
    assert.deepEqual(unexpectedWrites, [], "После входа проверка должна только читать данные");
  } finally {
    await context.close();
  }
}

test("Список ДЗ преподавателя со штатным входом и локальной PostgreSQL", { timeout: 180_000 }, async (t) => {
  await withTemporaryDatabase("teacher_homework_list", async (db, url) => {
    await withApp(url, async (origin) => {
      const fixture = await seedHomework(db);
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH,
        args: ["--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
        for (const width of [360, 1440]) {
          await t.test(`${width} CSS px · пустой урок, пропущенное описание и длинный текст`,
            () => verifyHomeworkList(browser, origin, width, fixture.first, fixture.firstWorks, fixture.empty));
          await t.test(`${width} CSS px · другой преподаватель и одноимённый урок`,
            () => verifyHomeworkList(browser, origin, width, fixture.second, fixture.secondWorks));
        }
      } finally {
        await browser.close();
      }
    });
  });
  t.diagnostic("Временная база удалена, отсутствие проверено в pg_database.");
});
