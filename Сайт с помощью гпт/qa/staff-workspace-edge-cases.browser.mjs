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
      await content.locator("summary").filter({ hasText: "Тестовый ученик" }).click();
      if (!long) await content.getByText("Контакты не указаны", { exact: false }).waitFor();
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

async function openWorkspace(t, browser, section, width, workspace, { post } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: width === 720 ? 2 : 1, serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const session = { staff: { staffId: 1, role: section.role, name: "Сотрудник QA", authToken: "fixture-only" } };
  await page.addInitScript((staff) => localStorage.setItem("tutor-current-staff", JSON.stringify(staff)), session);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (route.request().method() === "POST" && post) return post(route, url);
    if (route.request().method() !== "GET") return route.abort();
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
    await view.content.getByText("undefined", { exact: true }).waitFor();
    await assert.rejects(() => checkWorkspace(view), /Видно техническое значение/);
  });
});

test("Поиск, неоднозначные тёзки и черновики в списке учеников", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  const roster = [
    { studentId: 1, studentName: "Анна Примерова", courseId: 7, courseTitle: "Алгебра", grade: "7", progressPercent: "0" },
    { studentId: 2, studentName: "Анна Примерова", courseId: 7, courseTitle: "Алгебра", grade: "8", progressPercent: null },
    { studentId: 1, studentName: "Анна Примерова", courseId: 8, courseTitle: "Алгебра", grade: "7", progressPercent: 24 },
    { studentId: 3, studentName: "Иван Примеров", courseId: 7, courseTitle: "Алгебра", grade: "7" },
    { studentId: 4, studentName: "Иван Примеров", courseId: 8, courseTitle: "Алгебра", grade: "7" },
  ];
  for (const role of ["Teacher", "Curator"]) {
    for (const width of [320, 390, 720, 768, 1440]) {
      await t.test(`${role} · ${width}px`, async (scenario) => {
        const students = roster.map((student) => ({ ...student }));
        if (role === "Curator") {
          students.push(
            { studentId: 99, studentName: "Только Куратор", courseId: 9, courseTitle: "Физика" },
            ...Array.from({ length: 95 }, (_, i) => ({
              studentId: 100 + i, studentName: i ? `Ученик ${i}` : longText, courseId: 9, courseTitle: "Физика",
            })),
          );
        }

        const writes = [];
        const view = await openWorkspace(scenario, browser, { role, route: "students" }, width, { students }, {
          async post(route, url) {
            if (url.pathname !== "/api/staff/students/2/comment") return route.abort();
            const payload = route.request().postDataJSON();
            writes.push(payload.commentText);
            if (writes.length === 1) return route.fulfill({ status: 500, json: { message: "Тестовая ошибка" } });
            students.find((student) => student.studentId === 2).lastComment = payload.commentText;
            return route.fulfill({ status: 201, json: { ok: true } });
          },
        });

        const { page, content } = view;
        const search = content.getByLabel("Поиск по имени");
        const count = content.locator("[data-staff-roster-count]");
        await search.waitFor();
        assert.equal(await content.getByText("Только Куратор", { exact: true }).count(), role === "Curator" ? 1 : 0);
        if (role === "Curator") assert.match(await count.textContent(), /Учеников: 100/);

        await search.fill("  Примерова   АННА  ");
        assert.match(await count.textContent(), /Учеников: 2 · Записей на курсах: 3/);
        const groups = content.getByRole("region", { name: "Алгебра" });
        assert.equal(await groups.count(), 2);
        assert.equal(await content.getByText("0%", { exact: true }).isVisible(), true);
        const summary = groups.first().locator("summary").filter({ hasText: "8 класс" });
        assert.equal(await summary.getByText("Нет данных", { exact: true }).isVisible(), true);
        assert.match(await summary.getAttribute("aria-label"), /Анна Примерова · 8 класс · Алгебра/);
        await summary.focus();
        await checkWorkspace(view, summary);
        assert.ok(await summary.evaluate((element) => getComputedStyle(element).outlineWidth === "3px"));
        await page.keyboard.press("Enter");
        const form = groups.first().locator("form[data-student-id='2']");
        const comment = form.getByLabel("Комментарий для команды");
        await comment.fill("Продолжить разбор");
        await page.keyboard.press("Escape");
        assert.ok(await summary.evaluate((element) => document.activeElement === element));
        await page.keyboard.press("Enter");
        assert.equal(await comment.inputValue(), "Продолжить разбор");
        await search.fill("Неизвестный ученик");
        await content.getByText("Никого не нашли.", { exact: false }).waitFor();
        await content.getByRole("button", { name: "Сбросить" }).click();
        assert.ok(await search.evaluate((element) => document.activeElement === element));

        const ambiguousRows = content.locator("[data-staff-roster-row]").filter({ hasText: "Иван Примеров" });
        assert.equal(await ambiguousRows.getByText("Уточните, о каком ученике идёт речь.").count(), 2);
        assert.equal(await ambiguousRows.locator("summary, form").count(), 0);
        assert.equal(await comment.inputValue(), "Продолжить разбор");
        await form.getByRole("button", { name: "Сохранить" }).click();
        await form.getByText("Тестовая ошибка").waitFor();
        assert.equal(await comment.inputValue(), "Продолжить разбор");
        await form.getByRole("button", { name: "Сохранить" }).click();
        await form.locator("..").locator("p > span").getByText("Продолжить разбор", { exact: true }).waitFor();
        assert.equal(await comment.inputValue(), "");
        assert.deepEqual(writes, ["Продолжить разбор", "Продолжить разбор"]);
        await checkWorkspace(view);
      });
    }
  }
});

test("Одноимённые группы различимы при поиске ученика в обеих", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  const students = [
    { studentId: 1, studentName: "Анна Примерова", courseId: 7, courseSlug: "algebra-monday", courseTitle: "Алгебра", grade: "7", progressPercent: 24 },
    { studentId: 1, studentName: "Анна Примерова", courseId: 8, courseSlug: "algebra-wednesday", courseTitle: "Алгебра", grade: "7", progressPercent: 24 },
  ];
  for (const role of ["Teacher", "Curator"]) {
    await t.test(role, async (scenario) => {
      const { content } = await openWorkspace(scenario, browser, { role, route: "students" }, 390, { students });
      await content.getByLabel("Поиск по имени").fill("Анна Примерова");

      const groups = content.locator("[data-staff-roster-group]:visible");
      assert.equal(await groups.count(), 2);
      assert.match(await content.locator("[data-staff-roster-count]").textContent(), /Учеников: 1 · Записей на курсах: 2/);

      const groupText = await groups.allInnerTexts();
      assert.notEqual(groupText[0], groupText[1], "Пользователь должен видеть, к какой группе относится каждая из двух одинаковых записей");
    });
  }
});
