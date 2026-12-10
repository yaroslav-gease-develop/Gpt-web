const assert = require("node:assert/strict");
const { chromium } = require("playwright");

// Serve the site over HTTP and point YAR_TEST_URL at that origin.
const origin = new URL(process.env.YAR_TEST_URL || "http://127.0.0.1:8871").origin;
const browserPath = process.env.YAR_CHROMIUM_PATH;
const screenshots = process.env.YAR_SCREENSHOTS;
const scenarios = [
  { status: 200, message: "Пробный урок пока не опубликован.", label: "empty" },
  { status: 503, message: "Пробный урок не загрузился.", label: "unavailable" },
];

async function verifyTrialAvailability(browser, scenario, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/courses/math/lessons") {
        return route.fulfill({
          status: scenario.status,
          json: { course: { isOwned: false, lessonsTotal: 0 }, lessons: [] },
        });
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 404, json: {} });
      return route.continue();
    });

    await page.goto(origin + "/#home");
    await page.getByRole("button", { name: "Выбрать пробный урок" }).press("Enter");
    await page.getByRole("button", { name: "Открыть пробный урок курса «ЕГЭ Математика»" }).press("Enter");
    await page.getByText(scenario.message, { exact: false }).waitFor({ state: "visible" });
    assert.equal(await page.locator("#lesson-list article").count(), 0);

    const lessonSummary = page.locator("#detail-lessons");
    const visibleSummary = await lessonSummary.isVisible() ? await lessonSummary.innerText() : "";
    if (screenshots) await page.screenshot({ path: `${screenshots}/${width}-${scenario.label}.png`, fullPage: true });
    assert.doesNotMatch(visibleSummary, /\b1\s+из\s+\d+\s+.*открыт/iu,
      `A guest sees "${visibleSummary}" alongside "${scenario.message}"`);
  } finally {
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({ executablePath: browserPath });
  const errors = [];
  try {
    console.log("Chromium", browser.version());
    for (const width of [390, 1440]) {
      for (const scenario of scenarios) {
        const description = `${width} px, HTTP ${scenario.status}, ${scenario.label}`;
        try {
          await verifyTrialAvailability(browser, scenario, width);
          console.log("PASS", description);
        } catch (error) {
          errors.push(error);
          console.error("FAIL", description, error.message);
        }
      }
    }
  } finally {
    await browser.close();
  }
  assert.equal(errors.length, 0, "Trial availability contradicts the request outcome");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
