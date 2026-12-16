import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
const errorText = "Не удалось подтвердить отправку. Текст остался в форме. Если хотите закрыть страницу, сначала скопируйте его.";
const topicText = "Доступ к уроку";
const messageText = "Синтетическое обращение о доступе";

async function tabTo(page, control) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail("Expected control to receive keyboard focus");
}

for (const width of [360, 1440]) {
  test(`guest support form confirms only a numbered request at ${width}px`, async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH,
      args: ["--disable-dev-shm-usage"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width === 360, isMobile: width === 360 });
    page.setDefaultTimeout(4500);
    const requests = [];
    let respond;
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (Object.hasOwn(files, url.pathname)) {
        return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
      }
      if (url.pathname === "/api/support") {
        assert.equal(route.request().method(), "POST");
        requests.push(route.request().postDataJSON());
        return respond(route);
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
      return route.abort();
    });

    await page.goto(`${origin}/#home`);
    const support = page.getByRole("button", { name: "Поддержка", exact: true });
    if (width === 360) {
      await support.tap();
    } else {
      await tabTo(page, support);
      await page.keyboard.press("Enter");
    }
    await page.getByRole("heading", { name: "Поддержка", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.innerWidth), width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const pageSection = page.locator('[data-page="support"]');
    const introduction = await pageSection.getByRole("region", { name: "Каналы поддержки" }).textContent();
    assert.match(introduction, /об уроках, доступе, домашних заданиях и оплате/);

    const form = page.locator("#support-form");
    const topic = form.getByLabel("Тема");
    const message = form.getByLabel("Сообщение");
    const submit = form.getByRole("button", { name: "Отправить" });
    const status = form.locator("#support-status");
    assert.equal(await status.getAttribute("aria-live"), "polite");
    if (width === 1440) {
      await tabTo(page, topic);
      await page.keyboard.press("Tab");
      assert.ok(await message.evaluate((element) => element === document.activeElement));
      await page.keyboard.press("Tab");
      assert.ok(await submit.evaluate((element) => element === document.activeElement));
      await page.keyboard.press("Enter");
    } else {
      await submit.tap();
    }
    await status.getByText("Опишите вопрос, чтобы мы могли помочь.", { exact: true }).waitFor();
    assert.ok(await message.evaluate((element) => element === document.activeElement));
    assert.equal(requests.length, 0);

    const responses = [
      ["network interruption", (route) => route.abort("connectionreset")],
      ["HTTP 503", (route) => route.fulfill({ status: 503, json: { error: "Synthetic unavailable" } })],
      ["HTTP 201 without a request number", (route) => route.fulfill({ status: 201, json: { ok: true } })],
    ];

    for (const [label, answer] of responses) {
      await topic.selectOption(topicText);
      await message.fill(messageText);
      const start = requests.length;
      let releaseResponse;
      const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
      respond = async (route) => {
        await responseGate;
        await answer(route);
      };

      try {
        await submit.click();
        await status.and(page.getByText("Отправляю обращение в поддержку...", { exact: true })).waitFor();
        assert.ok(await submit.isDisabled(), label);
        await form.evaluate((element) => element.requestSubmit());
      } finally {
        releaseResponse();
      }
      await status.and(page.getByText(errorText, { exact: true })).waitFor();
      assert.equal(await topic.inputValue(), topicText, label);
      assert.equal(await message.inputValue(), messageText, label);
      assert.ok(await submit.isEnabled(), label);
      assert.deepEqual(requests.slice(start), [{ topic: topicText, message: messageText }], label);
    }

    respond = (route) => route.fulfill({ status: 201, json: { supportId: 57 } });
    await submit.click();
    await status.and(page.getByText("Обращение №57 отправлено.", { exact: true })).waitFor();
    assert.equal(await message.inputValue(), "");
    assert.equal(await topic.inputValue(), "Домашнее задание");
    assert.ok(await submit.isEnabled());
    assert.equal(requests.length, 4);
  });
}
