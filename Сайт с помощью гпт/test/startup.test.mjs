import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pg from "pg";

const maintenanceUrl = process.env.STARTUP_TEST_DATABASE_URL;
assert.ok(maintenanceUrl, "Set STARTUP_TEST_DATABASE_URL to an isolated PostgreSQL server with CREATEDB access.");
const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
const run = promisify(execFile);
const maintenance = new pg.Pool({ connectionString: maintenanceUrl, connectionTimeoutMillis: 5000 });
const demoPasswords = {
  DEMO_STUDENT_PASSWORD: randomBytes(18).toString("hex"),
  DEMO_TEACHER_PASSWORD: randomBytes(18).toString("hex"),
  DEMO_CURATOR_PASSWORD: randomBytes(18).toString("hex"),
  DEMO_ADMIN_PASSWORD: randomBytes(18).toString("hex"),
};

function serverEnv(overrides) {
  return {
    ...process.env,
    PORT: "0",
    NODE_ENV: "test",
    DATABASE_URL: "",
    DEMO_DATABASE_URL: "",
    DEMO_STUDENT_PASSWORD: "",
    DEMO_TEACHER_PASSWORD: "",
    DEMO_CURATOR_PASSWORD: "",
    DEMO_ADMIN_PASSWORD: "",
    AUTO_MIGRATE: "true",
    STRICT_DB_STARTUP: "false",
    ...overrides,
  };
}

async function newDatabase(t) {
  const name = `yar_startup_${randomBytes(8).toString("hex")}`;
  await maintenance.query(`CREATE DATABASE "${name}"`);
  const url = new URL(maintenanceUrl);
  url.pathname = `/${name}`;
  const db = new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  t.after(async () => {
    await db.end();
    await maintenance.query(`DROP DATABASE "${name}"`);
  });
  return { db, url: url.href };
}

async function withServer(overrides, verify) {
  const child = spawn(process.execPath, [server], { env: serverEnv(overrides), stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    let output = "";
    const origin = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for the server")), 15000);
      child.once("error", (error) => { clearTimeout(timeout); reject(error); });
      child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited before listening (${code})`)); });
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const port = output.match(/running on port (\d+)/)?.[1];
        if (!port) return;
        clearTimeout(timeout);
        resolve(`http://127.0.0.1:${port}`);
      });
    });
    const check = () => fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(10000) });
    await verify(check, origin);
  } finally {
    child.kill();
    await exited;
  }
}

async function checkHealth(check, status) {
  const response = await check();
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), status === 200
    ? { ok: true, source: "node", database: "postgres" }
    : { ok: false });
}

function seed(overrides) {
  return run(process.execPath, [server, "--seed-demo"], { env: serverEnv(overrides), timeout: 20000 });
}

async function snapshot(db) {
  const tables = [
    "teachers", "curators", "students", "student_accounts", "staff_accounts", "admin_accounts",
    "courses", "lessons", "notes", "homework_templates", "live_streams", "course_enrollments",
    "homework_assignments", "homework_submissions", "lesson_progress", "point_transactions",
    "shop_items", "student_shop_items",
  ];
  const digests = {};
  for (const table of tables) {
    const { rows } = await db.query(`SELECT to_jsonb(entry) AS row FROM ${table} AS entry ORDER BY 1`);
    assert.ok(rows.length, `Expected fixture data in ${table}`);
    digests[table] = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  }
  return digests;
}

