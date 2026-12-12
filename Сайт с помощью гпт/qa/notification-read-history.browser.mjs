import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "http://127.0.0.1:8765";
const files = { "/": "index.html", "/script.js": "script.js", "/styles.css": "styles.css" };
const student = { student: { studentId: 1, studentName: "Тестовый ученик" }, account: { login: "student-fixture", authToken: "fixture-only" } };
const staff = { staff: { staffId: 1, curatorId: 1, role: "Curator", name: "Тестовый куратор", authToken: "fixture-only" } };

test("the notification panel keeps a bounded read history per profile", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--disable-dev-shm-usage"] });
  t.after(() => browser.close());

  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const badge = page.locator(".notification-button span");
  const button = page.getByRole("button", { name: "Уведомления", exact: true });
  const panel = page.locator("#notification-panel");
  const studentKey = "tutor-notifications-seen:student:1";
  const staffKey = "tutor-notifications-seen:staff:Curator:1";
  let ids = ["A", "B"];

  await page.addInitScript(({ student, staff }) => {
    if (location.hash.startsWith("#staff-")) {
      localStorage.setItem("tutor-current-staff", JSON.stringify(staff));
    } else {
      localStorage.setItem("tutor-current-account", JSON.stringify(student));
    }
  }, { student, staff });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (Object.hasOwn(files, url.pathname)) {
      return route.fulfill({ path: fileURLToPath(new URL(`../${files[url.pathname]}`, import.meta.url)) });
    }
    const notifications = ids.map((id) => ({ notificationId: id, title: `Заголовок ${id}`, text: "Тестовое сообщение" }));
    if (url.pathname === "/api/account") return route.fulfill({ json: { ...student, notifications } });
    if (url.pathname === "/api/staff/me") return route.fulfill({ json: staff });
    if (url.pathname === "/api/staff/workspace") return route.fulfill({ json: { ...staff, notifications } });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
    return route.abort();
  });

  await page.goto(`${origin}/#home`);
  const readIds = (key) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
  const setIds = (key, ids) => page.evaluate(({ key, ids }) => localStorage.setItem(key, JSON.stringify(ids)), { key, ids });
  const count = async (expected) => {
    await badge.filter({ hasText: new RegExp(`^${expected}$`) }).waitFor();
    assert.equal(await badge.textContent(), String(expected));
  };
  const toggle = () => button.click();
  const refresh = async (items, method = "loadAccount") => {
    ids = items;
    assert.ok(await page.evaluate((name) => window[name](), method));
  };

  await count(2);
  await setIds(studentKey, ["Legacy"]);
  await toggle();
  await count(0);
  await refresh(["B", "C"]);
  await toggle();
  await refresh(["A", "B", "C"]);
  assert.equal(await badge.textContent(), "0", "A must stay read after leaving the visible window");
  await refresh(["D", "C", "B"]);
  await count(1);
  await refresh(["B", "D", "C"]);
  await count(1);
  await toggle();
  await count(0);
  await toggle();
  await page.reload();
  await count(0);
  assert.deepEqual(new Set(await readIds(studentKey)), new Set(["Legacy", "A", "B", "C", "D"]));

  const longHistory = Array.from({ length: 256 }, (_, index) => `prior-${index}`);
  await setIds(studentKey, longHistory);
  await refresh(["E", "F", "G", "H", "I", "J", "K", "L", "M"]);
  await count(8);
  await toggle();
  assert.equal(await panel.locator("[data-notification-id]").count(), 8);
  const bounded = await readIds(studentKey);
  assert.equal(bounded.length, 256);
  assert.equal(bounded.includes("prior-0"), false);
  assert.equal(bounded.includes("M"), false);
  assert.equal(bounded.includes("L"), true);
  assert.ok(bounded.every((id) => /^[a-z0-9-]+$/i.test(id)));
  await refresh([]);
  await panel.getByText("Уведомлений нет", { exact: true }).waitFor();
  assert.deepEqual(await readIds(studentKey), bounded);

  ids = ["E", "F"];
  await page.goto(`${origin}/?staff-fixture#staff-dashboard`);
  await count(2);
  await toggle();
  await count(0);
  assert.deepEqual(await readIds(staffKey), ["E", "F"]);
  assert.deepEqual(await readIds(studentKey), bounded);
  await toggle();

  await page.evaluate(() => {
    const { getItem, setItem } = Storage.prototype;
    const isNotificationKey = (key) => key.startsWith("tutor-notifications-seen:");
    Storage.prototype.getItem = function (key) {
      if (isNotificationKey(key)) throw new DOMException("Blocked in fixture", "SecurityError");
      return getItem.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (isNotificationKey(key)) throw new DOMException("Blocked in fixture", "SecurityError");
      return setItem.call(this, key, value);
    };
  });
  await refresh(["N"], "loadStaffWorkspace");
  await count(1);
  await toggle();
  await count(0);
  await refresh([], "loadStaffWorkspace");
  await panel.getByText("Уведомлений нет", { exact: true }).waitFor();
});
