import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

async function seedNotifications(db) {
  const student = { login: "fixture-notification-student", password: randomBytes(24).toString("hex") };
  const curator = { login: "fixture-notification-curator", password: randomBytes(24).toString("hex") };
  const hash = (password) => createHash("sha256").update(password).digest("hex");
  const { rows: [{ id: studentId }] } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Тестовый', 'Ученик') RETURNING id",
  );
  const { rows: [{ id: curatorId }] } = await db.query(
    "INSERT INTO curators (first_name, last_name) VALUES ('Тестовый', 'Куратор') RETURNING id",
  );
  const { rows: [{ id: teacherId }] } = await db.query(
    "INSERT INTO teachers (first_name, last_name) VALUES ('Тестовый', 'Преподаватель') RETURNING id",
  );
  await db.query("INSERT INTO student_accounts (student_id, login, password_hash) VALUES ($1, $2, $3)",
    [studentId, student.login, hash(student.password)]);
  await db.query("INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, $2, $3)",
    [curatorId, curator.login, hash(curator.password)]);

  const { rows: [{ id: courseId }] } = await db.query(
    "INSERT INTO courses (slug, title, teacher_id, curator_id) VALUES ('fixture-notification', 'Тестовый курс', $1, $2) RETURNING id",
    [teacherId, curatorId],
  );
  const { rows: [{ id: enrollmentId }] } = await db.query(
    "INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2) RETURNING id",
    [courseId, studentId],
  );
  const { rows } = await db.query(
    `WITH fixture_lessons AS (
       INSERT INTO lessons (course_id, lesson_number, title)
       SELECT $1, n, 'Тестовый урок ' || n FROM generate_series(1, 3) AS n
       RETURNING id, lesson_number
     ), templates AS (
       INSERT INTO homework_templates (course_id, lesson_id, teacher_id, title)
       SELECT $1, id, $2, 'Тестовое ДЗ ' || lesson_number FROM fixture_lessons
       RETURNING id, lesson_id
     ), assignments AS (
       INSERT INTO homework_assignments (template_id, student_id, enrollment_id, teacher_id, status)
       SELECT id, $3, $4, $2, 'Submitted' FROM templates
       RETURNING id, template_id
     ), submissions AS (
       INSERT INTO homework_submissions (assignment_id)
       SELECT id FROM assignments
       RETURNING id, assignment_id
     )
     SELECT submissions.id
     FROM submissions
     JOIN assignments ON assignments.id = submissions.assignment_id
     JOIN templates ON templates.id = assignments.template_id
     JOIN fixture_lessons ON fixture_lessons.id = templates.lesson_id
     ORDER BY fixture_lessons.lesson_number`,
    [courseId, teacherId, studentId, enrollmentId],
  );
  return { student, curator, studentId, submissions: rows.map(({ id }) => id) };
}

async function setChecked(db, id, checkedAt) {
  const status = checkedAt ? "Checked" : "Submitted";
  const { rows: [{ assignment_id: assignmentId }] } = await db.query(
    "UPDATE homework_submissions SET status = $2, checked_at = $3, score = $4 WHERE id = $1 RETURNING assignment_id",
    [id, status, checkedAt, checkedAt ? 8 : null],
  );
  await db.query("UPDATE homework_assignments SET status = $2 WHERE id = $1", [assignmentId, status]);
}

async function signIn(page, origin, profile, role) {
  await page.goto(`${origin}/#account`);
  await page.getByRole("tab", { name: role === "student" ? "Ученик" : "Команда", exact: true }).click();
  const student = role === "student";
  const form = page.locator(student ? "#login-form" : "#staff-login-form");
  if (!student) await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Curator");
  await form.getByLabel("Логин").fill(profile.login);
  await form.getByLabel("Пароль").fill(profile.password);
  const endpoint = student ? "/api/auth/login" : "/api/staff/login";
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url() === origin + endpoint && candidate.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  const payload = await response.json();
  if (student) return payload.student.studentId;
  assert.equal(payload.source, "database");
  assert.equal(payload.staff.role, "Curator");
  return payload.staff.staffId;
}

