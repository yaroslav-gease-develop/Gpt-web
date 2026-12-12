// npm install --no-save playwright && npx playwright install chromium
// node --test qa/stream-refresh.browser.mjs
// Set CHROMIUM_EXECUTABLE_PATH to use an existing Chromium binary.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:8765";
const start = new Date("2026-03-01T10:00:00Z");
const minute = 60_000;
const files = new Map([
  ["/", new URL("../index.html", import.meta.url)],
  ["/script.js", new URL("../script.js", import.meta.url)],
  ["/styles.css", new URL("../styles.css", import.meta.url)],
]);

const student = {
  student: { studentId: 7, firstName: "Тестовый", lastName: "Ученик" },
  account: { login: "schedule-fixture", authToken: "fixture-only-session" },
  courses: [],
};
const studentCalls = { items: [{
  callId: 4, callTitle: "Встреча с куратором", status: "Planned",
  startsAt: new Date(+start + 8 * minute).toISOString(),
}] };

function stream(course, title, startsIn, endsIn) {
  return {
    courseSlug: course, streamTitle: title, status: "Planned",
    startsAt: new Date(+start + startsIn * minute).toISOString(),
    endsAt: new Date(+start + endsIn * minute).toISOString(),
  };
}

async function fixture(browser, t, { interceptMath, width = 1440, initialStudy, waitForStreams, waitForCalls } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(4500);
  t.after(() => page.close());
  await page.addInitScript(() => { window.scheduleRealNow = performance.now.bind(performance); });
  if (initialStudy) {
    await page.addInitScript((profile) => {
      localStorage.setItem("tutor-current-account", JSON.stringify(profile));
    }, student);
  }
  await page.clock.install({ time: start });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const requests = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const course = url.pathname.match(/^\/api\/courses\/(math|physics)\/(streams|lessons)$/);
    if (url.pathname === "/api/account" && initialStudy) return route.fulfill({ json: student });
    if (url.pathname === "/api/student/calls") {
      requests.push(url.pathname);
      if (waitForCalls) await waitForCalls;
      return route.fulfill({ json: studentCalls });
    }
    if (url.pathname === "/api/streams") {
      requests.push(url.pathname);
      if (waitForStreams) await waitForStreams;
      return route.fulfill({ json: { items: [
        stream("math", "Скорый эфир", 1.5, 3.5), stream("math", "Следующий эфир", 8, 10),
      ] } });
    }
    if (course?.[2] === "streams") {
      requests.push(url.pathname);
      if (course[1] === "math" && interceptMath) await interceptMath();
      const title = course[1] === "math" ? "Эфир математики" : "Эфир физики";
      return route.fulfill({ json: { items: [stream(course[1], title, 8, 10)] } });
    }
    if (course?.[2] === "lessons") {
      return route.fulfill({ json: { course: { courseTitle: course[1], isOwned: false }, lessons: [] } });
    }
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: { items: [] } });
    const file = files.get(url.pathname);
    return file ? route.fulfill({ path: fileURLToPath(file) }) : route.abort();
  });
  await page.goto(`${origin}/${initialStudy ? "#study" : "#home"}`);
  if (!initialStudy) {
    await page.locator("#home-stream-list").getByText("Скорый эфир").waitFor();
  }
  await page.evaluate(() => {
    window.scheduleRenders = [];
    window.scheduleRenderMs = 0;
    const render = renderStreamCards;
    renderStreamCards = function (target, ...args) {
      window.scheduleRenders.push(target.id);
      const started = window.scheduleRealNow();
      render(target, ...args);
      window.scheduleRenderMs += window.scheduleRealNow() - started;
    };
  });

  async function setHidden(hidden) {
    await page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  }

  return { page, requests, errors, setHidden, renders: () => page.evaluate(() => window.scheduleRenders) };
}

test("five minutes update the visible list and leave unscheduled pages idle", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());

  for (const screen of ["home", "support"]) {
    await t.test(screen, async (scenario) => {
      const { page, requests, renders, errors } = await fixture(browser, scenario);
      if (screen === "support") await page.locator(".side-link[data-open-support]").click();
      requests.length = 0;
      for (let i = 0; i < 5; i++) {
        await page.clock.fastForward(minute);
        await delay(50);
      }
      const calls = await renders();
      scenario.diagnostic(JSON.stringify({ requests: requests.length,
        renders: Object.fromEntries([...new Set(calls)].map((id) => [id, calls.filter((v) => v === id).length])),
        renderMs: Math.round((await page.evaluate(() => window.scheduleRenderMs)) * 10) / 10 }));
      assert.equal(requests.length, screen === "home" ? 5 : 0);
      assert.ok(calls.every((id) => screen === "home" && id === "home-stream-list"), calls.join(", "));
      assert.deepEqual(errors, []);
    });
  }
});

