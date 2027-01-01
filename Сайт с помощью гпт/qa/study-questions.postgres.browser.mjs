import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { join } from "node:path";

import { chromium } from "playwright-core";
import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

async function seed(db) {
  const { rows: [student] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  const { rows: [teacher, otherTeacher] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель'), ('Другой', 'Преподаватель') RETURNING id",
  );
  const password = randomBytes(24).toString("hex");
  const hash = createHash("sha256").update(password).digest("hex");
  await db.query("INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, 'fixture-student', $2)",
    [student.id, hash]);
  await db.query("INSERT INTO staff_accounts (role, teacher_id, login, password_hash) VALUES ('Teacher', $1, 'fixture-teacher', $3), ('Teacher', $2, 'fixture-other', $3)",
    [teacher.id, otherTeacher.id, hash]);
  const { rows: [first, second, unrelated] } = await db.query(
    `INSERT INTO courses (slug, title, teacher_id) VALUES
      ('algebra', 'Алгебра', $1), ('geometry', 'Геометрия', $1), ('other', 'Другой курс', $2) RETURNING id`,
    [teacher.id, otherTeacher.id],
  );
  await db.query("INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $3), ($2, $3)", [first.id, second.id, student.id]);
  const { rows: [chat] } = await db.query(
    `INSERT INTO chats (student_id, teacher_id, chat_type, target_role, title)
     VALUES ($1, $2, 'StudentTeacher', 'Teacher', 'Исходный чат') RETURNING id`,
    [student.id, teacher.id],
  );
  return { studentId: student.id, otherTeacherId: otherTeacher.id, chatId: chat.id, password,
    first: first.id, second: second.id, unrelated: unrelated.id };
}

async function verifyEpisodes(db, origin, fixture) {
  const { studentId, otherTeacherId, chatId, password, first, second, unrelated } = fixture;
  const json = { "Content-Type": "application/json" };
  const login = async (path, name, role) => {
    const response = await fetch(origin + path, { method: "POST", headers: json,
      body: JSON.stringify({ login: name, password, role }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const student = await login("/api/auth/login", "fixture-student");
  const teacher = (await login("/api/staff/login", "fixture-teacher", "Teacher")).staff;
  const other = (await login("/api/staff/login", "fixture-other", "Teacher")).staff;
  const pupil = { "X-Student-Id": studentId, "X-Auth-Token": student.account.authToken };
  const staff = (actor) => ({
    "X-Staff-Id": actor.staffId, "X-Staff-Role": actor.role, "X-Staff-Auth-Token": actor.authToken,
  });
  const send = async (auth, body, expected) => {
    const response = await fetch(origin + "/api/messages", { method: "POST", headers: { ...json, ...auth },
      body: JSON.stringify({ conversationId: chatId, attemptId: randomUUID(), ...body }) });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const getCourses = async () => {
    const response = await fetch(origin + "/api/messages?conversationId=" + chatId, { headers: pupil });
    assert.equal(response.status, 200);
    return (await response.json()).studyQuestionCourses;
  };
  const episodes = async () => (await db.query("SELECT * FROM study_question_episodes ORDER BY id")).rows;
  await send(pupil, { messageText: "Старая переписка", attemptId: null }, 201);
  assert.equal((await episodes()).length, 0);
  await send(pupil, { messageText: "Выбор курса", studyQuestion: true }, 400);
  await send(pupil, { messageText: "Чужой курс", studyQuestion: true, studyCourseId: unrelated }, 403);
  await send(staff(other), { messageText: "Чужой преподаватель", studyCourseId: first }, 403);
  await send(staff(teacher), { messageText: "Неверная роль", studyQuestion: true, studyCourseId: first }, 403);
  const question = { messageText: "Первый вопрос", studyQuestion: true, studyCourseId: first, attemptId: randomUUID() };
  const requests = await Promise.all([201, 200].map(async () => {
    const response = await fetch(origin + "/api/messages", { method: "POST", headers: { ...json, ...pupil },
      body: JSON.stringify({ conversationId: chatId, ...question }) });
    return { status: response.status, ...(await response.json()) };
  }));
  assert.deepEqual(requests.map(({ status }) => status).sort(), [200, 201], JSON.stringify(requests));
  assert.equal(requests[0].messageId, requests[1].messageId);
  const [opening] = await episodes();
  await send(pupil, { ...question, messageText: "Другая попытка" }, 409);
  const supplement = await send(pupil, { messageText: "Дополнение", studyCourseId: first }, 201);
  assert.equal((await episodes())[0].started_at.getTime(), opening.started_at.getTime());
  assert.equal((await db.query("SELECT study_question_episode_id FROM chat_messages WHERE id = $1", [supplement.messageId]))
    .rows[0].study_question_episode_id, opening.id);
  const read = await fetch(origin + "/api/messages?markRead=1&conversationId=" + chatId, { headers: staff(teacher) });
  assert.equal(read.status, 200);
  assert.equal((await episodes())[0].closed_at, null);
  await send(pupil, { messageText: "Другой курс", studyQuestion: true, studyCourseId: second }, 201);
  await send(staff(teacher), { messageText: "Ответ без курса" }, 400);
  const reply = await send(staff(teacher), { messageText: "Ответ на первый вопрос", studyCourseId: first }, 201);
  const another = await send(staff(teacher), { messageText: "Следующий ответ", studyCourseId: first }, 201);
  const [answered, stillWaiting] = await episodes();
  assert.equal(answered.reply_message_id, reply.messageId);
  assert.notEqual(answered.reply_message_id, another.messageId);
  assert.equal(stillWaiting.closed_at, null);
  const courses = await getCourses();
  assert.ok(courses.find(({ courseId }) => courseId === first).lastAnsweredAt);
  assert.ok(courses.find(({ courseId }) => courseId === second).waitingSince);
  await db.query("UPDATE course_enrollments SET status = 'Cancelled' WHERE course_id = $1", [second]);
  assert.equal((await episodes())[1].excluded_reason, "cancelled");
  assert.ok(!(await getCourses()).some(({ courseId }) => courseId === second));
  await send(pupil, { messageText: "Отозванный курс", studyQuestion: true, studyCourseId: second }, 403);
  await db.query("UPDATE course_enrollments SET status = 'Active' WHERE course_id = $1", [second]);
  assert.equal((await getCourses()).find(({ courseId }) => courseId === second).waitingSince, null);
  await send(pupil, { messageText: "Новый вопрос", studyQuestion: true, studyCourseId: first }, 201);
  await db.query("UPDATE course_enrollments SET teacher_id = $1 WHERE course_id = $2", [otherTeacherId, first]);
  assert.equal((await episodes())[2].excluded_reason, "reassigned");
}

async function verifyComposer(browser, origin, fixture, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/#account");
    const form = page.locator("#login-form");
    await page.getByRole("tab", { name: "Ученик", exact: true }).click();
    await form.getByLabel("Логин").fill("fixture-student");
    await form.getByLabel("Пароль").fill(fixture.password);
    const [login] = await Promise.all([
      page.waitForResponse((response) => response.url() === origin + "/api/auth/login" &&
        response.request().method() === "POST"),
      form.getByRole("button", { name: "Войти", exact: true }).click(),
    ]);
    assert.equal(login.status(), 200);
    await page.goto(origin + "/#messages");
    await page.locator(`[data-conversation-id="${fixture.chatId}"]`).click();
    const composer = page.locator("#message-form");
    const course = composer.getByLabel("Курс для учебного вопроса");
    const question = composer.getByLabel("Вопрос преподавателю");
    const input = composer.getByRole("textbox", { name: "Сообщение" });
    await course.waitFor();
    assert.ok(await course.evaluate((element) => {
      const { width, height } = element.getBoundingClientRect();
      return Number.parseFloat(getComputedStyle(element).fontSize) >= 14 && width >= 200 && height >= 44;
    }), "The course selector is readable and large enough to use");
    const questionLabel = composer.locator("#message-study-question-label");
    assert.ok(await questionLabel.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).fontSize) >= 14 &&
      element.getBoundingClientRect().height >= 44));
    await question.check();
    await input.fill("Черновик без курса");
    await composer.getByRole("button", { name: "Отправить вопрос" }).click();
    await composer.getByText("Выберите курс.", { exact: true }).waitFor();
    assert.equal(await course.evaluate((element) => document.activeElement === element), true);
    await course.selectOption(String(fixture.first));
    await question.check();
    await input.fill("Вопрос по алгебре");
    await course.selectOption(String(fixture.second));
    assert.equal(await input.inputValue(), "");
    await input.fill("Черновик по геометрии");
    await course.selectOption(String(fixture.first));
    assert.equal(await input.inputValue(), "Вопрос по алгебре");
    assert.equal(await question.isChecked(), true);
    await composer.getByRole("button", { name: "Отправить вопрос" }).click();
    await composer.locator("#message-study-status").filter({ hasText: "Ждёт ответа" }).waitFor();
    await course.selectOption(String(fixture.second));
    assert.equal(await input.inputValue(), "Черновик по геометрии");
    await course.selectOption(String(fixture.first));
    assert.equal(await input.inputValue(), "");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (process.env.YAR431_EVIDENCE) {
      await composer.screenshot({ path: join(process.env.YAR431_EVIDENCE, `study-question-${width}.png`) });
    }
  } finally {
    await context.close();
  }
}

test("study questions are atomic, scoped and excluded when access changes", { timeout: 30000 }, () =>
  withTemporaryDatabase("study_questions_api", (db, url) => withApp(url, async (origin) =>
    verifyEpisodes(db, origin, await seed(db)))));

test("learner composer preserves independent course drafts", { timeout: 75000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [360, 1440]) {
      await t.test(`${width} CSS px`, () =>
        withTemporaryDatabase("study_questions_browser", (db, url) => withApp(url, async (origin) =>
          verifyComposer(browser, origin, await seed(db), width))));
    }
  } finally {
    await browser.close();
  }
});

