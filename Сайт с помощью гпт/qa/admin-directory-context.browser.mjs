import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const admin = { staff: { staffId: 1, role: "Admin", name: "Тестовый администратор", authToken: "fixture-only" } };
const courses = [
  { courseId: 1, courseTitle: "Математика" },
  { courseId: 2, courseTitle: "Физика" },
];

test("admin directory retains independent search and scroll through editing and refresh", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  for (const width of [360, 1440]) {
    await t.test(`${width}px`, async (viewportTest) => {
      const context = await browser.newContext({ viewport: { width, height: 760 }, reducedMotion: "reduce" });
      viewportTest.after(() => context.close());
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      let session = admin;
      const students = Array.from({ length: 30 }, (_, index) => ({
        studentId: index + 1,
        firstName: index < 24 ? "Тестовый" : "Другой",
        lastName: `Ученик ${index + 1}`,
        courses: [courses[index % 2]],
      }));
      const teachers = [
        { teacherId: 1, teacherName: "Тестовый преподаватель" },
        { teacherId: 2, teacherName: "Другой преподаватель" },
      ];
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));

      await page.addInitScript((staff) => localStorage.setItem("tutor-current-staff", JSON.stringify(staff)), admin);
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();

        const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
        if (Object.hasOwn(files, url.pathname)) {
          return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
        }
        if (url.pathname === "/api/staff/login") {
          session = { staff: { ...admin.staff, staffId: 2, authToken: "second-fixture" } };
          return route.fulfill({ json: session });
        }
        if (url.pathname === "/api/staff/me") return route.fulfill({ json: session });
        if (url.pathname === "/api/staff/workspace") return route.fulfill({ json: { ...session, students, teachers, courses } });
        if (url.pathname === "/api/admin/students" && route.request().method() === "POST") {
          const { studentId, firstName } = route.request().postDataJSON();
          students.find((student) => student.studentId === Number(studentId)).firstName = firstName;
          return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
        return route.abort();
      });

      const directory = page.locator("[data-admin-directory]");
      const search = () => directory.getByRole("searchbox");
      const count = (value) => directory.getByText(`${value} показано`, { exact: true }).waitFor();
      const card = (id) => directory.locator(`article:has(input[name="studentId"][value="${id}"])`);
      const staffLink = (section) => page.locator(`[data-staff-page="${section}"]:visible`).first();
      await page.goto(`${origin}/#staff-students`);
      await count(30);
      await search().fill("Тестовый");
      await count(24);

      const summary = card(12).locator("summary");
      await summary.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const scrollBefore = await page.evaluate(() => scrollY);
      assert.ok(scrollBefore > 500);
      await summary.click();
      await page.keyboard.press("Escape");
      await card(12).locator("details[open]").waitFor({ state: "hidden" });
      assert.equal(await search().inputValue(), "Тестовый");
      await count(24);

      const secondOpenScroll = await page.evaluate(() => scrollY);
      await summary.click();
      const form = card(12).locator("[data-admin-student-form]");
      await form.locator("[name=firstName]").fill("Изменённый");
      await form.getByRole("button", { name: "Сохранить", exact: true }).press("Enter");
      await page.getByText("Ученик сохранён.", { exact: true }).waitFor();
      assert.equal(await search().inputValue(), "Тестовый", "search survives a server refresh");
      await count(23);
      assert.equal(await card(12).isVisible(), false);
      const afterSaveScroll = await page.evaluate(() => scrollY);
      assert.ok(Math.abs(afterSaveScroll - secondOpenScroll) <= 2, `scroll ${scrollBefore} / ${secondOpenScroll} → ${afterSaveScroll}`);

      await page.locator('[data-staff-filter="course"]').selectOption("1");
      await count(12);
      await search().fill("Нет совпадений");
      await count(0);
      await directory.getByText("По этому поиску ничего не найдено.").waitFor();
      await directory.getByRole("button", { name: "Сбросить поиск" }).click();
      await count(15);
      assert.equal(await search().inputValue(), "");
      await search().fill("Тестовый");
      await count(12);

      await staffLink("teachers").click();
      await count(2);
      await search().fill("Другой");
      await count(1);
      await staffLink("students").click();
      await count(12);
      assert.equal(await search().inputValue(), "Тестовый");
      await staffLink("teachers").click();
      await count(1);
      assert.equal(await search().inputValue(), "Другой");
      await staffLink("account").click();
      await page.locator("[data-staff-logout]").click();
      await page.getByRole("tab", { name: "Команда" }).click();
      const login = page.locator("#staff-login-form");
      await login.locator("[name=role]").selectOption("Admin");
      await login.locator("[name=login]").fill("second-fixture");
      await login.locator("[name=password]").fill("fixture-only");
      await login.getByRole("button", { name: "Войти" }).click();
      await staffLink("students").click();
      await count(30);
      assert.equal(await search().inputValue(), "");
      await staffLink("teachers").click();
      await count(2);
      assert.equal(await search().inputValue(), "");
      await search().fill("Другой");
      await count(1);
      const secondTab = await context.newPage();
      await secondTab.goto(`${origin}/#home`);
      session = { staff: { ...admin.staff, staffId: 3, authToken: "third-fixture" } };
      const workspaceAfterSwitch = page.waitForResponse((response) =>
        response.url().endsWith("/api/staff/workspace")
        && response.request().headers()["x-staff-auth-token"] === session.staff.authToken);
      await secondTab.evaluate((staff) => localStorage.setItem("tutor-current-staff", JSON.stringify(staff)), session);
      await workspaceAfterSwitch;
      await count(2);
      assert.equal(await search().inputValue(), "");
      assert.deepEqual(errors, []);
    });
  }
});
