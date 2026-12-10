import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import pg from "pg";

const origin = "https://fixtures.invalid";
const course = "course-access-fixture";
const homeworkLink = "https://drive.google.com/file/d/course-access-test/view";

async function startFixture(t) {
  const database = new URL(process.env.COURSE_ACCESS_TEST_DATABASE_URL);
  const admin = new pg.Client({ connectionString: database.href });
  await admin.connect();
  let client;
  let databaseCreated = false;
  let server;
  let exited;

  const name = `course_access_${randomBytes(8).toString("hex")}`;
  t.after(async () => {
    try {
      if (server) {
        server.kill();
        await exited;
      }
      await client?.end();
      if (databaseCreated) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE ${name}`);
  databaseCreated = true;
  database.pathname = `/${name}`;

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));

  server = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, DATABASE_URL: database.href, PORT: String(port), AUTO_MIGRATE: "true", NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = once(server, "exit");

  async function request(path, headers = {}, body) {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
    });
    return { status: response.status, cache: response.headers.get("cache-control"), data: await response.json() };
  }

  for (let attempt = 0; ; attempt++) {
    const health = await request("health").catch(() => null);
    if (health) {
      assert.equal(health.data.ok, true, health.data.bootstrapError);
      break;
    }
    assert.ok(attempt < 100 && server.exitCode === null, "Test application did not start");
    await delay(50);
  }

  client = new pg.Pool({ connectionString: database.href });
  const query = (sql, params) => client.query(sql, params);
  const id = async (sql, params) => (await query(sql, params)).rows[0].id;

  async function person(table) {
    return id(`INSERT INTO ${table} (first_name, last_name) VALUES ('Test', 'Fixture') RETURNING id`);
  }

  async function student(label) {
    const studentId = await person("students");
    const token = randomBytes(16).toString("hex");
    await query(
      `INSERT INTO student_accounts (student_id, login, password_hash, auth_token, auth_expires_at)
       VALUES ($1, $2, 'unused', $3, NOW() + INTERVAL '1 hour')`,
      [studentId, `access-${label}`, token],
    );
    return { studentId, headers: { "X-Student-Id": studentId, "X-Auth-Token": token } };
  }

  async function staff(role, personId, label) {
    const token = randomBytes(16).toString("hex");
    const login = `access-${role}-${label}`;
    if (role === "Admin") {
      personId = await id(
        `INSERT INTO admin_accounts (first_name, last_name, login, password_hash, auth_token, auth_expires_at)
         VALUES ('Test', 'Admin', $1, 'unused', $2, NOW() + INTERVAL '1 hour') RETURNING id`,
        [login, token],
      );
    } else {
      await query(
        `INSERT INTO staff_accounts (role, teacher_id, curator_id, login, password_hash, auth_token, auth_expires_at)
         VALUES ($1, $2, $3, $4, 'unused', $5, NOW() + INTERVAL '1 hour')`,
        [role, role === "Teacher" ? personId : null, role === "Curator" ? personId : null, login, token],
      );
    }
    return { "X-Staff-Id": personId, "X-Staff-Role": role, "X-Staff-Auth-Token": token };
  }

  const teacher = await person("teachers");
  const curator = await person("curators");
  const adminHeaders = await staff("Admin", null, "admin");
  const staffRoles = [
    { headers: await staff("Teacher", teacher, "assigned"), canRead: true },
    { headers: await staff("Curator", curator, "assigned"), canRead: true },
    { headers: await staff("Teacher", await person("teachers"), "other"), canRead: false },
    { headers: await staff("Curator", await person("curators"), "other"), canRead: false },
  ];

  const courseId = await id(
    "INSERT INTO courses (slug, title, teacher_id, curator_id) VALUES ($1, 'Access fixture', $2, $3) RETURNING id",
    [course, teacher, curator],
  );
  const lessonIds = [];
  for (const number of [1, 2]) {
    const lessonId = await id(
      `INSERT INTO lessons (course_id, lesson_number, title, video_url, notes_url, homework_review_url, homework_review_homework_url)
       VALUES ($1, $2, 'Fixture lesson', $3, $4, $5, $6) RETURNING id`,
      [courseId, number, `${origin}/video-${number}`, `${origin}/notes-${number}`, `${origin}/review-${number}`, `${origin}/v2-${number}`],
    );
    lessonIds.push(lessonId);
    await query(
      "INSERT INTO notes (course_id, lesson_id, title, file_url) VALUES ($1, $2, 'Fixture note', $3)",
      [courseId, lessonId, `${origin}/notes-${number}`],
    );
  }
  const templateId = await id(
    "INSERT INTO homework_templates (course_id, lesson_id, teacher_id, title, file_url) VALUES ($1, $2, $3, 'Fixture task', $4) RETURNING id",
    [courseId, lessonIds[1], teacher, `${origin}/task`],
  );
  const streamId = await id(
    `INSERT INTO live_streams (course_id, lesson_id, title, starts_at, stream_link, record_link)
     VALUES ($1, $2, 'Fixture stream', NOW() + INTERVAL '1 day', $3, $4) RETURNING id`,
    [courseId, lessonIds[1], `${origin}/live`, `${origin}/record`],
  );
  const enrolled = await student("enrolled");
  const other = await student("other");
  const enrollmentId = await id("INSERT INTO course_enrollments (course_id, student_id) VALUES ($1, $2) RETURNING id", [courseId, enrolled.studentId]);
  const assignmentId = await id(
    "INSERT INTO homework_assignments (template_id, student_id, enrollment_id, teacher_id) VALUES ($1, $2, $3, $4) RETURNING id",
    [templateId, enrolled.studentId, enrollmentId, teacher],
  );

  return { request, query, courseId, streamId, assignmentId, enrolled, other, adminHeaders, staffRoles };
}

test("course access with isolated PostgreSQL fixtures", { timeout: 30000 }, async (t) => {
  const { request, query, courseId, streamId, assignmentId, enrolled, other, adminHeaders, staffRoles } = await startFixture(t);
  const scoped = `courses/${course}/`;
  const chat = `streams/${streamId}/chat`;
  const submit = `homeworks/${assignmentId}/`;

  async function setEnrollment(status) {
    const result = await request(`admin/students/${enrolled.studentId}/enrollment`, adminHeaders, { courseId, status });
    assert.equal(result.status, 200, result.data.message);
  }

  async function readResources(headers, allowed) {
    const lessons = await request(scoped + "lessons", headers);
    assert.equal(lessons.status, 200, lessons.data.message);
    assert.equal(lessons.cache, "private, no-store");
    assert.equal(lessons.data.lessons[0].videoUrl, `${origin}/video-1`);
    assert.equal(lessons.data.lessons[0].notesUrl, `${origin}/notes-1`);
    assert.equal(lessons.data.lessons[0].homeworkReviewUrl, allowed ? `${origin}/review-1` : null);
    assert.equal(lessons.data.lessons[1].videoUrl, allowed ? `${origin}/video-2` : null);
    assert.equal(lessons.data.lessons[1].homeworkTaskUrl, allowed ? `${origin}/task` : null);

    for (const prefix of ["", scoped]) {
      const homework = await request(prefix + "homeworks", headers);
      assert.equal(homework.status, 200, homework.data.message);
      assert.equal(homework.data.items.some((item) => item.homeworkTaskUrl === `${origin}/task`), allowed);

      const notes = await request(prefix + "notes", headers);
      assert.equal(notes.status, 200, notes.data.message);
      assert.deepEqual(notes.data.items.filter((item) => item.courseSlug === course).map((item) => item.fileUrl),
        allowed ? [`${origin}/notes-1`, `${origin}/notes-2`] : [`${origin}/notes-1`]);

      const streams = await request(prefix + "streams", headers);
      assert.equal(streams.status, 200, streams.data.message);
      const stream = streams.data.items.find((item) => item.streamId === streamId);
      assert.ok(stream, "public schedule includes the stream");
      assert.equal(stream.streamLink, allowed ? `${origin}/live` : null);
      assert.equal(stream.recordLink, allowed ? `${origin}/record` : null);
    }
  }

  await t.test("guest, unenrolled, expired and active session", async () => {
    await readResources({}, false);
    await readResources(other.headers, false);
    await readResources(enrolled.headers, true);
    assert.equal((await request(chat)).status, 401);
    assert.equal((await request(scoped + "lessons", { ...enrolled.headers, "X-Auth-Token": "expired" })).status, 401);
    assert.equal((await request(chat, other.headers)).status, 403);
    assert.equal((await request(chat, enrolled.headers, { messageText: "Fixture message" })).status, 201);
    assert.equal((await request(chat, enrolled.headers)).data.messages.length, 1);
    assert.equal((await request(submit + "submit", other.headers, { homeworkLink })).status, 404);
  });

  await t.test("paused, finished and cancelled enrollments preserve state", async () => {
    for (const status of ["Paused", "Finished", "Cancelled"]) {
      await setEnrollment(status);
      await readResources(enrolled.headers, false);
      const before = await query(
        `SELECT ce.progress_percent, ha.status,
           (SELECT COUNT(*) FROM point_transactions WHERE student_id = ce.student_id) AS points,
           (SELECT COUNT(*) FROM live_stream_messages WHERE stream_id = $2) AS messages
         FROM homework_assignments ha JOIN course_enrollments ce ON ce.id = ha.enrollment_id WHERE ha.id = $1`,
        [assignmentId, streamId],
      );

      const denied = await request(chat, enrolled.headers);
      assert.equal(denied.status, 403);
      if (status === "Paused") assert.match(denied.data.message, /приостановлен/);
      assert.equal((await request(chat, enrolled.headers, { messageText: "Fixture message" })).status, 403);
      for (const path of ["submit", "correction/submit", "review-homework/submit"]) {
        const mutation = await request(submit + path, enrolled.headers, { homeworkLink });
        assert.equal(mutation.status, 403, mutation.data.message);
      }
      const after = await query(
        `SELECT ce.progress_percent, ha.status,
           (SELECT COUNT(*) FROM point_transactions WHERE student_id = ce.student_id) AS points,
           (SELECT COUNT(*) FROM live_stream_messages WHERE stream_id = $2) AS messages
         FROM homework_assignments ha JOIN course_enrollments ce ON ce.id = ha.enrollment_id WHERE ha.id = $1`,
        [assignmentId, streamId],
      );
      assert.deepEqual(after.rows, before.rows);
    }
  });

  await t.test("reactivation restores access without duplicate assignments or lost grades", async () => {
    await setEnrollment("Active");
    await readResources(enrolled.headers, true);
    await query("UPDATE homework_assignments SET status = 'Cancelled' WHERE id = $1", [assignmentId]);
    for (const path of ["submit", "correction/submit", "review-homework/submit"]) {
      const mutation = await request(submit + path, enrolled.headers, { homeworkLink });
      assert.equal(mutation.status, 404, mutation.data.message);
    }

    await setEnrollment("Active");
    const submitted = await request(submit + "submit", enrolled.headers, { homeworkLink });
    assert.equal(submitted.status, 200, submitted.data.message);
    const reviewPath = `staff/homeworks/${assignmentId}/review`;
    assert.equal((await request(reviewPath, staffRoles[2].headers, { score: 3 })).status, 404);
    const review = await request(reviewPath, staffRoles[0].headers, { score: 3 });
    assert.equal(review.status, 200, review.data.message);
    await setEnrollment("Paused");
    assert.equal((await request(submit + "correction/submit", enrolled.headers, { homeworkLink })).status, 403);
    await setEnrollment("Active");

    for (const attempt of [1, 2]) {
      const correction = await request(submit + "correction/submit", enrolled.headers, { homeworkLink });
      assert.equal(correction.status, 200, correction.data.message);
      assert.equal(correction.data.correctionAttempt, attempt);
      const reviewCorrection = await request(`staff/corrections/${correction.data.correctionId}/review`, staffRoles[0].headers, { score: 3 });
      assert.equal(reviewCorrection.status, 200, reviewCorrection.data.message);
    }
    await setEnrollment("Paused");
    assert.equal((await request(submit + "review-homework/submit", enrolled.headers, { homeworkLink })).status, 403);
    await setEnrollment("Active");
    const revision = await request(submit + "review-homework/submit", enrolled.headers, { homeworkLink });
    assert.equal(revision.status, 200, revision.data.message);
    const reviewRevision = await request(`staff/review-homeworks/${revision.data.reviewHomeworkId}/review`, staffRoles[0].headers, { score: 9 });
    assert.equal(reviewRevision.status, 200, reviewRevision.data.message);
    await setEnrollment("Cancelled");
    await setEnrollment("Active");

    const result = await query(
      `SELECT ha.status, hs.score, hra.score AS revised_score, COUNT(*) OVER ()::integer AS total
       FROM homework_assignments ha
       JOIN course_enrollments ce ON ce.id = ha.enrollment_id
       LEFT JOIN homework_submissions hs ON hs.assignment_id = ha.id
       LEFT JOIN homework_review_assignments hra ON hra.homework_assignment_id = ha.id
       WHERE ce.course_id = $1 AND ce.student_id = $2`,
      [courseId, enrolled.studentId],
    );
    assert.equal(result.rowCount, 1);
    const [saved] = result.rows;
    assert.equal(saved.status, "Checked");
    assert.equal(saved.total, 1);
    assert.equal(Number(saved.score), 3);
    assert.equal(Number(saved.revised_score), 9);
  });

  await t.test("team scope and archived courses", async () => {
    const admin = await request("staff/workspace", adminHeaders);
    assert.equal(admin.status, 200, admin.data.message);
    assert.ok(admin.data.courses.some((item) => item.courseId === courseId));
    for (const { headers, canRead } of staffRoles) {
      const response = await request("staff/workspace", headers);
      assert.equal(response.status, 200, response.data.message);
      assert.equal(response.data.streams.some((item) => item.streamId === streamId), canRead);
    }

    await query("INSERT INTO courses (slug, title) VALUES ('empty-course-fixture', 'Empty course fixture')");
    const emptyCourse = await request("courses/empty-course-fixture/lessons", enrolled.headers);
    assert.equal(emptyCourse.status, 200, emptyCourse.data.message);
    assert.equal(emptyCourse.data.course.lessonsTotal, 0);
    assert.deepEqual(emptyCourse.data.lessons, []);

    await query("UPDATE courses SET status = 'Archived' WHERE id = $1", [courseId]);
    assert.equal((await request(scoped + "lessons", enrolled.headers)).status, 404);
    assert.equal((await request(chat, enrolled.headers)).status, 404);
    assert.equal((await request(submit + "submit", enrolled.headers, { homeworkLink })).status, 404);
    for (const resource of ["notes", "homeworks", "streams"]) {
      const result = await request(scoped + resource, enrolled.headers);
      assert.equal(result.status, 200, result.data.message);
      assert.deepEqual(result.data.items, []);
    }
  });
});
