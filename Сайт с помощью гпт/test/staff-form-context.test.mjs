import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const script = readFileSync(new URL("../script.js", import.meta.url), "utf8");
const callsUrl = "/api/staff/calls";
const successMessage = "Созвон сохранён.";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const saves = [];
  const refreshes = [];
  const statuses = [];
  const renders = [];
  let session = "fixture-a";
  const formStatus = { textContent: "" };
  const submitButton = { disabled: false };
  const form = {
    isConnected: true,
    querySelector: selector => selector === ".staff-form-status" ? formStatus : submitButton,
  };
  const context = createContext({
    currentStaffPage: "calls",
    staffWorkspaceRequest: null,
    staffShopLoadError: "",
    latestStaffWorkspace: null,
    hasAuthenticatedStaff: () => Boolean(session),
    shopActionSession: () => session,
    ensureStaffShell() {},
    reconcileStaffSession() {},
    showSessionNotice() {},
    updateStaffWorkspaceHeader() {},
    renderGlobalNotifications() {},
    setStaffWorkspaceStatus: (message, type) => statuses.push({ message, type }),
    renderStaffPage: page => {
      renders.push(page);
      form.isConnected = false;
    },
    fetchSessionData: () => {
      const refresh = deferred();
      refreshes.push(refresh);
      return refresh.promise;
    },
    apiFetch: (url, options) => {
      assert.equal(url, callsUrl);
      assert.equal(options.method, "POST");
      assert.equal(JSON.parse(options.body).title, "Тестовый созвон");
      const save = deferred();
      saves.push(save);
      return save.promise;
    },
  });
  runInContext(
    script.slice(script.indexOf("async function loadStaffWorkspace("), script.indexOf("function getStaffContent("))
      + script.slice(script.indexOf("function setInlineFormStatus("), script.indexOf("async function submitStaffLogin(")),
    context,
  );

  return {
    context, saves, refreshes, statuses, renders, form, formStatus, submitButton,
    submit: () => context.submitStaffJsonForm(form, callsUrl, successMessage, () => ({ title: "Тестовый созвон" })),
    switchAccount: () => { session = "fixture-b"; },
  };
}

function complete(save, ok = true) {
  save.resolve({ ok, json: async () => ok ? { callId: 1 } : { message: "Попробуйте снова." } });
}

test("late save success cannot refresh a different staff session", async () => {
  const state = fixture();
  const submitted = state.submit();
  state.switchAccount();
  state.form.isConnected = false;
  complete(state.saves[0]);
  const result = await Promise.race([submitted, new Promise(resolve => setImmediate(() => resolve("pending")))]);
  assert.equal(result, null);
  assert.deepEqual(state.statuses, []);
  assert.equal(state.refreshes.length, 0);
});

test("late save error cannot write to a different staff session", async () => {
  const state = fixture();
  const submitted = state.submit();
  state.switchAccount();
  state.form.isConnected = false;
  complete(state.saves[0], false);
  assert.equal(await submitted, null);
  assert.deepEqual(state.statuses, []);
  assert.equal(state.refreshes.length, 0);
});

test("leaving the screen during a save refresh preserves the replacement form", async () => {
  const state = fixture();
  const submitted = state.submit();
  complete(state.saves[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.refreshes.length, 1);
  state.context.currentStaffPage = "lessons";
  state.form.isConnected = false;
  state.refreshes[0].resolve({ curatorCalls: [{ callId: 1 }] });
  await submitted;
  assert.deepEqual(state.renders, []);
  assert.deepEqual(state.statuses, []);
});

test("normal error allows retry and a successful retry displays confirmation once", async () => {
  const state = fixture();
  const first = state.submit();
  assert.equal(state.submitButton.disabled, true);
  complete(state.saves[0], false);
  await first;
  assert.equal(state.formStatus.textContent, "Попробуйте снова.");
  assert.equal(state.submitButton.disabled, false);

  const retry = state.submit();
  complete(state.saves[1]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.refreshes.length, 1);
  state.refreshes[0].resolve({ curatorCalls: [{ callId: 1 }] });
  assert.equal((await retry).callId, 1);
  assert.deepEqual(state.renders, ["calls"]);
  assert.equal(state.statuses.filter(status => status.type === "success").length, 1);
  assert.equal(state.statuses.at(-1).message, successMessage);
});
