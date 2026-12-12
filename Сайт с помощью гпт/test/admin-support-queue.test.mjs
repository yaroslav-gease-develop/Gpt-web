import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../script.js", import.meta.url), "utf8");
const supportOptions = source.slice(source.indexOf("const adminSupportGroups ="), source.indexOf("function renderAdminEnrollmentStatusOptions("));
const supportRendering = source.slice(source.indexOf("function renderAdminSupportForm("), source.indexOf("function renderAdminFilters("));
const start = source.lastIndexOf('document.addEventListener("click"', source.indexOf("const supportGroupButton"));
const listener = source.slice(start, source.indexOf("\n});", start) + 4);
const requests = [
  { status: "New", supportRequestId: 2, topic: "Новое", createdAt: "2025-01-10T09:00:00Z" },
  { status: "Resolved", supportRequestId: 3, topic: "Старый архив", createdAt: "2025-01-05T09:00:00Z" },
  { status: "New", supportRequestId: 1, topic: "Старое", createdAt: "2025-01-01T09:00:00Z", messageText: "<b>Длинный текст</b>\nВторая строка" },
  { status: "In_Progress", supportRequestId: 4, topic: "Взятое", createdAt: null },
  { status: "Resolved", supportRequestId: 5, topic: "Свежий архив", createdAt: "2025-01-06T09:00:00Z" },
];

function setup(items = structuredClone(requests)) {
  let selected = "";
  let click;
  const context = createContext({
    Date: class extends Date { static now() { return Date.parse("2025-01-10T10:00:00Z"); } },
    getStaffItems: () => items,
    getFilterValue: () => selected,
    setFilterValue: (page, filter, value) => {
      assert.equal(page, "support");
      assert.equal(filter, "status");
      selected = value;
    },
    formatNumber: String,
    formatStreamDate: String,
    escapeHtml: (text) => String(text).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    renderAdminMetrics: () => "",
    renderStaffEmpty: (text) => `<p>${text}</p>`,
    document: { addEventListener: (_name, callback) => { click = callback; } },
  });
  runInContext(supportOptions + supportRendering + listener, context);
  return { render: context.renderAdminSupportRequests, click: (event) => click(event) };
}

function panel(html, status) {
  return html.match(new RegExp(`data-admin-support-panel="${status}"[^>]*>[\\s\\S]*?</article>\\s*</div>|data-admin-support-panel="${status}"[^>]*>[\\s\\S]*?</div>`))?.[0];
}

test("the three counts and membership refresh from the same records", () => {
  const items = structuredClone(requests);
  const { render } = setup(items);
  let html = render();
  assert.match(html, /<span>Новые<\/span><span>2<\/span>/);
  assert.match(html, /<span>В работе<\/span><span>1<\/span>/);
  assert.match(html, /<span>Архив<\/span><span>2<\/span>/);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map(([, title]) => title),
    ["Старое", "Новое", "Взятое", "Свежий архив", "Старый архив"]);
  assert.match(html, /9 дн назад/);
  assert.match(html, /1 ч назад/);
  assert.match(html, /Дата неизвестна/);
  assert.match(html, /<p class="admin-support-message">&lt;b&gt;Длинный текст&lt;\/b&gt;\nВторая строка<\/p>/);

  items.find(({ supportRequestId }) => supportRequestId === 1).status = "In_Progress";
  html = render();
  assert.match(html, /<span>Новые<\/span><span>1<\/span>/);
  assert.match(html, /<span>В работе<\/span><span>2<\/span>/);
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map(([, title]) => title),
    ["Новое", "Старое", "Взятое", "Свежий архив", "Старый архив"]);
  assert.equal((html.match(/data-support-request-id="1"/g) || []).length, 1);
});

test("each status has its own empty message and switching keeps the existing panels", () => {
  const { render, click } = setup([]);
  const html = render();
  for (const [status, text] of [
    ["New", "Новых обращений пока нет."],
    ["In_Progress", "Сейчас нет обращений в работе."],
    ["Resolved", "Архив обращений пока пуст."],
  ]) {
    assert.ok(panel(html, status)?.includes(text));
  }
  const panels = ["New", "In_Progress", "Resolved"].map((status) => ({
    dataset: { adminSupportPanel: status },
    hidden: status !== "New",
  }));
  const buttons = panels.map(({ dataset }) => ({
    dataset: { adminSupportGroup: dataset.adminSupportPanel },
    classList: { toggle() {} },
    setAttribute(_attribute, pressed) { this.pressed = pressed; },
    closest: () => queue,
  }));
  const queue = { querySelectorAll: (selector) => selector.includes("panel") ? panels : buttons };
  click({ target: { closest: (selector) => selector === "[data-admin-support-group]" ? buttons[1] : null } });
  assert.deepEqual(panels.map(({ hidden }) => hidden), [true, false, true]);
  assert.deepEqual(buttons.map(({ pressed }) => pressed), ["false", "true", "false"]);
  assert.match(render(), /data-admin-support-group="In_Progress" aria-pressed="true"/);
});