test("startup migrations and readiness", async (t) => {
  t.after(() => maintenance.end());

  await t.test("reports only a generic failure for missing DB and failed bootstrap", async (t) => {
    await withServer({}, (check) => checkHealth(check, 503));
    const { db, url } = await newDatabase(t);
    const unavailable = new URL(url);
    unavailable.pathname += "_missing";
    await withServer({ DATABASE_URL: unavailable.href }, (check) => checkHealth(check, 503));
    await withServer({ DATABASE_URL: url, AUTO_MIGRATE: "false" }, (check) => checkHealth(check, 503));
    await db.query("CREATE TABLE teachers (broken INTEGER)");
    await withServer({ DATABASE_URL: url }, (check) => checkHealth(check, 503));
    assert.equal((await db.query("SELECT to_regclass('curators') AS table_name")).rows[0].table_name, null);
  });

  await t.test("fresh startup migrates without fixtures and detects a later query failure", async (t) => {
    const { db, url } = await newDatabase(t);
    await assert.rejects(seed({ NODE_ENV: "production", DEMO_DATABASE_URL: url }), /outside production/);
    await assert.rejects(seed({ DATABASE_URL: url, DEMO_DATABASE_URL: url }), /separate DEMO_DATABASE_URL/);
    await withServer({ DATABASE_URL: url, DEMO_DATABASE_URL: url }, async (check) => {
      await checkHealth(check, 200);
      for (const table of ["courses", "admin_accounts", "staff_accounts", "student_accounts"]) {
        assert.equal((await db.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0, table);
      }
      await db.query("ALTER TABLE courses RENAME TO unavailable_courses");
      await checkHealth(check, 503);
    });
  });

  await t.test("two repeated migration runs preserve edited fixtures and history", async (t) => {
    const { db, url } = await newDatabase(t);
    await seed({ DEMO_DATABASE_URL: url, ...demoPasswords });

    await db.query(`
      UPDATE courses SET title = 'Edited course', status = 'Archived', teacher_id = 2 WHERE id = 1;
      UPDATE course_enrollments SET progress_percent = 50, status = 'Paused' WHERE course_id = 1 AND student_id = 1;
      UPDATE lessons SET title = 'Edited lesson', notes_url = 'https://example.test/lesson', is_open = FALSE WHERE id = 101;
      UPDATE notes SET file_url = 'https://example.test/notes' WHERE lesson_id = 101;
      UPDATE homework_templates SET file_url = 'https://example.test/homework' WHERE lesson_id = 101;
      UPDATE live_streams SET starts_at = '2030-01-01T10:00:00Z', stream_link = 'https://example.test/stream' WHERE id = 1;
      UPDATE student_accounts SET password_hash = repeat('a', 64);
      UPDATE staff_accounts SET password_hash = repeat('b', 64);
      UPDATE admin_accounts SET password_hash = repeat('c', 64);
      UPDATE homework_submissions SET status = 'Checked', score = 8;
      INSERT INTO lesson_progress (course_enrollment_id, lesson_id, watch_percent)
        SELECT id, 101, 42 FROM course_enrollments WHERE course_id = 1 AND student_id = 1
        ON CONFLICT (course_enrollment_id, lesson_id) DO UPDATE SET watch_percent = EXCLUDED.watch_percent;
      INSERT INTO student_shop_items (student_id, item_id)
        SELECT 1, min(id) FROM shop_items
        ON CONFLICT (student_id, item_id) DO NOTHING;
    `);
    const before = await snapshot(db);
    await assert.rejects(seed({ DEMO_DATABASE_URL: url, ...demoPasswords }), /require an empty database/);
    for (let restart = 0; restart < 2; restart++) {
      await withServer({ DATABASE_URL: url }, (check) => checkHealth(check, 200));
      assert.deepEqual(await snapshot(db), before);
    }
    await withServer({ DATABASE_URL: url, AUTO_MIGRATE: "false" }, (check) => checkHealth(check, 200));
  });

  await t.test("demo credentials require explicit input for every role", async (t) => {
    const { db, url } = await newDatabase(t);
    for (const name of Object.keys(demoPasswords)) {
      await assert.rejects(seed({ DEMO_DATABASE_URL: url, ...demoPasswords, [name]: "" }), new RegExp(name));
    }
    assert.equal((await db.query("SELECT to_regclass('student_accounts') AS table_name")).rows[0].table_name, null);
    await seed({ DEMO_DATABASE_URL: url, ...demoPasswords });

    const { rows } = await db.query(`
      SELECT 'DEMO_STUDENT_PASSWORD' AS name, password_hash FROM student_accounts
      UNION ALL SELECT 'DEMO_ADMIN_PASSWORD', password_hash FROM admin_accounts
      UNION ALL SELECT CASE role WHEN 'Teacher' THEN 'DEMO_TEACHER_PASSWORD' ELSE 'DEMO_CURATOR_PASSWORD' END,
        password_hash FROM staff_accounts
    `);
    assert.equal(rows.length, 12);
    assert.equal(new Set(rows.map(({ name }) => name)).size, 4);
    for (const { name, password_hash } of rows) {
      assert.equal(password_hash, createHash("sha256").update(demoPasswords[name]).digest("hex"));
    }
  });

  await t.test("staff account creation requires a password and edits preserve it when omitted", async (t) => {
    const { db, url } = await newDatabase(t);
    await seed({ DEMO_DATABASE_URL: url, ...demoPasswords });
    await withServer({ DATABASE_URL: url }, async (_check, origin) => {
      const post = (route, body, headers = {}) => fetch(origin + route, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const signedIn = await post("/api/staff/login", {
        role: "Admin",
        login: "admin",
        password: demoPasswords.DEMO_ADMIN_PASSWORD,
      });
      assert.equal(signedIn.status, 200);
      const { staff } = await signedIn.json();
      const headers = { "X-Staff-Id": String(staff.staffId), "X-Staff-Role": "Admin", "X-Staff-Auth-Token": staff.authToken };

      for (const [endpoint, idField, login] of [
        ["/api/admin/teachers", "teacherId", "new_teacher"],
        ["/api/admin/curators", "curatorId", "new_curator"],
      ]) {
        const account = { firstName: "Test", lastName: "Staff", login };
        assert.equal((await post(endpoint, account, headers)).status, 400);
        const password = randomBytes(18).toString("hex");
        const created = await post(endpoint, { ...account, password }, headers);
        assert.equal(created.status, 201);
        const body = await created.json();
        assert.equal((await post(endpoint, { ...account, [idField]: body[idField] }, headers)).status, 200);
        const { rows: [saved] } = await db.query("SELECT password_hash FROM staff_accounts WHERE login = $1", [login]);
        assert.equal(saved.password_hash, createHash("sha256").update(password).digest("hex"));
      }
    });
  });
});
