import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import {
  adminFixtureSizes, assertEmptyAdminWorkspace, assertFullAdminWorkspace, seedAdminWorkspace,
} from "../test/admin-workspace.fixture.mjs";

const appName = "Сайт с помощью гпт";
const appDir = fileURLToPath(new URL("../", import.meta.url));
const warmups = 10;
const sampleCount = 30;
const abort = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) {
  process.once(name, () => abort.abort(new Error(`Interrupted by ${name}`)));
}

async function availablePort() {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ok));
  const { port } = socket.address();
  await new Promise((ok, fail) => socket.close(error => error ? fail(error) : ok()));
  return port;
}

async function prepareApp(directory, sha, archives) {
  await mkdir(directory);
  const extract = ["-xf", "-", "-C", directory, "--no-same-owner", "--no-same-permissions",
    "--exclude=*/.env", "--exclude=*/node_modules"];
  if (!archives) {
    const archive = execFileSync("git", ["archive", "--format=tar", sha, appName],
      { cwd: resolve(appDir, ".."), maxBuffer: 64 * 1024 * 1024 });
    execFileSync("tar", [...extract, "--strip-components=1", appName], { input: archive });
  } else {
    const archive = join(resolve(archives), `${sha}.tar.gz`);
    const contents = gunzipSync(await readFile(archive), { maxOutputLength: 64 * 1024 * 1024 });
    const archiveSHA = execFileSync("git", ["get-tar-commit-id"],
      { input: contents.subarray(0, 1024), encoding: "utf8" }).trim();
    assert.equal(archiveSHA, sha, "Archive commit does not match the requested SHA");
    execFileSync("tar", [...extract, "--strip-components=2", `Gpt-web-${sha}/${appName}`], { input: contents });
  }
  await symlink(join(appDir, "node_modules"), join(directory, "node_modules"), "dir");
  const entryPoint = join(directory, "server.mjs");
  const source = await readFile(entryPoint, "utf8");
  const bind = 'app.listen(port, "0.0.0.0",';
  assert.equal(source.split(bind).length, 2, `Cannot isolate the HTTP listener for ${sha}`);
  await writeFile(entryPoint, source.replace(bind, 'app.listen(port, "127.0.0.1",'));
}

async function withApp(directory, databaseURL, migrate, operation) {
  const port = await availablePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: directory,
    env: { NODE_ENV: "test", TZ: "UTC", PORT: String(port), DATABASE_URL: databaseURL,
      AUTO_MIGRATE: String(migrate), STRICT_DB_STARTUP: "true" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  let startupError;
  const stopped = new Promise(ok => {
    child.once("error", error => { startupError = error; });
    child.once("close", ok);
  });
  const request = (path, options) => fetch(`http://127.0.0.1:${port}/api/${path}`, {
    ...options, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
  });
  try {
    for (let attempt = 0; ; attempt++) {
      abort.signal.throwIfAborted();
      if (startupError) throw startupError;
      assert.ok(attempt < 240 && child.exitCode === null && child.signalCode === null,
        `Temporary application did not become ready: ${diagnostics}`);
      const health = await request("health").catch(() => null);
      if (health?.ok && (await health.json()).database === "postgres") break;
      await delay(50);
    }
    return await operation(request);
  } finally {
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await stopped; } finally { clearTimeout(timer); }
  }
}

async function signIn(request, password) {
  const response = await request("staff/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "Admin", login: "fixture-admin", password }),
  });
  assert.equal(response.status, 200, "Synthetic administrator login");
  const { staff } = await response.json();
  return { "X-Staff-Id": staff.staffId, "X-Staff-Role": staff.role, "X-Staff-Auth-Token": staff.authToken,
    "Accept-Encoding": "identity" };
}

async function readWorkspace(request, headers) {
  const start = performance.now();
  const response = await request("staff/workspace", { headers });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  return { bytes, ms: performance.now() - start };
}

function stablePayload(body) {
  return JSON.parse(body, (key, value) => {
    if (key === "authToken") return undefined;
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/.test(value)) {
      // The fixture uses the database's current transaction time for generated timestamps.
      if (["createdAt", "updatedAt", "submittedAt", "checkedAt", "lastLoginAt", "oldestPendingAt"].includes(key)) {
        return "<fixture timestamp>";
      }
    }
    return value;
  });
}

