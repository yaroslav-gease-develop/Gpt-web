import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
const longText = "Длинное название для проверки переноса текста в кабинете команды. ".repeat(15).trim();
const lesson = { courseId: 7, courseTitle: "Тестовый курс", lessonId: 12, lessonTitle: "Тестовый урок", lessonNumber: 1 };

const sections = [
  {
    role: "Curator",
    route: "students",
    emptyText: "Ученики по вашим курсам пока не найдены.",
    fixture: (long) => ({
      students: [{
        studentId: 1, courseTitle: lesson.courseTitle, studentName: "Тестовый ученик",
        ...(long ? { lastComment: longText } : {}),
      }],
    }),
    async open(content, long) {
      await content.getByRole("heading", { name: "Тестовый ученик", exact: true }).waitFor();
      if (!long) await content.getByText("Контакты не указаны", { exact: true }).waitFor();
      await content.locator("summary").filter({ hasText: "Комментарий к ученику" }).click();
      return content.getByRole("button", { name: "Сохранить", exact: true });
    },
  },
  {
    role: "Teacher",
    route: "homework",
    emptyText: "Домашние задания по этим курсам пока не найдены.",
    fixture: (long) => ({
      homeworkStats: [{ ...lesson, homeworkTotal: 1, studentsTotal: 1, submittedTotal: 1, checkedTotal: 0 }],
      homeworks: [{
        ...lesson, homeworkAssignmentId: 3, homeworkStatus: "Submitted", studentName: "Тестовый ученик",
        ...(long ? { homeworkDescription: longText } : {}),
      }],
    }),
    async open(content, long) {
      await content.locator("[data-staff-open-course]").click();
      await content.locator("[data-staff-open-lesson]").click();
      if (!long) await content.getByRole("heading", { name: "ДЗ: Тестовый урок", exact: true }).waitFor();
      const form = content.locator("[data-staff-homework-review-form]");
      await form.locator("..").locator("summary").click();
      return form.getByRole("button", { name: "Проверить", exact: true });
    },
  },
  {
    role: "Admin",
    route: "support",
    emptyText: "Новых обращений пока нет.",
    fixture: (long) => ({
      supportRequests: [{
        supportRequestId: 1, status: "New", topic: "Тестовое обращение",
        ...(long ? { messageText: longText } : {}),
      }],
    }),
    async open(content, long) {
      await content.getByRole("heading", { name: "Тестовое обращение", exact: true }).waitFor();
      if (!long) await content.getByText("Дата неизвестна", { exact: true }).waitFor();
      await content.locator("summary").filter({ hasText: "Открыть обращение" }).click();
      return content.getByRole("button", { name: "Сохранить / обработать", exact: true });
    },
  },
];

async function openWorkspace(t, browser, section, width, workspace) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const session = { staff: { staffId: 1, role: section.role, name: "Сотрудник QA", authToken: "fixture-only" } };
  await page.addInitScript((staff) => localStorage.setItem("tutor-current-staff", JSON.stringify(staff)), session);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== "GET") return route.abort();
    if (Object.hasOwn(files, url.pathname)) {
      return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
    }
    if (url.pathname === "/api/staff/me") return route.fulfill({ json: session });
    if (url.pathname === "/api/staff/workspace") return route.fulfill({ json: { ...session, ...workspace } });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
    return route.abort();
  });
  await page.goto(`${origin}/#staff-${section.route}`);
  await page.locator("#staff-workspace-content").waitFor();
  return { page, content: page.locator("#staff-workspace-content"), errors };
}

async function checkWorkspace({ page, content, errors }, action) {
  const visibleText = (await content.innerText()).trim();
  assert.ok(visibleText, "Нет содержимого кабинета");
  assert.doesNotMatch(visibleText, /\b(?:undefined|NaN)\b/, "Видно техническое значение");
  if (action) {
    await action.scrollIntoViewIfNeeded();
    const box = await action.boundingBox();
    assert.ok(box && box.x >= -1 && box.x + box.width <= page.viewportSize().width + 1,
      "Основное действие выходит за горизонтальные границы экрана");
    await action.click({ trial: true });
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    "Страница прокручивается по горизонтали");
  assert.deepEqual(errors, [], "Необработанные ошибки Chromium");
}

test("Граничные данные в кабинетах команды", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const section of sections) {
    for (const width of [360, 1440]) {
      for (const fixture of ["пустой ответ", "без необязательных полей", "длинный текст"]) {
        await t.test(`${section.role} · ${width}px · ${fixture}`, async (scenario) => {
          const empty = fixture === "пустой ответ";
          const long = fixture === "длинный текст";
          const view = await openWorkspace(scenario, browser, section, width, empty ? {} : section.fixture(long));
          let action;
          if (empty) {
            await view.content.getByText(section.emptyText, { exact: true }).waitFor();
          } else {
            action = await section.open(view.content, long);
            if (long) await view.content.getByText(longText, { exact: true }).first().waitFor();
          }
          await checkWorkspace(view, action);
        });
      }
    }
  }
  await t.test("Испорченная локальная фикстура обнаруживается", async (scenario) => {
    const workspace = sections[0].fixture(false);
    workspace.students[0].studentName = "undefined";
    const view = await openWorkspace(scenario, browser, sections[0], 360, workspace);
    await view.content.getByRole("heading", { name: "undefined", exact: true }).waitFor();
    await assert.rejects(() => checkWorkspace(view), /Видно техническое значение/);
  });
});
