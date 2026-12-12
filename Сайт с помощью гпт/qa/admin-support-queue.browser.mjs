import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const staff = { staff: { staffId: 1, role: "Admin", name: "Тестовый администратор", authToken: "fixture-only" } };
const message = `Первая строка\n${"ДлинноеСлово".repeat(160)}\nПоследняя строка`;
const requests = [
  { supportRequestId: 2, status: "New", topic: "Новое свежее", createdAt: "2025-01-02T00:00:00Z" },
  { supportRequestId: 1, status: "New", topic: "Старое новое", createdAt: "2025-01-01T00:00:00Z", messageText: message },
  { supportRequestId: 3, status: "In_Progress", topic: "Взятое", createdAt: "2025-01-03T00:00:00Z" },
  { supportRequestId: 4, status: "Resolved", topic: "Архивное старое", createdAt: "2025-01-04T00:00:00Z" },
  { supportRequestId: 5, status: "Resolved", topic: "Архивное свежее", createdAt: "2025-01-05T00:00:00Z" },
];

test("admin support queue groups requests and preserves an unsuccessful edit", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-gpu", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());

  for (const width of [360, 768, 1440]) {
    await t.test(`${width}px`, async (viewportTest) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
      viewportTest.after(() => page.close());
      page.setDefaultTimeout(5500);
      const items = structuredClone(requests);
      let failSave = true;
      await page.addInitScript((session) => localStorage.setItem("tutor-current-staff", JSON.stringify(session)), staff);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();

        const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
        if (Object.hasOwn(files, url.pathname)) {
          return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
        }
        if (url.pathname === "/api/staff/me") return route.fulfill({ json: staff });
        if (url.pathname === "/api/staff/workspace") {
          return route.fulfill({ json: { ...staff, supportRequests: items } });
        }
        if (url.pathname === "/api/admin/support/1" && route.request().method() === "POST") {
          if (failSave) return route.fulfill({ status: 500, json: { message: "Тестовая ошибка" } });
          const updated = route.request().postDataJSON();
          assert.equal(updated.adminNote, "Черновик администратора");
          Object.assign(items.find(({ supportRequestId }) => supportRequestId === 1), updated);
          return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
        return route.abort();
      });

      await page.goto(`${origin}/#staff-support`);
      const queue = page.locator(".admin-support-queue");
      await queue.waitFor();
      const buttons = queue.getByRole("group", { name: "Статус обращения", exact: true }).getByRole("button");
      const panel = () => queue.getByRole("region");
      const titles = () => panel().getByRole("heading", { level: 3 }).allTextContents();
      const groupLabels = () => buttons.evaluateAll((elements) =>
        elements.map((button) => [...button.children].map((child) => child.textContent.trim())),
      );
      const initialLabels = [["Новые", "2"], ["В работе", "1"], ["Архив", "2"]];
      assert.deepEqual(await groupLabels(), initialLabels);
      assert.deepEqual(await titles(), ["Старое новое", "Новое свежее"]);
      assert.match(await panel().innerText(), /Не обработано[\s\S]*дн назад/);

      const card = (id) => panel().locator(`.admin-support-card:has([data-support-request-id="${id}"])`);
      assert.equal(await card(1).locator(".admin-support-message").isVisible(), false);
      await card(1).locator("summary").click();
      assert.equal(await card(1).locator(".admin-support-message").textContent(), message);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      const form = card(1).locator("form");
      await form.locator("[name=status]").selectOption("In_Progress");
      await form.locator("[name=adminNote]").fill("Черновик администратора");
      await form.locator("[type=submit]").click();
      await form.getByText("Тестовая ошибка").waitFor();
      assert.deepEqual(await groupLabels(), initialLabels);
      assert.deepEqual(await titles(), ["Старое новое", "Новое свежее"]);
      assert.equal(await form.locator("[name=adminNote]").inputValue(), "Черновик администратора");
      assert.equal(await form.locator("[name=status]").inputValue(), "In_Progress");

      await buttons.nth(1).click();
      assert.deepEqual(await titles(), ["Взятое"]);
      await buttons.nth(2).click();
      assert.deepEqual(await titles(), ["Архивное свежее", "Архивное старое"]);
      await buttons.nth(0).click();
      assert.equal(await form.locator("[name=adminNote]").inputValue(), "Черновик администратора");

      failSave = false;
      await form.locator("[type=submit]").click();
      await buttons.nth(1).getByText("2", { exact: true }).waitFor();
      assert.deepEqual(await groupLabels(), [["Новые", "1"], ["В работе", "2"], ["Архив", "2"]]);
      assert.deepEqual(await titles(), ["Новое свежее"]);
      await buttons.nth(1).click();
      assert.deepEqual(await titles(), ["Старое новое", "Взятое"]);

      items.length = 0;
      await page.reload();
      for (const [index, empty] of [
        [0, "Новых обращений пока нет."],
        [1, "Сейчас нет обращений в работе."],
        [2, "Архив обращений пока пуст."],
      ]) {
        await buttons.nth(index).click();
        await panel().getByText(empty, { exact: true }).waitFor();
      }
    });
  }
});
