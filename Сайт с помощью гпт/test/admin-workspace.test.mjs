import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { assertEmptyAdminWorkspace, assertFullAdminWorkspace, seedAdminWorkspace } from "./admin-workspace.fixture.mjs";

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
  assertEmptyAdminWorkspace(empty);
  await seedAdminWorkspace(client);
  assertFullAdminWorkspace(await workspace());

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
