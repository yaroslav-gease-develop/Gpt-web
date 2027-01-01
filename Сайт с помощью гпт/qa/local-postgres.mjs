import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import pg from "pg";

const serverFile = fileURLToPath(new URL("../server.mjs", import.meta.url));

function localPostgresUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  assert.ok(url && ["postgres:", "postgresql:"].includes(url.protocol)
    && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    && !url.search && !url.hash,
  "Set STARTUP_TEST_DATABASE_URL to an isolated loopback PostgreSQL instance without URL options.");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

export async function withTemporaryDatabase(purpose, verify) {
  const url = localPostgresUrl(process.env.STARTUP_TEST_DATABASE_URL);
  const control = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = `yar_${purpose}_${randomBytes(8).toString("hex")}`;
  let created = false;
  try {
    await control.connect();
    await control.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = `/${name}`;
    const db = new pg.Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    try {
      await verify(db, url.href);
    } finally {
      await db.end();
    }
  } finally {
    try {
      if (created) {
        await control.query(`DROP DATABASE "${name}"`);
        const remaining = await control.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
        assert.equal(remaining.rowCount, 0, "Temporary database must be removed");
      }
    } finally {
      await control.end();
    }
  }
}

export async function withApp(databaseUrl, verify) {
  const app = spawn(process.execPath, [serverFile], {
    env: { NODE_ENV: "test", PORT: "0", DATABASE_URL: databaseUrl, AUTO_MIGRATE: "true", STRICT_DB_STARTUP: "true" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(app, "close").catch(() => undefined);
  try {
    const origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Local app did not become ready in 15 seconds")), 15_000);
      app.once("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not start the local app"));
      });
      app.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`Local app exited before listening (code ${code})`));
      });
      let output = "";
      app.stdout.on("data", (chunk) => {
        output = (output + chunk).slice(-4096);
        const listener = output.match(/running on port (\d+) \(test listener ([^)]+)\)\r?\n/);
        if (listener) {
          clearTimeout(timer);
          const [, port, address] = listener;
          if (address !== "127.0.0.1") {
            reject(new Error("Local test app must listen on 127.0.0.1"));
            return;
          }
          resolve(`http://127.0.0.1:${port}`);
        }
      });
    });
    const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).database, "postgres");
    await verify(origin);
  } finally {
    app.kill();
    await closed;
  }
}
