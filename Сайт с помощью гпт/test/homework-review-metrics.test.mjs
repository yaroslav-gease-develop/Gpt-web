import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { reviewMetricsSql } from "../homework-review-metrics.mjs";

const testDatabase = process.env.STARTUP_TEST_DATABASE_URL;

test("review metrics use four attempts, UTC boundaries and staff scope", { skip: !testDatabase }, async (t) => {
  const database = new URL(testDatabase);
  const control = new pg.Client({ connectionString: database.href });
  await control.connect();
  const name = `homework_metrics_${randomBytes(8).toString("hex")}`;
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
  const passwordHash = createHash("sha256").update(password).digest("hex");
  await client.query(
    "INSERT INTO admin_accounts (first_name, last_name, login, password_hash) VALUES ('Test', 'Admin', 'fixture-admin', $1)",
    [passwordHash],
  );
  await client.query(`
    INSERT INTO teachers (id, first_name, last_name) VALUES (1, 'Same', 'Name'), (2, 'Same', 'Name');
    INSERT INTO curators (id, first_name, last_name) VALUES (1, 'Test', 'Curator'), (2, 'Other', 'Curator');
    INSERT INTO curator_teachers (curator_id, teacher_id) VALUES (1, 1), (2, 2);
    INSERT INTO courses (id, slug, title, teacher_id, curator_id) VALUES
      (1, 'visible', 'Visible', 1, 1), (2, 'another-curator', 'Another curator', 1, 2),
      (3, 'unlinked-teacher', 'Unlinked teacher', 2, 1);
    INSERT INTO students (id, first_name, last_name)
      SELECT id, 'Test', 'Student' FROM generate_series(1, 11) id;
    INSERT INTO homework_templates (id, course_id, title) VALUES
      (1, 1, 'Homework'), (2, 2, 'Homework'), (3, 3, 'Homework');
    INSERT INTO homework_assignments (id, template_id, student_id, teacher_id, status)
      SELECT id, CASE id WHEN 9 THEN 2 WHEN 10 THEN 3 ELSE 1 END, id, CASE WHEN id IN (1, 10) THEN 2 ELSE 1 END,
        CASE id WHEN 7 THEN 'Cancelled' WHEN 5 THEN 'Submitted' ELSE 'Checked' END
      FROM generate_series(1, 11) id;
    INSERT INTO homework_submissions (assignment_id, status, submitted_at, checked_at, checked_by_teacher_id, score)
      VALUES
        (1, 'Checked', '2026-12-01 00:00Z', '2026-12-01 00:05Z', 1, 4),
        (2, 'Checked', '2026-12-01 00:00Z', '2026-12-01 00:25Z', 1, 5),
        (3, 'Checked', '2026-12-01 00:15Z', '2026-12-01 01:00Z', 1, 5),
        (4, 'Checked', '2026-12-01 01:00Z', '2026-12-01 01:01Z', 1, 5),
        (5, 'Submitted', '2026-12-01 00:20Z', NULL, NULL, NULL),
        (6, 'Checked', '2026-12-01 00:10Z', NULL, 1, 5),
        (7, 'Checked', '2026-12-01 00:10Z', '2026-12-01 00:11Z', 1, 5),
        (8, 'Checked', '2026-12-01 00:10Z', '2026-12-01 00:09Z', 1, 5),
        (9, 'Checked', '2026-12-01 00:10Z', '2026-12-01 00:12Z', 1, 5),
        (10, 'Checked', '2026-12-01 00:10Z', '2026-12-01 00:12Z', 2, 5),
        (11, 'Checked', '2026-11-30 23:59Z', '2026-12-01 00:12Z', 1, 5);
    INSERT INTO homework_corrections
      (assignment_id, attempt_number, student_id, teacher_id, status, submitted_at, checked_at, checked_by_teacher_id, score)
      VALUES
        (1, 1, 1, 1, 'Checked', '2026-12-01 00:05Z', '2026-12-01 00:15Z', 1, 4),
        (1, 2, 1, 1, 'Checked', '2026-12-01 00:15Z', '2026-12-01 00:30Z', 1, 4),
        (2, 1, 2, 1, 'Cancelled', '2026-12-01 00:00Z', NULL, NULL, NULL),
        (3, 1, 3, 1, 'Checked', NULL, '2026-12-01 00:35Z', 1, 5);
    INSERT INTO homework_review_assignments
      (homework_assignment_id, student_id, teacher_id, status, submitted_at, checked_at, checked_by_teacher_id, score)
      VALUES (1, 1, 1, 'Checked', '2026-12-01 00:30Z', '2026-12-01 00:50Z', 1, 5);
  `);
  await client.query(
    "INSERT INTO staff_accounts (role, curator_id, teacher_id, login, password_hash) VALUES ('Curator', 1, NULL, 'fixture-curator', $1), ('Teacher', NULL, 1, 'fixture-teacher', $1)",
    [passwordHash],
  );

  async function login(role, loginName) {
    const response = await request("staff/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, login: loginName, password }),
    });
    assert.equal(response.status, 200);
    const { staff } = await response.json();
    return { "X-Staff-Id": staff.staffId, "X-Staff-Role": staff.role, "X-Staff-Auth-Token": staff.authToken };
  }

  const admin = await login("Admin", "fixture-admin");
  const curator = await login("Curator", "fixture-curator");
  const teacher = await login("Teacher", "fixture-teacher");
  const start = "2026-12-01T00:00:00Z";
  const end = "2026-12-01T01:00:00Z";
  const route = `staff/homework-review-metrics?start=${start}&end=${end}`;
  async function metrics(headers, suffix = "") {
    const response = await request(route + suffix, { headers });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }

  assert.equal((await request(route)).status, 401);
  assert.equal((await request(route, { headers: teacher })).status, 403);
  assert.equal((await request(route + "&courseId=1oops", { headers: admin })).status, 400);
  assert.equal((await request(route + "&teacherId=1&teacherId=2", { headers: admin })).status, 400);
  assert.equal((await request(route.replace(end, "2027-06-01T01:00:00Z"), { headers: admin })).status, 400);
  assert.equal((await request(route.replace(start, "2026-11-31T00:00:00Z"), { headers: admin })).status, 400);

  const expected = {
    completedCount: 5, pendingCount: 2, incompleteCount: 2, unknownSubmissionCount: 1,
    medianSeconds: 900, p90Seconds: 1500, oldestPendingSeconds: 2700,
  };
  const curatorMetrics = await metrics(curator);
  assert.deepEqual(curatorMetrics.totals, expected);
  assert.deepEqual(curatorMetrics.byTeacher, [{ teacherId: 1, ...expected }]);
  assert.deepEqual(curatorMetrics.byAttempt.map(({ kind, completedCount }) => [kind, completedCount]),
    [["correction1", 1], ["correction2", 1], ["original", 2], ["version2", 1]]);
  assert.equal((await metrics(curator, "&courseId=2")).totals.completedCount, 0);
  assert.equal((await metrics(curator, "&teacherId=2")).totals.completedCount, 0);
  assert.deepEqual((await metrics(curator, "&courseId=123")).totals, {
    completedCount: 0, pendingCount: 0, incompleteCount: 0, unknownSubmissionCount: 0,
    medianSeconds: null, p90Seconds: null, oldestPendingSeconds: null,
  });
  assert.deepEqual((await metrics(admin)).byTeacher.map(({ teacherId, completedCount }) => [teacherId, completedCount]),
    [[1, 6], [2, 1]]);
  assert.deepEqual((await metrics(admin, "&teacherId=1&courseId=1")).totals, expected);

  const attemptReview = await request("staff/homeworks/2/review", {
    method: "POST",
    headers: { ...teacher, "Content-Type": "application/json" },
    body: JSON.stringify({ score: 7 }),
  });
  assert.equal(attemptReview.status, 409);
  assert.deepEqual((await metrics(curator)).totals, expected);

  if (process.env.HOMEWORK_METRICS_EXPLAIN === "1") {
    await client.query(`
      INSERT INTO students (id, first_name, last_name) SELECT i, 'Explain', 'Student' FROM generate_series(100, 5099) i;
      INSERT INTO homework_assignments (id, template_id, student_id, teacher_id, status)
        SELECT i, 1, i, 1, 'Submitted' FROM generate_series(100, 5099) i;
      INSERT INTO homework_submissions (assignment_id, submitted_at)
        SELECT i, '2026-12-01 00:01Z'::timestamptz - (i % 100) * interval '1 day'
        FROM generate_series(100, 5099) i;
      ANALYZE;
    `);
    const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${reviewMetricsSql}`, [start, end, null, null, 1]);
    t.diagnostic(rows.map((row) => row["QUERY PLAN"]).join("\n"));
  }
});
