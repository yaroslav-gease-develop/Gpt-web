import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const resources = [
  { file: "script.js", type: "text/javascript", before: "window.build = 'A';", after: "window.build = 'B';" },
  { file: "styles.css", type: "text/css", before: "body { color: red; }", after: "body { color: tan; }" },
];

async function withBuild(directory, versions, verify) {
  await Promise.all(resources.map(({ file }, index) => writeFile(path.join(directory, file), versions[index])));
  const server = spawn(process.execPath, [path.join(directory, "server.mjs")], {
    env: { ...process.env, PORT: "0", NODE_ENV: "production", DATABASE_URL: "", STRICT_DB_STARTUP: "false" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(server, "close");
  try {
    const lines = createInterface({ input: server.stdout });
    for await (const line of lines) {
      const port = line.match(/running on port (\d+)/)?.[1];
      if (port) {
        await verify(`http://127.0.0.1:${port}`);
        return;
      }
    }
    assert.fail("Server exited before listening");
  } finally {
    server.kill();
    await closed;
  }
}

async function requestResource(origin, file, etag) {
  return fetch(`${origin}/${file}?v=unchanged`, {
    cache: "force-cache",
    headers: etag ? { "If-None-Match": etag } : {},
    signal: AbortSignal.timeout(5000),
  });
}

async function checkContent(response, value, type) {
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-type").startsWith(type));
  assert.equal(response.headers.get("cache-control"), "public, no-cache");
  assert.equal(await response.text(), value);
  const etag = response.headers.get("etag");
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  return etag;
}

test("public JS and CSS revalidate across repeats, deployments and rollbacks", { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(appDir, ".static-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFile(
    path.join(appDir, "homework-review-metrics.mjs"),
    path.join(directory, "homework-review-metrics.mjs"),
  );
  await copyFile(path.join(appDir, "server.mjs"), path.join(directory, "server.mjs"));
  await writeFile(path.join(directory, "index.html"), "<!doctype html><title>Fixture</title>");
  const firstEtags = [];
  const deployedEtags = [];

  await withBuild(directory, resources.map(({ before }) => before), async (origin) => {
    for (const { file, type, before } of resources) {
      const etag = await checkContent(await requestResource(origin, file), before, type);
      firstEtags.push(etag);
      const repeated = await requestResource(origin, file, etag);
      assert.equal(repeated.status, 304);
      assert.equal(repeated.headers.get("etag"), etag);
      assert.equal(await repeated.text(), "");
    }
    const index = await fetch(origin);
    assert.equal(index.headers.get("cache-control"), "no-store, max-age=0");
    const api = await fetch(`${origin}/api/health`);
    assert.equal(api.status, 503);
    assert.ok(!api.headers.get("cache-control")?.includes("public"));
  });

  await withBuild(directory, resources.map(({ after }) => after), async (origin) => {
    for (const [index, { file, type, after }] of resources.entries()) {
      const etag = await checkContent(await requestResource(origin, file, firstEtags[index]), after, type);
      assert.notEqual(etag, firstEtags[index]);
      deployedEtags.push(etag);
    }
  });

  await withBuild(directory, resources.map(({ before }) => before), async (origin) => {
    for (const [index, { file, type, before }] of resources.entries()) {
      const etag = await checkContent(await requestResource(origin, file, deployedEtags[index]), before, type);
      assert.equal(etag, firstEtags[index]);
    }
  });
});
