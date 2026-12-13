import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import { chromium } from "playwright-core";

import { withApp, withTemporaryDatabase } from "./local-postgres.mjs";

const logoutPaths = [
  ["шапка", ".topbar [data-open-account]"],
  ["Аккаунт", '#staff-side-nav [data-staff-page="account"]'],
];

async function seedCurator(db, suffix) {
  const firstName = "Тестовый";
  const lastName = `Куратор ${suffix}`;
  const callTitle = `Тестовый созвон ${suffix}`;
  const login = `fixture-curator-${randomBytes(8).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  const { rows: [{ id }] } = await db.query(
    "INSERT INTO curators (first_name, last_name) VALUES ($1, $2) RETURNING id",
    [firstName, lastName],
  );
  await db.query(
    "INSERT INTO staff_accounts (role, curator_id, login, password_hash) VALUES ('Curator', $1, $2, $3)",
    [id, login, createHash("sha256").update(password).digest("hex")],
  );
  await db.query(
    "INSERT INTO student_calls (curator_id, title, starts_at, status) VALUES ($1, $2, NOW() + INTERVAL '1 hour', 'Planned')",
    [id, callTitle],
  );
  return { name: `${firstName} ${lastName}`, callTitle, login, password };
}

async function signIn(page, origin, curator) {
  await page.getByRole("tab", { name: "Команда", exact: true }).click();
  const form = page.locator("#staff-login-form");
  await form.getByRole("combobox", { name: /^Роль/ }).selectOption("Curator");
  await form.getByLabel("Логин").fill(curator.login);
  await form.getByLabel("Пароль").fill(curator.password);
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.url() === `${origin}/api/staff/login` && response.request().method() === "POST"),
    form.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  const profile = await response.json();
  assert.equal(profile.source, "database");
  assert.equal(profile.staff?.role, "Curator");
  assert.equal(profile.staff?.name, curator.name);
}

async function verifyCalendar(page, curator) {
  await page.locator('#staff-side-nav [data-staff-page="calls"]').click();
  await page.getByText(curator.callTitle, { exact: true }).waitFor();
  assert.equal(await page.locator("#profile-name").innerText(), curator.name);
}

async function assertSignedOut(page, curator) {
  await page.waitForURL("**/#account");
  await page.locator(".app.is-staff-mode").waitFor({ state: "detached" });
  assert.equal(await page.locator('[data-page="staff-workspace"]').isVisible(), false);
  assert.equal(await page.getByText(curator.callTitle, { exact: true }).count(), 0);
  assert.equal(await page.locator("#staff-workspace-content form").count(), 0);
  assert.equal(await page.locator("#profile-name").innerText(), "Гость");
}

async function verifyLogout(browser, origin, width, logoutEntry, first, second) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
  try {
    context.setDefaultTimeout(8000);
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(() => { window.__testDocumentId = crypto.randomUUID(); });

    const primary = await context.newPage();
    await primary.goto(`${origin}/#account`);
    await signIn(primary, origin, first);
    await verifyCalendar(primary, first);

    const secondary = await context.newPage();
    await secondary.goto(`${origin}/#staff-messages`);
    await verifyCalendar(secondary, first);
    await secondary.getByText("Редактировать созвон", { exact: true }).click();
    assert.equal(await secondary.getByRole("textbox", { name: "Название" }).inputValue(), first.callTitle);
    const documentId = await secondary.evaluate(() => window.__testDocumentId);

    await primary.bringToFront();
    await primary.locator(logoutEntry).click();
    await primary.locator("[data-staff-logout]").click();
    await assertSignedOut(primary, first);
    await assertSignedOut(secondary, first);
    assert.equal(await secondary.evaluate(() => window.__testDocumentId), documentId, "Logout must not reload the other tab");

    await secondary.bringToFront();
    await secondary.goBack();
    await assertSignedOut(secondary, first);

    const staleCalendarLink = secondary.locator('#staff-side-nav [data-staff-page="calls"]');
    if (await staleCalendarLink.isVisible()) {
      await staleCalendarLink.click();
      await assertSignedOut(secondary, first);
    }
    await primary.bringToFront();
    await signIn(primary, origin, second);
    await verifyCalendar(primary, second);

    await secondary.bringToFront();
    await verifyCalendar(secondary, second);
    for (const page of [primary, secondary]) {
      assert.equal(await page.getByText(first.callTitle, { exact: true }).count(), 0);
    }
  } finally {
    await context.close();
  }
}

test("curator logout clears both tabs with a real PostgreSQL session", { timeout: 180_000 }, async (t) => {
  await withTemporaryDatabase("curator_tabs", async (db, url) => {
    await withApp(url, async (origin) => {
      const first = await seedCurator(db, "А");
      const second = await seedCurator(db, "Б");
      const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH,
        args: ["--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        t.diagnostic(`Node ${process.version}, Chromium ${browser.version()}`);
        for (const width of [390, 1440]) {
          for (const [label, entry] of logoutPaths) {
            await t.test(`${width} CSS px · ${label}`, () => verifyLogout(browser, origin, width, entry, first, second));
          }
        }
      } finally {
        await browser.close();
      }
    });
  });
  t.diagnostic("Temporary database removed and verified absent from pg_database.");
});