async function measure(directory, databaseURL, databaseName, log, cluster) {
  const password = randomBytes(16).toString("hex");
  const result = await withApp(directory, databaseURL, true, async request => {
    const client = new pg.Client({ connectionString: databaseURL });
    await client.connect();
    try {
      await client.query(`INSERT INTO admin_accounts (first_name, last_name, login, password_hash)
        VALUES ('Test', 'Admin', 'fixture-admin', $1)`, [createHash("sha256").update(password).digest("hex")]);
      const headers = await signIn(request, password);
      const empty = (await readWorkspace(request, headers)).bytes.toString();
      assertEmptyAdminWorkspace(JSON.parse(empty));
      await seedAdminWorkspace(client);
      const full = (await readWorkspace(request, headers)).bytes.toString();
      assertFullAdminWorkspace(JSON.parse(full));
      const times = [];
      let byteCount;
      for (let index = 0; index < warmups + sampleCount; index++) {
        const { ms, bytes } = await readWorkspace(request, headers);
        byteCount ??= bytes.length;
        assert.equal(bytes.length, byteCount, "Unexpected change in response size");
        if (index >= warmups) times.push(ms);
      }
      times.sort((left, right) => left - right);
      return { empty: stablePayload(empty), full: stablePayload(full), bytes: byteCount,
        medianMs: (times[14] + times[15]) / 2, p95Ms: times[Math.ceil(times.length * 0.95) - 1] };
    } finally { await client.end(); }
  });

  await cluster.query(`ALTER DATABASE ${databaseName} SET log_statement = 'all'`);
  const statements = await withApp(directory, databaseURL, false, async request => {
    const headers = await signIn(request, password);
    const offset = (await readFile(log)).length;
    await readWorkspace(request, headers);
    const lines = (await readFile(log)).subarray(offset).toString().split("\n");
    return lines.filter(line => line.startsWith(`[${databaseName}] `)
      && /\bLOG:\s+(statement:|execute )/.test(line)).length;
  });
  assert.ok(statements > 0, "The instrumented pass did not record SQL statements");
  return { ...result, sqlStatements: statements };
}

async function run(baseSHA, targetSHA, archives) {
  assert.ok([baseSHA, targetSHA].every(sha => /^[0-9a-f]{40}$/.test(sha ?? "")),
    "Usage: node qa/admin-workspace-compare.mjs BASE_SHA TARGET_SHA [GITHUB_ARCHIVE_DIRECTORY]");
  const directory = await mkdtemp(join(tmpdir(), "yta-admin-bench-"));
  const data = join(directory, "pgdata");
  const log = join(directory, "postgres.log");
  const pgCommand = (program, args, extra) => execFileSync(process.env.PG_BIN ? join(process.env.PG_BIN, program) : program,
    args, { timeout: 60000, ...extra });
  let cluster;
  let startAttempted = false;
  try {
    const passwordFile = join(directory, "postgres-password");
    const password = randomBytes(24).toString("hex");
    await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
    pgCommand("initdb", ["-D", data, "-U", "postgres", "--encoding=UTF8", "--locale=C",
      "--auth=scram-sha-256", `--pwfile=${passwordFile}`]);
    const port = await availablePort();
    startAttempted = true;
    pgCommand("pg_ctl", ["start", "-w", "-D", data, "-l", log, "-o",
      `-p ${port} -h 127.0.0.1 -k '' -c log_line_prefix='[%d] '`]);
    const url = new URL(`postgresql://postgres:${password}@127.0.0.1:${port}/postgres`);
    cluster = new pg.Client({ connectionString: url.href });
    await cluster.connect();
    const { rows: [{ server_version: postgres }] } = await cluster.query("SHOW server_version");

    const versions = [];
    for (const [label, sha] of [["base", baseSHA], ["target", targetSHA]]) {
      const databaseName = `admin_bench_${label}`;
      await cluster.query(`CREATE DATABASE ${databaseName}`);
      url.pathname = `/${databaseName}`;
      const app = join(directory, label);
      await prepareApp(app, sha, archives);
      versions.push({ sha, ...await measure(app, url.href, databaseName, log, cluster) });
    }

    const [base, target] = versions;
    assert.deepEqual(target.empty, base.empty, "Empty workspace differs between the two versions");
    assert.deepEqual(target.full, base.full, "Full workspace differs between the two versions");
    for (const version of versions) {
      delete version.empty;
      delete version.full;
    }
    return { node: process.version, postgres, fixture: adminFixtureSizes, warmups, samples: sampleCount,
      boundary: "GET /api/staff/workspace, from request dispatch through the full uncompressed body; no login or JSON parsing",
      payloadsMatch: true, base, target };
  } finally {
    try { await cluster?.end(); } finally {
      if (startAttempted) {
        const pgctl = process.env.PG_BIN ? join(process.env.PG_BIN, "pg_ctl") : "pg_ctl";
        const status = await new Promise((ok, fail) => {
          const process = spawn(pgctl, ["status", "-D", data], { stdio: "ignore" });
          process.once("close", ok).once("error", fail);
        });
        if (status === 0) pgCommand("pg_ctl", ["stop", "-w", "-m", "fast", "-D", data]);
        else assert.equal(status, 3, "Cannot confirm temporary PostgreSQL has stopped");
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
}

try {
  const [baseSHA, targetSHA, archives] = process.argv.slice(2);
  console.log(JSON.stringify(await run(baseSHA, targetSHA, archives), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
