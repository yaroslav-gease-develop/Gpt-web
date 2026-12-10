// Run from the app directory after installing Playwright and its Chromium:
// npm install --no-save playwright && npx playwright install chromium
// node --test qa/course-load.browser.mjs
// Set CHROMIUM_EXECUTABLE_PATH to use an existing Chromium binary.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { chromium } from "playwright";

const origin = "http://127.0.0.1:8765";
const files = new Map([
  ["/", new URL("../index.html", import.meta.url)],
  ["/script.js", new URL("../script.js", import.meta.url)],
  ["/styles.css", new URL("../styles.css", import.meta.url)],
]);

test("hide course actions at mobile width when the course cannot load", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());

  const cases = [
    { status: 404, message: "Этот курс недоступен." },
    { status: 503, message: "Не удалось загрузить курс. Обновите страницу, чтобы повторить попытку." },
  ];

  for (const { status, message } of cases) {
    await t.test(`lessons API returns ${status}`, async (scenario) => {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      scenario.after(() => page.close());

      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === "/api/courses/math/lessons") return route.fulfill({ status, json: {} });
        if (url.pathname.startsWith("/api/")) return route.fulfill({ json: { items: [] } });
        const file = files.get(url.pathname);
        return file ? route.fulfill({ path: fileURLToPath(file) }) : route.abort();
      });

      await page.goto(`${origin}/#course-math`);
      const notice = page.locator("#course-load-status").getByText(message, { exact: true });
      await notice.waitFor({ state: "visible" });
      const visibleContent = await page.locator("[data-course-content]:visible, [data-course-panel]:visible").evaluateAll(
        (elements) => elements.map((element) => element.className),
      );
      assert.deepEqual(visibleContent, [], "Course content and actions must stay hidden");
    });
  }
});
