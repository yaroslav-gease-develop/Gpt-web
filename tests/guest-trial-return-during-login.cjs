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

async function verifyCourseAfterLogin(browser, width, guestResponseOrder) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  let finishLogin;
  let finishGuestRequest;
  let finishOwnerRequest;
  let loginStarted = false;
  const loginGate = new Promise(resolve => { finishLogin = resolve; });
  const guestGate = new Promise(resolve => { finishGuestRequest = resolve; });
  const ownerGate = new Promise(resolve => { finishOwnerRequest = resolve; });
  async function releaseGuestResponse() {
    const guestResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/courses/math/lessons"
      && !response.request().headers()["x-auth-token"], { timeout: 5000 });
    finishGuestRequest();
    const response = await guestResponse;
    assert.equal((await response.json()).course.isOwned, false);
  }
  try {
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/auth/login") {
        loginStarted = true;
        await loginGate;
        return route.fulfill({ json: account });
      }
      const ownerRequest = route.request().headers()["x-auth-token"] === account.account.authToken;
      if (url.pathname === "/api/account" && ownerRequest) return route.fulfill({ json: account });
      if (url.pathname === "/api/courses/math/lessons") {
        const course = ownerRequest ? ownerCourse : guestCourse;
        if (ownerRequest && guestResponseOrder === "before owner response") await ownerGate;
        if (loginStarted && !ownerRequest) await guestGate;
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
    const returnDuringLogin = guestResponseOrder !== null;
    let courseEntry;
    if (returnDuringLogin) {
      const returningRequest = page.waitForRequest("**/api/courses/math/lessons", { timeout: 5000 });
      await back.press("Enter");
      assert.equal((await returningRequest).headers()["x-auth-token"], undefined);
      courseEntry = await page.evaluate(() => history.state.tutorRoute.id);
    }
    finishLogin();
    await page.getByText("Вход выполнен.", { exact: true }).waitFor({ state: "attached" });
    if (!returnDuringLogin) await back.press("Enter");
    if (guestResponseOrder === "before owner response") {
      await releaseGuestResponse();
      finishOwnerRequest();
    }

    await page.locator("#course-load-status").waitFor({ state: "hidden", timeout: 5000 });
    const secondLesson = page.locator("#lesson-list article").nth(1);
    const notes = secondLesson.getByRole("button", { name: "Конспект", exact: true });
    assert.equal(await notes.isEnabled(), true, "The signed-in course owner can open material from lesson 2");
    assert.equal(new URL(page.url()).hash, "#course-math");
    if (guestResponseOrder === "after owner response") {
      await releaseGuestResponse();
      assert.equal(await notes.isEnabled(), true, "A late guest response must preserve owner materials");
    }
    if (returnDuringLogin) assert.equal(await page.evaluate(() => history.state.tutorRoute.id), courseEntry);

    await page.goBack();
    await page.waitForURL("**/#account");
    await page.goForward();
    await page.waitForURL("**/#course-math");
    await notes.waitFor({ state: "visible" });
    assert.equal(await notes.isEnabled(), true);
  } finally {
    finishLogin();
    finishGuestRequest();
    finishOwnerRequest();
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.YAR_CHROMIUM_PATH });
  const failures = [];
  try {
    for (const width of [390, 1440]) {
      for (const guestResponseOrder of ["after owner response", "before owner response", null]) {
        const scenario = guestResponseOrder ? `guest response ${guestResponseOrder}` : "return after sign-in";
        try {
          await verifyCourseAfterLogin(browser, width, guestResponseOrder);
          console.log("PASS", width, "px", scenario);
        } catch (error) {
          failures.push(error);
          console.error("FAIL", width, "px", scenario, error.message);
        }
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
