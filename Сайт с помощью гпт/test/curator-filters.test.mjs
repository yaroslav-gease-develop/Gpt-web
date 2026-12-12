import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../script.js", import.meta.url), "utf8");
const filterFunctions = source.slice(source.indexOf("function getFilterValue("), source.indexOf("function renderCuratorHomeworkReviewArea("));
const first = { teacherId: 9011, teacherName: "Анна Петрова", courseId: 9101, courseTitle: "Математика" };
const second = { ...first, teacherId: 9012, courseId: 9102 };
const legacy = { ...first, teacherId: null, courseId: null };
const rows = [first, second, legacy];

function setup() {
  const context = createContext({ staffFilters: {}, escapeHtml: String });
  runInContext(filterFunctions, context);
  const { renderCuratorFilters, setFilterValue, applyCuratorFilters } = context;
  const html = renderCuratorFilters("homework", rows);
  const options = (field) => {
    const select = html.match(new RegExp(`data-staff-filter="${field}">([\\s\\S]*?)</select>`))[1];
    return [...select.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)]
      .map(([, value, label]) => ({ value, label }));
  };

  return { options, setFilterValue, applyCuratorFilters };
}

test("same names and titles produce distinct human-readable options", () => {
  const { options } = setup();
  for (const field of ["teacher", "course"]) {
    const choices = options(field);
    assert.equal(choices.length, 4);
    assert.equal(new Set(choices.map(({ label }) => label)).size, 4);
    assert.doesNotMatch(choices.map(({ label }) => label).join(" "), /9[01]1[12]/);
    assert.equal(new Set(choices.map(({ value }) => value)).size, 4);
  }
});

test("lists and counters apply the same single, combined, and reset filters", () => {
  const { options, setFilterValue, applyCuratorFilters } = setup();
  const [, teacher1, teacher2, noTeacher] = options("teacher");
  const [, course1, course2] = options("course");
  assert.ok(teacher1 && teacher2 && noTeacher && course1 && course2);
  const stats = rows.map((row, index) => ({ ...row, checkedTotal: [3, 7, 2][index] }));

  for (const [teacher, course, expected] of [
    [teacher1.value, "", [0]], ["", course2.value, [1]],
    [teacher2.value, course2.value, [1]], [teacher1.value, course2.value, []],
    [noTeacher.value, "", [2]], [noTeacher.value, course1.value, []], ["", "", [0, 1, 2]],
  ]) {
    setFilterValue("homework", "teacher", teacher);
    setFilterValue("homework", "course", course);
    assert.deepEqual(Array.from(applyCuratorFilters("homework", rows)), expected.map((i) => rows[i]));
    assert.deepEqual(Array.from(applyCuratorFilters("homework", stats)), expected.map((i) => stats[i]));
  }
});

test("changing a curator filter clears the selected lesson and preserves the homework tab", () => {
  const start = source.indexOf('document.addEventListener("change", (event) => {\n  const filter = event.target.closest("[data-staff-filter]")');
  const listener = source.slice(start, source.indexOf("\n});", start) + 4);
  let handler;
  const filterChanges = [];
  const resets = [];
  const context = createContext({
    document: { addEventListener: (event, callback) => { handler = callback; } },
    getStaffDrilldown: () => ({ courseId: "9101", lessonKey: "lesson-1", mode: "reviews" }),
    setFilterValue: (...args) => filterChanges.push(args),
    resetStaffDrilldown: (scope, state) => resets.push({ scope, ...state }),
  });
  runInContext(listener, context);
  const filter = {
    value: "id:9102",
    dataset: { staffFilter: "course" },
    closest: () => ({ dataset: { staffFilterScope: "homework" } }),
  };

  handler({ target: { closest: () => filter } });

  assert.deepEqual(filterChanges, [["homework", "course", "id:9102"]]);
  assert.deepEqual(resets, [{ scope: "homework", mode: "reviews" }]);
});