function notificationPanel(page) {
  const button = page.getByRole("button", { name: "Уведомления", exact: true });
  const panel = page.locator("#notification-panel");
  const badge = button.locator("span");
  return {
    toggle: () => button.click(),
    async expectCount(expected) {
      await badge.filter({ hasText: new RegExp(`^${expected}$`) }).waitFor({ state: "attached" });
      assert.equal(await badge.textContent(), String(expected));
    },
    async expectItems(expected) {
      const ids = await panel.locator("[data-notification-id]").evaluateAll((items) =>
        items.map((item) => item.dataset.notificationId));
      assert.deepEqual(ids, expected);
    },
  };
}

async function refreshNotifications(page, role, expected) {
  // Use the same refresh methods as the page. The temporary server answers from PostgreSQL.
  const refresh = role === "student" ? "loadAccount" : "loadStaffWorkspace";
  const payload = await page.evaluate((method) => window[method](), refresh);
  assert.ok(payload);
  assert.deepEqual(payload.notifications.map((item) => item.notificationId), expected);
}

async function verifyReadHistory(page, db, role, submissions) {
  const [first, second, third] = submissions;
  const prefix = role === "student" ? "homework" : "curator-checked";
  const [a, b, c] = submissions.map((id) => `${prefix}-${id}`);
  const panel = notificationPanel(page);
  await refreshNotifications(page, role, [b, a]);
  await panel.expectCount(2);
  await panel.toggle();
  await panel.expectCount(0);
  await panel.expectItems([b, a]);
  await panel.toggle();

  await setChecked(db, first, null);
  await refreshNotifications(page, role, [b]);
  await panel.expectItems([b]);
  await panel.expectCount(0);

  await setChecked(db, first, "2026-01-01T12:00:00Z");
  await refreshNotifications(page, role, [b, a]);
  await panel.expectItems([b, a]);
  await panel.expectCount(0);

  await setChecked(db, third, "2026-01-03T12:00:00Z");
  await refreshNotifications(page, role, [c, b, a]);
  await panel.expectCount(1);
  await panel.toggle();
  await panel.expectItems([c, b, a]);
  await panel.expectCount(0);
  await panel.toggle();

  await page.reload();
  await refreshNotifications(page, role, [c, b, a]);
  await panel.expectItems([c, b, a]);
  await panel.expectCount(0);
  return [a, b, c].sort();
}

async function verifyProfiles(browser, width, db, origin) {
  const { student, curator, studentId, submissions } = await seedNotifications(db);
  await setChecked(db, submissions[0], "2026-01-01T12:00:00Z");
  await setChecked(db, submissions[1], "2026-01-02T12:00:00Z");
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const readIds = (key) => page.evaluate((storageKey) =>
      JSON.parse(localStorage.getItem(storageKey))?.sort() ?? null, key);

    assert.equal(await signIn(page, origin, student, "student"), studentId);
    const studentKey = `tutor-notifications-seen:student:${studentId}`;
    const studentRead = await verifyReadHistory(page, db, "student", submissions);
    assert.deepEqual(await readIds(studentKey), studentRead);
    await page.locator("#logout-button").click();

    await setChecked(db, submissions[2], null);
    const staffId = await signIn(page, origin, curator, "curator");
    const curatorKey = `tutor-notifications-seen:staff:Curator:${staffId}`;
    assert.equal(await readIds(curatorKey), null);
    const curatorRead = await verifyReadHistory(page, db, "curator", submissions);
    assert.deepEqual(await readIds(curatorKey), curatorRead);
    assert.deepEqual(await readIds(studentKey), studentRead);

    await page.locator(".topbar [data-open-account]").click();
    await page.locator("[data-staff-logout]").click();
    assert.equal(await signIn(page, origin, student, "student"), studentId);
    const studentFeed = [...submissions].reverse().map((id) => `homework-${id}`);
    await refreshNotifications(page, "student", studentFeed);
    await notificationPanel(page).expectItems(studentFeed);
    await notificationPanel(page).expectCount(0);
    assert.deepEqual(await readIds(curatorKey), curatorRead);
  } finally {
    await context.close();
  }
}

test("notification read counts survive real feed changes and stay separate per profile", { timeout: 180_000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-dev-shm-usage"],
  });
  try {
    t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
    for (const width of [360, 1440]) {
      await t.test(`${width} CSS px · ученик и куратор`, async () => {
        await withTemporaryDatabase("notification_read", (db, url) =>
          withApp(url, (origin) => verifyProfiles(browser, width, db, origin)));
      });
    }
  } finally {
    await browser.close();
  }
});
