import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const course = { courseSlug: "math", courseTitle: "Математика", isOwned: true, enrollmentStatus: "Active" };
const account = {
  student: { studentId: 901, name: "Ученик QA" },
  account: { authToken: "fixture-only" },
  courses: [course],
};
const longTitle = "ДлинноеНазваниеДомашнегоЗадания".repeat(9);
const fixtures = [
  { homeworkTitle: longTitle },
  { homeworkTitle: "После полуночи", homeworkDueAt: "2026-03-08T21:00:00Z" },
  { homeworkTitle: "Прошедший срок", homeworkDueAt: "2026-03-08T20:00:00Z" },
  { homeworkTitle: "На проверке", homeworkStatus: "Submitted", submittedHomeworkUrl: "https://drive.google.com/file/d/fixture/view" },
  { homeworkTitle: "Исправление", homeworkStatus: "Checked", homeworkScore: 3, correctionId: 9, correctionStatus: "Required" },
  { homeworkTitle: "Оценённая работа", homeworkStatus: "Checked", homeworkScore: 8 },
  { homeworkTitle: "Некорректная дата", homeworkDueAt: "invalid-date" },
  { homeworkTitle: "Шаблон без назначения", homeworkAssignmentId: null, homeworkTemplateId: 8 },
].map((fixture, index) => ({
  lessonId: index + 1, lessonNumber: index + 1, lessonTitle: `Урок ${index + 1}`,
  homeworkAssignmentId: index + 1, ...fixture,
}));
const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };

test("student homework deadlines, actions and wrapping", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());

  const viewports = ["", "theme-deep-graphite"].flatMap((theme) =>
    [320, 390, 768, 1440].map((width) => ({ width, theme, scale: 1 })),
  );
  // Model a 640px window at 200% zoom using the equivalent CSS viewport and scale.
  viewports.push({ width: 320, theme: "theme-deep-graphite", scale: 2 });
  for (const { width, theme, scale } of viewports) {
    await t.test(`${width}px ${theme || "default"}, scale ${scale}`, async (t) => {
      const page = await browser.newPage({
        viewport: { width, height: scale === 2 ? 450 : 900 },
        deviceScaleFactor: scale,
        timezoneId: "Europe/Moscow",
      });
      t.after(() => page.close());
      page.setDefaultTimeout(4000);
      await page.clock.setFixedTime(new Date("2026-03-08T20:59:00Z"));
      await page.addInitScript((session) => localStorage.setItem("tutor-current-account", JSON.stringify(session)), account);
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (Object.hasOwn(files, url.pathname)) {
          return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
        }
        if (url.pathname === "/api/account") return route.fulfill({ json: account });
        if (url.pathname === "/api/courses/math/lessons") {
          return route.fulfill({ json: { course, lessons: fixtures } });
        }
        if (url.pathname.startsWith("/api/") && route.request().method() === "GET") return route.fulfill({ json: { items: [] } });
        return route.abort();
      });

      await page.goto(`${origin}/#course-math`);
      const homeworkTab = page.locator('[data-course-view="homework"]');
      await homeworkTab.click();
      const list = page.locator("#homework-list");
      const card = (title) => list.locator("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
      await card(longTitle).waitFor();
      if (theme) await page.evaluate((theme) => setSiteThemeAttribute(theme), theme);
      assert.equal(await page.locator("body").getAttribute("data-site-theme"), theme || null);
      assert.equal(await card(longTitle).getByText("Срок не указан", { exact: true }).count(), 1);
      assert.match(await card("После полуночи").textContent(), /Сдать до 9 марта.*00:00/);
      assert.match(await card("Прошедший срок").textContent(), /Срок истёк: 8 марта.*23:00/);
      assert.match(await card("Некорректная дата").textContent(), /Срок не удалось определить/);

      for (const [title, status, action] of [
        [longTitle, "Не сдано", "Сдать ДЗ"],
        ["На проверке", "ДЗ на проверке", "Открыть отправленную работу"],
        ["Исправление", "Нужна работа над ошибками", "Открыть работу над ошибками"],
        ["Оценённая работа", "Проверено", "Посмотреть оценку"],
        ["Шаблон без назначения", "Не назначено", "Открыть задание"],
      ]) {
        const item = card(title);
        await item.scrollIntoViewIfNeeded();
        assert.equal(await item.getByText(status, { exact: true }).isVisible(), true);
        assert.equal(await item.getByRole("button").count(), 1);
        assert.equal(await item.getByRole("button", { name: action, exact: true }).isEnabled(), true);
      }
      assert.match(await card("Оценённая работа").textContent(), /Последняя оценка: 8 \/ 10 баллов/);
      const overflow = await list.locator("article").evaluateAll((cards) =>
        cards.flatMap((card) => Array.from(card.querySelectorAll("h3, button, .resource-chip"))
          .filter((element) => element.scrollWidth > element.clientWidth + 1)
          .map((element) => [element.tagName, element.textContent.trim().slice(0, 40), element.scrollWidth, element.clientWidth])),
      );
      assert.deepEqual(overflow, []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

      await card(longTitle).getByRole("button", { name: "Сдать ДЗ" }).click();
      const dialog = page.locator("#homework-modal");
      assert.equal(await dialog.getByText("Срок не указан", { exact: true }).isVisible(), true);
      assert.equal(await dialog.locator("[data-homework-submit-form] button[type=submit]").isEnabled(), true);
      await dialog.locator("[data-close-homework]").first().click();

      await card("На проверке").getByRole("button", { name: "Открыть отправленную работу" }).click();
      assert.equal(await dialog.locator("button[type=submit]:enabled").count(), 0);
      await dialog.locator("[data-close-homework]").first().click();

      await page.clock.setFixedTime(new Date("2026-03-08T21:00:00Z"));
      await page.locator('[data-course-view="lessons"]').click();
      await homeworkTab.click();
      assert.match(await card("После полуночи").textContent(), /Срок истёк: 9 марта.*00:00/);
    });
  }
});
