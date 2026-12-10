import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";

// Run against the local app backed by a disposable database seeded with a student and shop items.
// npm install --no-save playwright-core
// SHOP_TEST_ORIGIN=http://127.0.0.1:8765 SHOP_TEST_LOGIN=... SHOP_TEST_PASSWORD=... \
// CHROMIUM_PATH=/path/to/chromium node --test qa/shop-layout.browser.mjs
test("shop cards fit phone and desktop widths", async () => {
  const origin = new URL(process.env.SHOP_TEST_ORIGIN);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname), "Use a local test site");
  const { CHROMIUM_PATH, SHOP_TEST_LOGIN, SHOP_TEST_PASSWORD } = process.env;
  assert.ok(CHROMIUM_PATH && SHOP_TEST_LOGIN && SHOP_TEST_PASSWORD, "Set the Chromium path and local fixture credentials");

  const browser = await chromium.launch({
    executablePath: CHROMIUM_PATH,
    args: ["--disable-gpu", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(7500);
    await page.goto(new URL("/#account", origin).href, { waitUntil: "domcontentloaded" });
    const form = page.locator("#login-form");
    await form.getByRole("textbox").first().fill(SHOP_TEST_LOGIN);
    await form.locator("[name=password]").fill(SHOP_TEST_PASSWORD);
    await form.locator("[type=submit]").press("Enter");
    await page.locator("#logout-button").waitFor();
    await page.goto(new URL("/#points", origin).href, { waitUntil: "domcontentloaded" });

    const card = page.locator('#shop-items-list article.shop-item:has([data-shop-buy="red_cap"])');
    await card.waitFor();
    for (const [width, columns] of [[360, 1], [390, 1], [720, 2], [768, 3], [1440, 3]]) {
      await page.setViewportSize({ width, height: 1000 });
      await card.scrollIntoViewIfNeeded();
      const layout = await card.evaluate((article) => {
        const cardBounds = article.getBoundingClientRect();
        const buttonBounds = article.querySelector('[data-shop-buy="red_cap"]').getBoundingClientRect();
        return {
          columns: getComputedStyle(article).gridTemplateColumns.split(" ").length,
          buttonFits: buttonBounds.left >= cardBounds.left && buttonBounds.right <= cardBounds.right,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
      assert.equal(layout.columns, columns, `card grid at ${width}px`);
      assert.ok(layout.buttonFits, `purchase button fits the card at ${width}px`);
      assert.ok(layout.scrollWidth <= width, `page fits the viewport at ${width}px`);
    }
  } finally {
    await browser.close();
  }
});