async function verifyTeacherReply(browser, db, origin, width) {
  const { studentId, chatId, password, first, second } = await seed(db);
  const json = { "Content-Type": "application/json" };
  const studentLogin = await fetch(origin + "/api/auth/login", {
    method: "POST", headers: json, body: JSON.stringify({ login: "fixture-student", password }),
  });
  assert.equal(studentLogin.status, 200);
  const { account } = await studentLogin.json();
  for (const courseId of [first, second]) {
    const question = await fetch(origin + "/api/messages", {
      method: "POST",
      headers: { ...json, "X-Student-Id": studentId, "X-Auth-Token": account.authToken },
      body: JSON.stringify({ conversationId: chatId, messageText: "Тестовый вопрос",
        studyQuestion: true, studyCourseId: courseId, attemptId: randomUUID() }),
    });
    assert.equal(question.status, 201);
  }

  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/#account");
    await page.getByRole("tab", { name: "Команда", exact: true }).click();
    const login = page.locator("#staff-login-form");
    await login.locator('[name="role"]').selectOption("Teacher");
    await login.getByLabel("Логин").fill("fixture-teacher");
    await login.getByLabel("Пароль").fill(password);
    const [response] = await Promise.all([
      page.waitForResponse((response) =>
        response.url() === origin + "/api/staff/login" && response.request().method() === "POST"),
      login.getByRole("button", { name: "Войти", exact: true }).press("Enter"),
    ]);
    assert.equal(response.status(), 200);
    await page.goto(origin + "/#staff-messages");
    await page.locator(`[data-conversation-id="${chatId}"]`).press("Enter");

    const composer = page.locator("#message-form");
    const course = composer.getByLabel("Курс для ответа");
    const input = composer.getByRole("textbox", { name: "Сообщение" });
    const send = composer.getByRole("button", { name: "Отправить", exact: true });
    await course.waitFor();

    const lessonDraft = "Черновик по геометрии";
    await course.selectOption(String(second));
    await input.fill(lessonDraft);
    await course.selectOption("");

    const reply = "Черновик ответа до выбора курса";
    await input.fill(reply);
    await send.press("Enter");
    await composer.getByText("Выберите курс.", { exact: true }).waitFor();
    assert.equal(await course.evaluate((element) => document.activeElement === element), true);
    if (process.env.YAR834_EVIDENCE) {
      await composer.screenshot({ path: join(process.env.YAR834_EVIDENCE, `teacher-reply-before-choice-${width}.png`) });
    }

    await course.press("End");
    assert.equal(await course.inputValue(), String(second));
    assert.equal(await input.inputValue(), lessonDraft);
    await course.press("Home");
    assert.equal(await input.inputValue(), reply);
    await course.press("ArrowDown");
    assert.equal(await course.inputValue(), String(first));
    assert.equal(await input.inputValue(), reply, "Choosing the course must retain the typed reply");
    if (process.env.YAR834_EVIDENCE) {
      await composer.screenshot({ path: join(process.env.YAR834_EVIDENCE, `teacher-reply-after-choice-${width}.png`) });
    }

    const [sent] = await Promise.all([
      page.waitForResponse((response) =>
        response.url() === origin + "/api/messages" && response.request().method() === "POST"),
      send.press("Enter"),
    ]);
    assert.equal(sent.status(), 201);
    const { messageId } = await sent.json();
    const { rows } = await db.query(
      "SELECT course_id, reply_message_id FROM study_question_episodes WHERE chat_id = $1 ORDER BY course_id",
      [chatId],
    );
    assert.deepEqual(rows, [{ course_id: first, reply_message_id: messageId }, { course_id: second, reply_message_id: null }]);
    const { rows: [{ count }] } = await db.query(
      "SELECT COUNT(*)::int AS count FROM chat_messages WHERE chat_id = $1 AND sender_role = 'Teacher' AND message_text = $2",
      [chatId, reply],
    );
    assert.equal(count, 1);
    await course.press("End");
    assert.equal(await input.inputValue(), lessonDraft);
  } finally {
    await page.close();
  }
}

test("teacher reply remains in the composer after a required course selection", { timeout: 75000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [360, 1440]) {
      await t.test(`${width} CSS px`, () =>
        withTemporaryDatabase("study_teacher_reply", (db, url) => withApp(url, (origin) =>
          verifyTeacherReply(browser, db, origin, width))));
    }
  } finally {
    await browser.close();
  }
});
