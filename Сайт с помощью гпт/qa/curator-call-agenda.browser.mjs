import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const staff = { staff: { staffId: 1, curatorId: 1, role: "Curator", name: "Тестовый куратор", authToken: "fixture-only" } };
const students = [
  { studentId: 1, studentName: "Первый ученик" },
  { studentId: 2, studentName: "Второй ученик" },
];
const longTitle = "ДлинноеНазвание".repeat(12);
const calls = [
  { callId: 1, callTitle: "Завтрашний после полуночи", startsAt: "2026-03-08T21:15:00Z", status: "Planned" },
  { callId: 2, callTitle: longTitle, startsAt: "2026-03-08T20:45:00Z", status: "Planned", students },
  { callId: 3, callTitle: "Просроченный", startsAt: "2026-03-08T18:00:00Z", status: "Planned" },
  { callId: 4, callTitle: "Завершённый", startsAt: "2026-03-08T20:05:00Z", status: "Done" },
  { callId: 5, callTitle: "Отменённый", startsAt: "2026-03-08T20:10:00Z", status: "Cancelled" },
  { callId: 6, callTitle: "Без даты", startsAt: null, status: "Planned" },
  { callId: 7, callTitle: "Послезавтра", startsAt: "2026-03-10T09:00:00Z", status: "Planned" },
  { callId: 8, callTitle: "Завтрашний днём", startsAt: "2026-03-09T12:00:00Z", status: "Planned" },
];
const filePaths = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };

test("curator call agenda on mobile and desktop", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-gpu", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());

  for (const width of [320, 390, 768, 1440]) {
    await t.test(`${width}px`, async (viewportTest) => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: "Europe/Moscow" });
      viewportTest.after(() => page.close());
      page.setDefaultTimeout(2200);
      let workspaceCalls = calls;
      await page.clock.setFixedTime(new Date("2026-03-08T20:00:00Z"));
      await page.addInitScript((session) => localStorage.setItem("tutor-current-staff", JSON.stringify(session)), staff);
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (Object.hasOwn(filePaths, url.pathname)) {
          return route.fulfill({ path: fileURLToPath(new URL(`../${filePaths[url.pathname]}`, import.meta.url)) });
        }
        if (url.pathname === "/api/staff/me") return route.fulfill({ json: staff });
        if (url.pathname === "/api/staff/workspace") return route.fulfill({ json: { ...staff, students, calls: workspaceCalls } });
        if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
        return route.abort();
      });

      await page.goto(`${origin}/#staff-calls`);
      await page.getByText(longTitle, { exact: true }).waitFor();
      const agenda = page.locator(".curator-call-agenda");
      const next = agenda.getByRole("region", { name: "Ближайший созвон" });
      assert.equal(await next.getByText(longTitle, { exact: true }).count(), 1);
      assert.equal(await agenda.getByText(longTitle, { exact: true }).count(), 1);
      assert.match(await next.innerText(), /Первый ученик · Второй ученик/);
      assert.equal(await next.getByRole("button", { name: "Ссылка не указана" }).isDisabled(), true);
      assert.match(await agenda.innerText(), /Europe\/Moscow/);
      assert.match(await agenda.getByRole("region", { name: "Сегодня" }).innerText(), /Других созвонов на сегодня нет/);
      const future = agenda.getByRole("region", { name: "Дальше" });
      assert.match(await future.textContent(), /9 марта[\s\S]*Завтрашний после полуночи[\s\S]*Завтрашний днём[\s\S]*10 марта[\s\S]*Послезавтра/);
      assert.equal(await agenda.getByText("Просроченный", { exact: true }).isVisible(), true);
      assert.equal(await agenda.getByText("Без даты", { exact: true }).isVisible(), true);
      const history = agenda.locator("details").filter({ has: page.getByText("История созвонов", { exact: true }) });
      await history.locator("summary").first().click();
      assert.equal(await history.getByText("Завершённый", { exact: true }).isVisible(), true);
      assert.equal(await history.getByText("Отменённый", { exact: true }).isVisible(), true);

      await next.getByText("Редактировать созвон", { exact: true }).click();
      assert.equal(await next.getByRole("textbox", { name: "Название" }).inputValue(), longTitle);
      assert.equal(await next.locator('[name="startsAt"]').inputValue(), "2026-03-08T23:45");
      assert.equal(await next.getByRole("button", { name: "Сохранить созвон" }).isVisible(), true);
      assert.ok(await next.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      workspaceCalls = [];
      await page.reload();
      await agenda.getByText("Созвонов пока нет. Создайте первый созвон с учениками выше.", { exact: true }).waitFor();
      assert.equal(await agenda.getByRole("region", { name: "Ближайший созвон" }).count(), 0);
    });
  }
});
