import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
const staff = (id) => ({
  staff: { staffId: id, curatorId: id, role: "Curator", name: `Куратор ${id}`, authToken: `fixture-${id}` },
});
const student = {
  account: { login: "student-fixture", authToken: "fixture-student" },
  student: { studentId: 7, firstName: "Тестовый", lastName: "Ученик" },
};
const callTitle = (id) => `Фикстура созвона ${id}`;
const workspace = (id) => ({
  ...staff(id),
  calls: [{ callId: id, callTitle: callTitle(id), startsAt: "2099-01-01T10:00:00Z", status: "Planned" }],
});

async function login(page, id) {
  await page.getByRole("tab", { name: "Команда" }).click();
  const form = page.locator("#staff-login-form");
  await form.locator("[name=login]").fill(String(id));
  await form.locator("[name=password]").fill("fixture");
  await form.locator("[type=submit]").click();
  await page.waitForURL("**/#staff-messages");
}

test("staff sessions follow normal sign-out and sign-in across two tabs", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  for (const entry of ["header", "account"]) {
    await t.test(entry, { timeout: 25000 }, async (scenario) => {
      const context = await browser.newContext({ reducedMotion: "reduce" });
      scenario.after(() => context.close());
      const primary = await context.newPage();
      const secondary = await context.newPage();
      for (const page of [primary, secondary]) page.setDefaultTimeout(4500);

      let delayWorkspace = false;
      let failWorkspace = false;
      let workspaceRequests = 0;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const fulfilled = Promise.withResolvers();

      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (Object.hasOwn(files, url.pathname)) {
          return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
        }
        const id = Number(request.headers()["x-staff-auth-token"]?.split("-").at(-1));
        if (url.pathname === "/api/staff/login") {
          return route.fulfill({ json: staff(Number(request.postDataJSON().login)) });
        }
        if (url.pathname === "/api/staff/me") return route.fulfill({ json: staff(id) });
        if (url.pathname === "/api/staff/workspace") {
          workspaceRequests += 1;
          if (failWorkspace) return route.fulfill({ status: 503, json: {} });
          if (delayWorkspace && id === 1 && request.frame().page() === secondary) {
            delayWorkspace = false;
            started.resolve();
            await release.promise;
            await route.fulfill({ json: workspace(id) });
            fulfilled.resolve();
            return;
          }
          return route.fulfill({ json: workspace(id) });
        }
        if (id && url.pathname === "/api/messages") {
          return route.fulfill({ json: {
            activeConversationId: 1,
            recipients: [],
            conversations: [{ conversationId: 1, chatType: "StudentCurator", studentName: "Ученик", teacherName: "Учитель" }],
            messages: [{ messageText: `Фикстура переписки ${id}`, senderName: "Фикстура", sentAt: "2026-12-10T00:00:00Z" }],
          } });
        }
        if (request.headers()["x-auth-token"] === student.account.authToken) {
          return route.fulfill({ json: student });
        }
        if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
        return route.abort();
      });

      await context.addInitScript((fixture) => {
        if (!localStorage.getItem("tutor-current-account")) {
          localStorage.setItem("tutor-current-account", JSON.stringify(fixture));
        }
      }, student);
      await primary.goto(`${origin}/#account`);
      await login(primary, 1);
      await secondary.goto(`${origin}/#staff-messages`);
      await secondary.getByText("Фикстура переписки 1", { exact: true }).waitFor();
      await secondary.locator('[data-staff-page="calls"]').click();
      await secondary.getByText(callTitle(1), { exact: true }).waitFor();
      await secondary.getByText("Редактировать созвон", { exact: true }).click();

      failWorkspace = true;
      const failed = secondary.waitForResponse((response) =>
        response.url().endsWith("/api/staff/workspace") && response.status() === 503);
      await secondary.locator("[data-staff-refresh]").click();
      await failed;
      await secondary.locator("#staff-workspace-status.is-error").waitFor();
      assert.equal(await secondary.getByText(callTitle(1), { exact: true }).isVisible(), true);
      failWorkspace = false;

      delayWorkspace = true;
      await secondary.locator("[data-staff-refresh]").click();
      await started.promise;

      await primary.bringToFront();
      const accountButton = entry === "header"
        ? primary.locator(".topbar [data-open-account]")
        : primary.locator('#staff-side-nav [data-staff-page="account"]');
      await accountButton.click();
      await primary.locator("[data-staff-logout]").click();
      release.resolve();
      await fulfilled.promise;
      await secondary.bringToFront();
      await secondary.waitForURL("**/#account");
      assert.equal(await secondary.locator(".app.is-staff-mode").count(), 0);
      assert.equal(await secondary.getByText(callTitle(1), { exact: true }).count(), 0);
      assert.equal(await secondary.getByText("Фикстура переписки 1", { exact: true }).count(), 0);
      assert.equal(await secondary.locator("#staff-workspace-content form").count(), 0);
      assert.equal(await secondary.locator("#staff-side-nav").isVisible(), false);
      assert.equal(await secondary.locator("textarea[name=messageText]").isDisabled(), true);
      assert.match(await secondary.locator("#profile-name").innerText(), /Тестовый Ученик/);
      await secondary.goBack();
      await secondary.locator("#staff-login-form").waitFor();
      assert.equal(await secondary.locator(".app.is-staff-mode").count(), 0);

      const before = workspaceRequests;
      await login(primary, 2);
      await secondary.locator('[data-staff-page="calls"]').click();
      await secondary.getByText(callTitle(2), { exact: true }).waitFor();
      assert.equal(await secondary.getByText(callTitle(1), { exact: true }).count(), 0);
      assert.equal(await secondary.locator("#profile-name").innerText(), "Куратор 2");
      assert.equal(workspaceRequests - before, 2, "one workspace request from each tab");
    });
  }
});
