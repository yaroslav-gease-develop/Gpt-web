const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium, firefox } = require("playwright");

const origin = new URL(process.env.YAR_TEST_URL || "http://127.0.0.1:8871").origin;
const screenshots = process.env.YAR_SCREENSHOTS;
const useFirefox = process.env.YAR_BROWSER === "firefox";
const lessons = Array.from({ length: 5 }, (_, index) => ({
  lessonId: index + 1,
  lessonNumber: index + 1,
  lessonTitle: index === 0 ? "Производная" : "Закрытый урок",
  videoUrl: origin + "/fixture/video",
  notesUrl: origin + "/fixture/notes",
}));

async function fixture(route) {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === "/api/courses/math/lessons") {
    return route.fulfill({ json: { course: { isOwned: false, lessonsTotal: 5 }, lessons } });
  }
  if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 404, json: {} });
  return route.continue();
}

async function tabTo(page, target) {
  for (let count = 0; count < 100; count++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail("Target is unreachable with Tab");
}

async function checkFocus(page, target, step, width) {
  const metrics = await target.evaluate(element => {
    const { top, bottom, left, right } = element.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const header = document.querySelector(".topbar");
    const nav = document.querySelector(".sidebar");
    const visibleTop = getComputedStyle(header).position === "sticky" ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    const visibleBottom = getComputedStyle(nav).position === "fixed"
      ? nav.getBoundingClientRect().top : viewportHeight;
    const outline = getComputedStyle(element);
    return {
      route: location.hash, active: element === document.activeElement,
      top, bottom, left, right, visibleTop, visibleBottom, viewportWidth, viewportHeight,
      scroll: window.scrollY, scrollWidth: document.documentElement.scrollWidth,
      outline: parseFloat(outline.outlineWidth), offset: parseFloat(outline.outlineOffset),
    };
  });
  console.log(width, step, JSON.stringify(metrics));
  if (screenshots) await page.screenshot({ path: `${screenshots}/${width}-${step}.png` });
  assert.ok(metrics.active, step + ": expected keyboard focus");
  assert.ok(metrics.outline > 0, step + ": expected a visible focus outline");
  const inset = metrics.outline + Math.max(0, metrics.offset);
  assert.ok(metrics.top - inset >= metrics.visibleTop - 1 && metrics.bottom + inset <= metrics.visibleBottom + 1,
    step + ": focused element or outline is vertically obscured");
  assert.ok(metrics.left - inset >= -1 && metrics.right + inset <= metrics.viewportWidth + 1,
    step + ": focused element or outline is horizontally obscured");
  assert.ok(metrics.scrollWidth <= metrics.viewportWidth + 1, step + ": horizontal overflow");
}

async function verifyRoute(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  try {
    await page.route("**/*", fixture);
    await page.goto(origin + "/#home");
    const start = page.getByRole("button", { name: "Выбрать пробный урок", exact: true });
    const catalog = page.locator("#study-title");
    const trial = page.getByRole("button", { name: "Открыть пробный урок курса «ЕГЭ Математика»" });
    const preview = page.locator("[data-preview-lesson]");
    const title = preview.locator("h3");
    const recording = preview.getByRole("button", { name: "Запись", exact: true });
    const notes = preview.getByRole("button", { name: "Конспект", exact: true });
    await tabTo(page, start);
    await checkFocus(page, start, "home", width);
    const homeScroll = await page.evaluate(() => window.scrollY);
    const historyLength = await page.evaluate(() => history.length);
    await page.keyboard.press("Enter");
    await checkFocus(page, catalog, "catalog", width);
    await tabTo(page, trial);
    await checkFocus(page, trial, "open-trial", width);
    const catalogScroll = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    await title.waitFor();
    await checkFocus(page, title, "lesson", width);
    await page.keyboard.press("Tab");
    await checkFocus(page, recording, "recording", width);
    await page.keyboard.press("Tab");
    await checkFocus(page, notes, "notes", width);
    const courseScroll = await page.evaluate(() => window.scrollY);
    assert.match(await page.locator("#detail-lessons").innerText(), /1 из 5 уроков открыт/);
    assert.equal(await page.locator("#lesson-list article:not([data-preview-lesson]) button:is([data-material-url],[data-video-url])").count(), 0);

    await page.goBack();
    await page.waitForURL("**/#study");
    await checkFocus(page, trial, "back-catalog", width);
    assert.equal(await page.evaluate(() => window.scrollY), catalogScroll);
    await page.goBack();
    await page.waitForURL("**/#home");
    await checkFocus(page, start, "back-home", width);
    assert.equal(await page.evaluate(() => window.scrollY), homeScroll);
    await page.goForward();
    await page.waitForURL("**/#study");
    await checkFocus(page, trial, "forward-catalog", width);
    await page.goForward();
    await page.waitForURL("**/#course-math");
    await notes.waitFor();
    await checkFocus(page, notes, "forward-course", width);
    assert.equal(await page.evaluate(() => window.scrollY), courseScroll);
    assert.equal(await page.evaluate(() => history.length), historyLength + 2);
  } finally {
    await page.close();
  }
}

async function verifyDelayedCourse(browser, changeRoute) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let release;
  const allowResponse = new Promise(resolve => { release = resolve; });
  try {
    await page.route("**/*", async route => {
      if (route.request().url().endsWith("/api/courses/math/lessons")) await allowResponse;
      return fixture(route);
    });
    await page.goto(origin + "/#home");
    await page.getByRole("button", { name: "Выбрать пробный урок", exact: true }).press("Enter");
    const started = page.waitForRequest("**/api/courses/math/lessons");
    await page.getByRole("button", { name: "Открыть пробный урок курса «ЕГЭ Математика»" }).press("Enter");
    await started;
    const backToCatalog = page.locator(".breadcrumbs button");
    if (changeRoute) await backToCatalog.press("Enter");
    else await backToCatalog.focus();
    const loaded = page.waitForResponse("**/api/courses/math/lessons");
    release();
    await loaded;
    if (changeRoute) {
      await page.waitForURL("**/#study");
      await page.locator("#study-title:focus").waitFor();
    } else {
      await page.locator("[data-preview-lesson] h3").waitFor();
      assert.equal(await backToCatalog.evaluate(element => element === document.activeElement), true);
    }
    console.log("PASS delayed lesson", changeRoute ? "route changed" : "focus changed");
  } finally {
    release();
    await page.close();
  }
}

async function main() {
  if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
  const browser = await (useFirefox ? firefox : chromium).launch({
    executablePath: process.env.YAR_BROWSER_PATH,
    args: useFirefox ? [] : ["--no-sandbox"],
  });
  const errors = [];
  try {
    console.log(useFirefox ? "Firefox" : "Chromium", browser.version());
    for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1440, 980]]) {
      try {
        await verifyRoute(browser, width, height);
      } catch (error) {
        console.error("FAIL", width, error.message);
        errors.push(error);
      }
    }
    await verifyDelayedCourse(browser, false);
    await verifyDelayedCourse(browser, true);
  } finally {
    await browser.close();
  }
  assert.equal(errors.length, 0, "The guest trial route must keep keyboard focus visible");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
