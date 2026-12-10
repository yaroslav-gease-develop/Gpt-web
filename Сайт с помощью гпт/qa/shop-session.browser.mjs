import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";

// Use the same disposable PostgreSQL fixture and environment as shop-layout.browser.mjs.
test("the guest shop refreshes streams on login and clears its session on logout", async (t) => {
  const origin = new URL(process.env.SHOP_TEST_ORIGIN);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname), "Use a local test site");
  const { CHROMIUM_PATH, SHOP_TEST_LOGIN, SHOP_TEST_PASSWORD } = process.env;
  assert.ok(CHROMIUM_PATH && SHOP_TEST_LOGIN && SHOP_TEST_PASSWORD, "Set the Chromium path and local fixture credentials");

  const browser = await chromium.launch({
    executablePath: CHROMIUM_PATH,
    args: ["--disable-gpu", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());

  for (const width of [390, 1440]) {
    await t.test(`${width}px`, async (scenario) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
      scenario.after(() => page.close());
      page.setDefaultTimeout(7500);
      await page.route("**/*", (route) => {
        return new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort();
      });

      const pointsUrl = new URL("/#points", origin).href;
      const accountUrl = new URL("/#account", origin).href;
      const guestLogin = page.getByRole("button", { name: "Войти в магазин" });
      const balance = page.locator("#shop-balance");
      const storeCards = page.locator("#shop-items-list article.shop-item");
      await page.goto(pointsUrl);
      await guestLogin.click();
      const form = page.locator("#login-form");
      await form.locator("[name=login]").fill(SHOP_TEST_LOGIN);
      await form.locator("[name=password]").fill(SHOP_TEST_PASSWORD);

      const [streams] = await Promise.all([
        page.waitForResponse((response) => {
          return new URL(response.url()).pathname === "/api/streams" && Boolean(response.request().headers()["x-auth-token"]);
        }),
        page.waitForURL(pointsUrl),
        form.locator("[type=submit]").click(),
      ]);
      assert.equal(streams.status(), 200);
      await storeCards.first().waitFor();
      assert.match(await balance.innerText(), /\d/);

      await page.goto(accountUrl);
      await page.getByRole("button", { name: "Выйти из аккаунта" }).click();
      await form.waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem("tutor-current-account")), null);
      assert.ok(!(await page.context().cookies()).some((cookie) => cookie.name === "tutor-current-account"));
      await page.goto(pointsUrl);
      await guestLogin.waitFor();
      assert.match(await balance.innerText(), /Баланс появится после входа/);
      assert.equal(await storeCards.count(), 0);
    });
  }
});