test("hidden schedules catch up once and show live and finished states", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const { page, requests, renders, errors, setHidden } = await fixture(browser, t);
  const event = page.locator("#home-stream-list .stream-card").filter({ hasText: "Скорый эфир" });
  assert.match(await event.textContent(), /через/);
  requests.length = 0;
  await setHidden(true);
  await page.clock.fastForward(2 * minute);
  assert.deepEqual(requests, []);
  assert.deepEqual(await renders(), []);

  const resumed = page.waitForResponse((response) => response.url().endsWith("/api/streams"));
  await setHidden(false);
  await setHidden(false);
  await resumed;
  await event.getByText("Идёт сейчас").waitFor();
  assert.equal(requests.length, 1, "resuming or repeating the visibility event does not duplicate the request");

  await setHidden(true);
  await page.clock.fastForward(2 * minute);
  assert.equal(requests.length, 1);
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/streams"));
  await setHidden(false);
  await refreshed;
  await event.waitFor({ state: "hidden" });
  await page.locator("#home-stream-list").getByText("Следующий эфир").waitFor();
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, []);
});

test("a late response stays with its course and returning restores its own schedule", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  let releaseMath;
  const mathResponse = new Promise((resolve) => { releaseMath = resolve; });
  let holdMath = true;
  const { page, requests, errors, renders } = await fixture(browser, t, { interceptMath: () => holdMath ? mathResponse : null, width: 390 });
  t.after(() => releaseMath());
  const schedule = page.locator("#course-stream-list");
  await page.locator('[data-page="home"] [data-study-tab="all"][data-choose-trial]').first().click();
  await page.locator("#study-stream-list").getByText("Скорый эфир").waitFor();
  const mathStarted = page.waitForRequest((request) => request.url().endsWith("/api/courses/math/streams"));
  await Promise.all([mathStarted, page.evaluate(() => { location.hash = "#course-math"; })]);
  await page.evaluate(() => { location.hash = "#course-physics"; });
  await page.locator('[data-course-view="streams"]').click();
  await schedule.getByText("Эфир физики").waitFor();

  const late = page.waitForResponse((response) => response.url().endsWith("/api/courses/math/streams"));
  holdMath = false;
  releaseMath();
  await late;
  await page.evaluate(() => 0);
  assert.equal(await schedule.getByText("Эфир математики").count(), 0);

  await page.goBack();
  await page.locator('[data-course-view="streams"]').click();
  await schedule.getByText("Эфир математики").waitFor();
  assert.equal(await schedule.getByText("Эфир физики").count(), 0);
  await page.locator('[data-course-view="lessons"]').click();
  assert.ok(await schedule.isHidden());
  const before = (await renders()).length;
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/courses/math/streams"));
  await page.clock.fastForward(minute);
  await refreshed;
  assert.deepEqual((await renders()).slice(before), [], "hidden course panels are not rendered");
  await page.locator('[data-course-view="streams"]').click();
  await schedule.getByText("Эфир математики").waitFor();
  assert.equal(requests.filter((request) => request.endsWith("/math/streams")).length, 3);
  assert.deepEqual(errors, []);
});

test("Study shows the curator call after a short tab switch during its initial load", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());

  let releaseStreams;
  const waitForStreams = new Promise((resolve) => { releaseStreams = resolve; });
  t.after(() => releaseStreams());
  const { page, requests, errors, setHidden } = await fixture(browser, t, { initialStudy: true, waitForStreams, width: 390 });

  await page.waitForFunction(() => streamLoadPromises.size > 0);
  await page.evaluate(() => { window.initialStudyLoad = Promise.all([...streamLoadPromises.values()]); });
  await setHidden(true);
  await page.clock.fastForward(10_000);
  releaseStreams();
  await page.evaluate(() => window.initialStudyLoad);
  assert.deepEqual(requests, ["/api/streams"]);
  await setHidden(false);
  await setHidden(false);

  const study = page.locator("#study-stream-list");
  await study.getByText("Скорый эфир").waitFor();
  try {
    await study.getByText("Встреча с куратором").waitFor({ timeout: 1500 });
  } finally {
    t.diagnostic(JSON.stringify({ requests, errors }));
  }
  assert.deepEqual(requests, ["/api/streams", "/api/student/calls"]);
  assert.deepEqual(errors, []);
});

test("Study ignores a delayed curator call after student sign-out", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());

  let releaseCalls;
  const waitForCalls = new Promise((resolve) => { releaseCalls = resolve; });
  t.after(() => releaseCalls());
  const { page, requests, errors } = await fixture(browser, t, { initialStudy: true, waitForCalls });
  await page.waitForFunction(() => Boolean(studentCallsRefresh?.promise));
  await page.evaluate(() => {
    window.delayedCalls = studentCallsRefresh.promise;
    location.hash = "#account";
  });
  await page.locator("#logout-button").click();
  await page.evaluate(() => { location.hash = "#study"; });
  const study = page.locator("#study-stream-list");
  await study.getByText("Скорый эфир").waitFor();

  releaseCalls();
  await page.evaluate(() => window.delayedCalls);
  assert.equal(await study.getByText("Встреча с куратором").count(), 0);
  assert.equal(requests.filter((request) => request === "/api/student/calls").length, 1);
  assert.deepEqual(errors, []);
});
