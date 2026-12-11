const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const origin = new URL(process.env.YAR_TEST_URL || "http://127.0.0.1:8871").origin;
const guestCourse = { courseSlug: "math", isOwned: false, lessonsTotal: 2 };
const ownerCourse = { ...guestCourse, isOwned: true, progressPercent: 50 };
const account = {
  student: { studentId: 1001 },
  account: { login: "qa-owner", authToken: "fixture-only" },
  courses: [ownerCourse],
};
const lessons = [1, 2].map(number => ({
  lessonId: number,
  lessonNumber: number,
  lessonTitle: "Тестовый урок " + number,
  notesUrl: origin + "/fixture/notes/" + number,
}));

async function verifyReturnDuringLogin(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  let finishLogin;
  let finishGuestRequest;
  let loginStarted = false;
  let authenticated = false;
  const loginGate = new Promise(resolve => { finishLogin = resolve; });
  const guestGate = new Promise(resolve => { finishGuestRequest = resolve; });
  try {
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/auth/login") {
        loginStarted = true;
        await loginGate;
        authenticated = true;
        return route.fulfill({ json: account });
      }
      if (url.pathname === "/api/account" && authenticated) return route.fulfill({ json: account });
      if (url.pathname === "/api/courses/math/lessons") {
        const course = authenticated ? ownerCourse : guestCourse;
        if (loginStarted && !authenticated) await guestGate;
        return route.fulfill({ json: { course, lessons } });
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 404, json: {} });
      return route.continue();
    });

    await page.goto(origin + "/#home");
    await page.getByRole("button", { name: "Выбрать пробный урок" }).press("Enter");
    await page.getByRole("button", { name: "Открыть пробный урок курса «ЕГЭ Математика»" }).press("Enter");
    await page.locator("[data-preview-lesson]").waitFor({ state: "visible" });
    await page.locator("#course-sign-in").press("Enter");
    const form = page.locator("#login-form");
    await form.locator("[name=login]").fill("qa-owner");
    await form.locator("[name=password]").fill("fixture-password");
    const loginRequest = page.waitForRequest("**/api/auth/login");
    await form.locator("[type=submit]").press("Enter");
    await loginRequest;

    const back = page.locator("#return-to-course");
    if (await back.isEnabled()) {
      const returningRequest = page.waitForRequest("**/api/courses/math/lessons", { timeout: 1000 }).catch(() => null);
      await back.press("Enter");
      await returningRequest;
    }
    finishLogin();
    await page.getByText("Вход выполнен.", { exact: true }).waitFor({ state: "attached" });
    finishGuestRequest();
    if (!new URL(page.url()).hash.startsWith("#course-")) await back.press("Enter");

    await page.locator("#course-load-status").waitFor({ state: "hidden", timeout: 5000 });
    const secondLesson = page.locator("#lesson-list article").nth(1);
    const notes = secondLesson.getByRole("button", { name: "Конспект", exact: true });
    assert.equal(await notes.isEnabled(), true, "The signed-in course owner can open material from lesson 2");
  } finally {
    finishLogin();
    finishGuestRequest();
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.YAR_CHROMIUM_PATH });
  const failures = [];
  try {
    for (const width of [390, 1440]) {
      try {
        await verifyReturnDuringLogin(browser, width);
        console.log("PASS", width, "px");
      } catch (error) {
        failures.push(error);
        console.error("FAIL", width, "px:", error.message);
      }
    }
  } finally {
    await browser.close();
  }
  assert.equal(failures.length, 0, "Returning to a course during sign-in must finish loading owner materials");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
