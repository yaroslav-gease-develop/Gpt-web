import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const courseTitle = "Тестовый курс математики";
const teacherName = "Анна Петрова";
const patientTimeout = 8_000;

async function insert(db, statement, params) {
  const { rows: [{ id }] } = await db.query(statement + " RETURNING id", params);
  return id;
}

async function seedGroup(db, curatorId, { suffix, lessonCount, assigned }) {
  const teacherId = assigned
    ? await insert(db, "INSERT INTO teachers (first_name, last_name) VALUES ('Анна', 'Петрова')", [])
    : null;
  const title = assigned ? courseTitle : "Курс без преподавателя";
  const courseId = await insert(db,
    "INSERT INTO courses (slug, title, teacher_id, curator_id) VALUES ($1, $2, $3, $4)",
    ["fixture-filters-" + suffix, title, teacherId, curatorId]);
  const studentId = await insert(db,
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', $1)", [suffix]);
  const enrollmentId = await insert(db,
    "INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2)", [courseId, studentId]);
  const items = [];
  for (let number = 1; number <= lessonCount; number++) {
    const marker = suffix + " " + number;
    const lesson = "Урок " + marker;
    const homework = "Тестовое ДЗ " + marker;
    const note = "Тестовый конспект " + marker;
    const lessonId = await insert(db,
      "INSERT INTO lessons (course_id, lesson_number, title) VALUES ($1, $2, $3)",
      [courseId, number, lesson]);
    const noteId = await insert(db,
      "INSERT INTO notes (course_id, lesson_id, title) VALUES ($1, $2, $3)",
      [courseId, lessonId, note]);
    const templateId = await insert(db,
      "INSERT INTO homework_templates (course_id, lesson_id, teacher_id, title) VALUES ($1, $2, $3, $4)",
      [courseId, lessonId, teacherId, homework]);
    await db.query(
      "INSERT INTO homework_assignments (template_id, student_id, enrollment_id, teacher_id, status) VALUES ($1, $2, $3, $4, 'Checked')",
      [templateId, studentId, enrollmentId, teacherId]);
    items.push({ lesson, homework, note, noteId });
  }
  return { courseId, teacherId, title, items };
}

async function seedWorkspace(db) {
  const login = "fixture-filters-" + randomBytes(8).toString("hex");
  const password = randomBytes(24).toString("hex");
  const curatorId = await insert(db,
    "INSERT INTO curators (first_name, last_name) VALUES ('Тестовый', 'Куратор')", []);
  await db.query(
    "INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, $2, $3)",
    [curatorId, login, createHash("sha256").update(password).digest("hex")]);
  const groups = [
    await seedGroup(db, curatorId, { suffix: "Альфа", lessonCount: 1, assigned: true }),
    await seedGroup(db, curatorId, { suffix: "Бета", lessonCount: 2, assigned: true }),
    await seedGroup(db, curatorId, { suffix: "Без преподавателя", lessonCount: 1, assigned: false }),
  ];
  return { login, password, groups };
}

async function signIn(page, origin, { login, password }) {
  await page.goto(origin + "/#account");
  await page.getByRole("tab", { name: "Команда", exact: true }).click();
  const form = page.locator("#staff-login-form");
  await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Curator");
  await form.getByLabel("Логин").fill(login);
  await form.getByLabel("Пароль").fill(password);
  const [loginResponse, workspace] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/staff/login" && r.request().method() === "POST"),
    page.waitForResponse(r => r.url() === origin + "/api/staff/workspace" && r.request().method() === "GET"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(loginResponse.status(), 200);
  const profile = await loginResponse.json();
  assert.equal(profile.source, "database");
  assert.equal(profile.staff.role, "Curator");
  assert.equal(workspace.status(), 200);
  return workspace.json();
}

function checkWorkspace(payload, groups) {
  assert.equal(payload.source, "database");
  for (const [field, titleKey, titleType] of [
    ["homeworks", "homeworkTitle", "homework"], ["notes", "materialTitle", "note"],
  ]) {
    const actual = payload[field].map(row => [row.courseId, row.teacherId, row[titleKey]]);
    const expected = groups.flatMap(group => group.items.map(item => [group.courseId, group.teacherId, item[titleType]]));
    assert.deepEqual(actual.sort(), expected.sort(), field + " must keep course and teacher identity");
  }
  const actual = payload.homeworkStats.map(row => [row.courseId, row.teacherId, row.checkedTotal]);
  const expected = groups.flatMap(group => group.items.map(() => [group.courseId, group.teacherId, 1]));
  assert.deepEqual(actual.sort(), expected.sort(), "API counters must come from the same course and teacher");
}

function filterFor(content, field) {
  return content.locator('[data-staff-filter="' + field + '"]');
}

function keyFor(id) {
  return id === null ? "unassigned" : "id:" + id;
}

async function checkOptions(content, [alpha, beta, incomplete]) {
  const fields = [
    ["teacher", [alpha.teacherId, beta.teacherId, null], [teacherName + " · " + courseTitle, "Преподаватель не определён"]],
    ["course", [alpha.courseId, beta.courseId, incomplete.courseId], [courseTitle + " · " + teacherName, incomplete.title]],
  ];
  for (const [field, ids, [duplicateLabel, thirdLabel]] of fields) {
    const options = await filterFor(content, field).locator("option").evaluateAll(nodes =>
      nodes.map(node => [node.value, node.textContent.trim()]));
    const expected = [
      ["", "Все"],
      [keyFor(ids[0]), duplicateLabel + " (вариант 1)"],
      [keyFor(ids[1]), duplicateLabel + " (вариант 2)"],
      [keyFor(ids[2]), thirdLabel],
    ];
    assert.deepEqual(options, expected, field + " must expose distinct labels without technical IDs");
  }
}

async function assertCourseCards(content, scope, expected) {
  const cards = content.locator("[data-staff-open-course]");
  assert.deepEqual(
    (await cards.evaluateAll(nodes => nodes.map(node => node.dataset.courseId))).sort(),
    expected.map(group => String(group.courseId)).sort(),
    scope + " course results",
  );
  for (const group of expected) {
    const card = content.locator('[data-staff-open-course][data-course-id="' + group.courseId + '"]');
    await card.getByText(group.items.length + " урок.", { exact: true }).waitFor();
    const label = scope === "homework" ? " проверено" : " ждёт";
    await card.getByText(group.items.length + label, { exact: true }).waitFor();
  }
  if (expected.length === 0) {
    const empty = scope === "homework"
      ? "По выбранным фильтрам нет домашних заданий для кураторской оценки."
      : "По выбранным фильтрам нет материалов.";
    await content.getByText(empty, { exact: true }).waitFor();
  }
}

async function assertHeadings(content, expected) {
  assert.deepEqual(await content.locator("article.staff-card h3").allTextContents(), expected);
}

async function checkCourseDetails(content, scope, group) {
  await content.locator('[data-staff-open-course][data-course-id="' + group.courseId + '"]').click();
  if (scope === "notes") {
    await assertHeadings(content, group.items.map(item => item.note));
  } else {
    const lessons = content.locator("[data-staff-open-lesson]");
    assert.deepEqual(await lessons.locator(".staff-step-card__top strong").allTextContents(),
      group.items.map(item => item.lesson));
    for (const item of group.items) {
      await lessons.filter({ hasText: item.lesson }).click();
      await assertHeadings(content, [item.homework]);
      await content.getByRole("button", { name: "К урокам", exact: true }).click();
    }
  }
  await content.getByRole("button", { name: "К курсам", exact: true }).click();
}

async function checkFilters(page, scope, groups) {
  const [alpha, beta, incomplete] = groups;
  await page.locator('#staff-side-nav [data-staff-page="' + scope + '"]').click();
  const content = page.locator("#staff-workspace-content");
  await checkOptions(content, groups);
  const cases = [
    ["", "", groups],
    [keyFor(alpha.teacherId), "", [alpha]],
    [keyFor(beta.teacherId), "", [beta]],
    ["", keyFor(alpha.courseId), [alpha]],
    ["", keyFor(beta.courseId), [beta]],
    [keyFor(beta.teacherId), keyFor(beta.courseId), [beta]],
    [keyFor(alpha.teacherId), keyFor(beta.courseId), []],
    ["unassigned", "", [incomplete]],
    ["", "", groups],
  ];
  for (const [teacher, course, expected] of cases) {
    await filterFor(content, "teacher").selectOption(teacher);
    await filterFor(content, "course").selectOption(course);
    await assertCourseCards(content, scope, expected);
    if (expected.length === 1) {
      await checkCourseDetails(content, scope, expected[0]);
    }
  }
}

async function openBrowserPage(browser, origin, width, fixture, verify) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  try {
    context.setDefaultTimeout(patientTimeout);
    await context.route("**/*", route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const payload = await signIn(page, origin, fixture);
    await verify(page, payload);
    assert.deepEqual(errors, [], "Unhandled browser errors");
  } finally {
    await context.close();
  }
}

test("Фильтры куратора сохраняют различие одноимённых курсов и преподавателей", { timeout: 180_000 }, async suite => {
  await withTemporaryDatabase("curator_filters", async (db, url) => {
    await withApp(url, async origin => {
      const fixture = await seedWorkspace(db);
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      try {
        suite.diagnostic("Chromium " + browser.version());
        for (const width of [360, 1440]) {
          await suite.test(width + " CSS px · ДЗ и конспекты", () =>
            openBrowserPage(browser, origin, width, fixture, async (page, payload) => {
              checkWorkspace(payload, fixture.groups);
              await checkFilters(page, "homework", fixture.groups);
              await checkFilters(page, "notes", fixture.groups);
              assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
                "Page must fit the viewport");
            }));
        }
        await suite.test("изменённый конспект перестаёт совпадать с ожидаемым результатом", async () => {
          const [alpha] = fixture.groups;
          const [item] = alpha.items;
          const newTitle = "Изменённый тестовый конспект";
          await db.query("UPDATE notes SET title = $1 WHERE id = $2", [newTitle, item.noteId]);
          await openBrowserPage(browser, origin, 1440, fixture, async (page, payload) => {
            assert.equal(payload.notes.find(note => note.noteId === item.noteId).materialTitle, newTitle);
            await page.locator('#staff-side-nav [data-staff-page="notes"]').click();
            const content = page.locator("#staff-workspace-content");
            await filterFor(content, "course").selectOption(keyFor(alpha.courseId));
            await content.locator('[data-staff-open-course][data-course-id="' + alpha.courseId + '"]').click();
            await assert.rejects(assertHeadings(content, [item.note]), { code: "ERR_ASSERTION" });
            await assertHeadings(content, [newTitle]);
          });
        });
      } finally {
        await browser.close();
      }
    });
  });
  suite.diagnostic("Временная PostgreSQL удалена, отсутствие базы подтверждено.");
});
