import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const testDatabase = process.env.STARTUP_TEST_DATABASE_URL;

test("admin workspace preserves directory order, relationships and homework statistics", { skip: !testDatabase }, async (t) => {
  const database = new URL(testDatabase);
  const control = new pg.Client({ connectionString: database.href });
  await control.connect();
  const name = `admin_workspace_${randomBytes(8).toString("hex")}`;
  let databaseCreated = false;
  let client;
  let server;
  let exited;
  t.after(async () => {
    try {
      if (server) {
        server.kill();
        await exited;
      }
      await client?.end();
      if (databaseCreated) await control.query(`DROP DATABASE ${name} WITH (FORCE)`);
    } finally {
      await control.end();
    }
  });
  await control.query(`CREATE DATABASE ${name}`);
  databaseCreated = true;

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));

  database.pathname = `/${name}`;
  client = new pg.Client({ connectionString: database.href });
  await client.connect();

  server = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DATABASE_URL: database.href,
      AUTO_MIGRATE: "true", STRICT_DB_STARTUP: "true", NODE_ENV: "test" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  exited = once(server, "exit");

  async function request(path, options) {
    return fetch(`http://127.0.0.1:${port}/api/${path}`, options);
  }

  for (let attempt = 0; ; attempt++) {
    const response = await request("health").catch(() => null);
    if (response?.ok) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Fixture app did not become ready");
    await delay(50);
  }

  const password = randomBytes(16).toString("hex");
  await client.query(
    "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Test', 'Admin', 'fixture-admin', $1)",
    [createHash("sha256").update(password).digest("hex")],
  );
  const login = await request("staff/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "Admin", login: "fixture-admin", password }),
  });
  assert.equal(login.status, 200);
  const { staff } = await login.json();
  const headers = { "X-Staff-Id": staff.staffId, "X-Staff-Role": staff.role, "X-Staff-Auth-Token": staff.authToken };

  async function workspace() {
    const response = await request("staff/workspace", { headers });
    assert.equal(response.status, 200);
    return response.json();
  }

  const empty = await workspace();
  for (const key of ["applications", "supportRequests", "students", "parents", "courses", "teachers", "curators"]) {
    assert.deepEqual(empty[key], [], key);
  }

  await client.query(`
    INSERT INTO teachers (first_name, last_name) SELECT 'Teacher', i FROM generate_series(1, 25) i;
    INSERT INTO curators (first_name, last_name) SELECT 'Curator', i FROM generate_series(1, 10) i;
    INSERT INTO students (first_name, last_name)
      SELECT 'Student', LPAD(i::text, 4, '0') FROM generate_series(1, 500) i ORDER BY i;
    INSERT INTO parents (first_name, last_name) SELECT 'Parent', i FROM generate_series(1, 500) i ORDER BY i;
    INSERT INTO student_parents (student_id, parent_id) SELECT id, id FROM students;
    INSERT INTO courses (slug, title, teacher_id, curator_id)
      SELECT 'course-' || i, 'Course ' || i, 1 + (i - 1) % 25, 1 + (i - 1) % 10 FROM generate_series(1, 25) i;
    INSERT INTO course_enrollments (course_id, student_id, status)
      SELECT c.id, s.id, CASE WHEN c.id = 25 THEN 'Cancelled' ELSE 'Active' END
      FROM students s CROSS JOIN courses c
      WHERE s.id % 5 = c.id % 5 AND s.id <> 500;
    INSERT INTO homework_templates (course_id, title)
      SELECT c.id, 'Exercise ' || i FROM courses c CROSS JOIN generate_series(1, 5) i;
    INSERT INTO homework_assignments (template_id, student_id, enrollment_id, status)
      SELECT ht.id, ce.student_id, ce.id,
        CASE WHEN ce.status = 'Cancelled' OR ht.title = 'Exercise 5' THEN 'Cancelled'
          WHEN ht.title = 'Exercise 1' THEN 'Submitted' ELSE 'Checked' END
      FROM homework_templates ht JOIN course_enrollments ce ON ce.course_id = ht.course_id;
    INSERT INTO homework_submissions (assignment_id, status, score)
      SELECT ha.id, 'Checked', CASE WHEN ht.title = 'Exercise 2' THEN 4 ELSE 8 END
      FROM homework_assignments ha JOIN homework_templates ht ON ht.id = ha.template_id
      WHERE ha.status IN ('Checked', 'Cancelled');
    INSERT INTO course_applications (student_name, phone, preferred_subject)
      SELECT 'Applicant ' || id, '000', 'Math' FROM students;
    INSERT INTO support_requests (student_id, topic, message_text)
      SELECT id, 'Support ' || id, repeat('Fixture ', 12) FROM students;
    ANALYZE;
  `);

  const full = await workspace();
  assert.equal(full.applications.length, 500);
  assert.equal(full.supportRequests.length, 500);
  assert.equal(full.teachers.length, 25);
  assert.equal(full.curators.length, 10);
  assert.deepEqual(full.teachers.map(({ teacherId }) => teacherId), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(full.teachers[0].homeworkSubmitted, 400);
  assert.equal(full.teachers[0].homeworkChecked, 300);
  assert.equal(full.teachers[0].averageHomeworkScore, 7);
  assert.equal(full.teachers[24].homeworkSubmitted, 0);
  assert.equal(full.teachers[24].homeworkChecked, 0);
  assert.equal(full.teachers[24].averageHomeworkScore, 7.2);
  assert.deepEqual(full.students.map(({ studentId }) => studentId), Array.from({ length: 500 }, (_, i) => i + 1));
  assert.equal(full.parents.length, 500);
  assert.deepEqual(full.students[0].courses.map(({ courseId }) => courseId), [1, 6, 11, 16, 21]);
  assert.equal(full.students[0].homeworkTotal, 20);
  assert.equal(full.students[0].homeworkSubmitted, 20);
  assert.equal(full.students[0].homeworkChecked, 15);
  assert.equal(full.students[0].averageScore, 20 / 3);
  assert.deepEqual(full.students[4].courses.map(({ courseId }) => courseId), [5, 10, 15, 20]);
  assert.equal(full.students[4].homeworkTotal, 16);
  assert.equal(full.students.at(-1).homeworkTotal, 0);
  assert.equal(full.students.at(-1).averageScore, 0);
  assert.deepEqual(full.students[0].parents.map(({ parentId }) => parentId), [1]);
  assert.deepEqual(full.parents.find(({ parentId }) => parentId === 2).children.map(({ studentId }) => studentId), [2]);

  const samples = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    const response = await request("staff/workspace", { headers });
    assert.equal(response.status, 200);
    const bytes = (await response.arrayBuffer()).byteLength;
    if (i >= 10) samples.push({ ms: performance.now() - start, bytes });
  }
  const times = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  assert.equal(new Set(samples.map(({ bytes }) => bytes)).size, 1, "Response size must be stable");
  t.diagnostic(JSON.stringify({ samples: times.length, medianMs: (times[14] + times[15]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1], bytes: samples[0].bytes }));
});
