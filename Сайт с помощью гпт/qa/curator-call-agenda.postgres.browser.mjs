import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import pg from "pg";
import { chromium } from "playwright-core";

const serverFile = fileURLToPath(new URL("../server.mjs", import.meta.url));
const longTitle = "ДлинноеНазвание".repeat(12);
const meetings = [
  [longTitle, "2026-03-08T20:20:00Z", "Planned"],
  ["Встреча сегодня", "2026-03-08T20:45:00Z", "Planned"],
  ["Завтрашняя после полуночи", "2026-03-08T21:15:00Z", "Planned"],
  ["Завтрашняя днём", "2026-03-09T12:00:00Z", "Planned"],
  ["Встреча послезавтра", "2026-03-10T09:00:00Z", "Planned"],
  ["Просроченная", "2026-03-08T18:00:00Z", "Planned"],
  ["Завершённая", "2026-03-08T19:00:00Z", "Done"],
  ["Отменённая", "2026-03-08T19:15:00Z", "Cancelled"],
];

function localPostgresUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  assert.ok(url && ["postgres:", "postgresql:"].includes(url.protocol)
    && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    && !url.search && !url.hash,
  "Set STARTUP_TEST_DATABASE_URL to an isolated loopback PostgreSQL instance without URL options.");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

async function withTemporaryDatabase(verify) {
  const url = localPostgresUrl(process.env.STARTUP_TEST_DATABASE_URL);
  const control = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = `yar_curator_${randomBytes(8).toString("hex")}`;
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

async function withApp(databaseUrl, verify) {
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
        const port = output.match(/running on port (\d+)/)?.[1];
        if (port) {
          clearTimeout(timer);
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

async function seedCalendar(db, login, password) {
  const { rows: [{ id: curatorId }] } = await db.query(
    "INSERT INTO curators (first_name, last_name) VALUES ('Тестовый', 'Куратор') RETURNING id",
  );
  await db.query(
    "INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, $2, $3)",
    [curatorId, login, createHash("sha256").update(password).digest("hex")],
  );
  const { rows: students } = await db.query(
    "INSERT INTO students (first_name, last_name) VALUES ('Алина', 'Первая'), ('Борис', 'Второй') RETURNING id",
  );
  const callIds = [];
  for (const meeting of meetings) {
    const { rows: [{ id }] } = await db.query(
      "INSERT INTO student_calls (curator_id, title, starts_at, status) VALUES ($1, $2, $3, $4) RETURNING id",
      [curatorId, ...meeting],
    );
    callIds.push(id);
  }
  await db.query(
    "INSERT INTO student_call_participants (call_id, student_id) SELECT $1, unnest($2::int[])",
    [callIds[0], students.map(({ id }) => id)],
  );
}

async function verifyCalendar(page, origin, login, password) {
  page.setDefaultTimeout(7500);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.clock.setFixedTime(new Date("2026-03-08T20:00:00Z"));
  await page.goto(`${origin}/#account`);
  await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator("#staff-login-form");
  await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Curator");
  await form.getByLabel("Логин").fill(login);
  await form.getByLabel("Пароль").fill(password);
  const [signedIn] = await Promise.all([
    page.waitForResponse((response) =>
      response.url() === `${origin}/api/staff/login` && response.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(signedIn.status(), 200);
  assert.equal((await signedIn.json()).staff?.role, "Curator");
  await page.locator('[data-staff-page="calls"]').click();

  const agenda = page.locator(".curator-call-agenda");
  const next = agenda.getByRole("region", { name: "Ближайший созвон" });
  await next.getByText(longTitle, { exact: true }).waitFor();
  assert.equal(await agenda.getByText(longTitle, { exact: true }).count(), 1);
  assert.match(await next.innerText(), /Алина Первая/);
  assert.match(await next.innerText(), /Борис Второй/);
  assert.match(await agenda.innerText(), /Часовой пояс: Europe\/Moscow/);
  assert.match(await agenda.getByRole("region", { name: "Сегодня" }).innerText(), /Встреча сегодня/);
  const future = agenda.getByRole("region", { name: "Дальше" });
  assert.match(await future.innerText(), /9 марта[\s\S]*Завтрашняя после полуночи[\s\S]*Завтрашняя днём[\s\S]*10 марта[\s\S]*Встреча послезавтра/);
  assert.ok(await agenda.getByRole("region", { name: "Просроченные" }).getByText("Просроченная", { exact: true }).isVisible());

  const history = agenda.locator(".curator-call-history");
  await history.getByText("История созвонов", { exact: true }).click();
  assert.ok(await history.getByText("Завершённая", { exact: true }).isVisible());
  assert.ok(await history.getByText("Отменённая", { exact: true }).isVisible());
  assert.ok(await next.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await next.getByText("Редактировать созвон", { exact: true }).click();
  assert.equal(await next.getByRole("textbox", { name: "Название" }).inputValue(), longTitle);
  assert.equal(await next.locator('[name="startsAt"]').inputValue(), "2026-03-08T23:20");
  assert.ok(await next.getByRole("button", { name: "Сохранить созвон" }).isVisible());
}

test("curator signs in and reads the calendar from local PostgreSQL", { timeout: 90_000 }, async (t) => {
  await withTemporaryDatabase(async (db, url) => {
    await withApp(url, async (origin) => {
      const login = `fixture-curator-${randomBytes(8).toString("hex")}`;
      const password = randomBytes(24).toString("hex");
      await seedCalendar(db, login, password);
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH,
        args: ["--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        t.diagnostic(`Chromium ${browser.version()}`);
        const snapshot = () => db.query("SELECT id, title, starts_at, status, updated_at FROM student_calls ORDER BY id");
        const before = (await snapshot()).rows;
        for (const width of [320, 1440]) {
          await t.test(`${width} CSS px`, async (scenario) => {
            const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: "Europe/Moscow" });
            scenario.after(() => page.close());
            await verifyCalendar(page, origin, login, password);
            assert.deepEqual((await snapshot()).rows, before, "Opening edit must leave meetings unchanged");
          });
        }
      } finally {
        await browser.close();
      }
    });
  });
});
