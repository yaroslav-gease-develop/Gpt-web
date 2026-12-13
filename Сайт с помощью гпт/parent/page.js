const byId = id => document.getElementById(id);
const signin = byId("signin");
const child = byId("child");
const feedback = byId("feedback");
const loginError = byId("login-error");
const logout = byId("logout");
const family = byId("family");
const help = byId("help");
const coursesTitle = byId("courses-title");
const openHelp = () => help.showModal();
let requestVersion = 0;

const request = (path, options) => fetch("/api/parent/" + path, { cache: "no-store", ...options });
const childName = data => [data.firstName, data.lastName].filter(Boolean).join(" ");
const childLabel = data => data.grade ? childName(data) + " · " + data.grade + " класс" : childName(data);

function clearProfile() {
  byId("profile").hidden = true;
  byId("profile").replaceChildren();
  byId("current").textContent = "";
  byId("action").replaceChildren();
}

function createActionButton(text, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.addEventListener("click", action);
  return button;
}

function showStatus(message, actionText, action) {
  feedback.hidden = false;
  feedback.textContent = message;
  byId("action").replaceChildren();
  if (action) byId("action").append(createActionButton(actionText, action));
}

function showLogin(message = "", focus = false) {
  ++requestVersion;
  clearProfile();
  family.hidden = true;
  logout.hidden = true;
  byId("entry").hidden = false;
  if (help.open) help.close();
  loginError.textContent = message;
  loginError.hidden = !message;
  if (focus) byId("login").focus();
}

function showFamily(focus) {
  byId("entry").hidden = true;
  family.hidden = false;
  logout.hidden = false;
  if (focus) byId("family-title").focus();
}

async function loadChild(id) {
  const version = ++requestVersion;
  clearProfile();
  if (!id) {
    showStatus("Выберите ребёнка, чтобы открыть профиль.");
    return;
  }
  showStatus("Загружаем профиль ребёнка…");
  try {
    const response = await request("children/" + encodeURIComponent(id));
    if (version !== requestVersion) return;
    if (response.status === 401) {
      showLogin("Сеанс завершён. Войдите снова.", true);
      return;
    }
    if (response.status === 404) {
      showStatus("Связь с этим профилем недоступна.", "Написать администратору", openHelp);
      return;
    }
    if (!response.ok) throw new Error("Profile unavailable");
    const { child: profile } = await response.json();
    if (version !== requestVersion) return;
    byId("current").textContent = childLabel(profile);
    feedback.hidden = true;
    const label = document.createElement("p");
    label.textContent = "Выбран профиль: " + childLabel(profile) + ".";
    byId("profile").replaceChildren(label, createActionButton("Написать администратору", openHelp));
    byId("profile").hidden = false;
  } catch {
    if (version !== requestVersion) return;
    showStatus("Не удалось загрузить профиль ребёнка.", "Повторить", () => {
      coursesTitle.focus();
      void loadChild(id);
    });
  }
}

async function loadFamily({ focus = false } = {}) {
  const version = ++requestVersion;
  clearProfile();
  byId("select-label").hidden = true;
  child.replaceChildren();
  if (focus) {
    showFamily(true);
    showStatus("Загружаем семейные профили…");
  }
  try {
    const response = await request("children");
    if (version !== requestVersion) return;
    if (response.status === 401) {
      showLogin(focus ? "Сеанс завершён. Войдите снова." : "", focus);
      return;
    }
    if (!response.ok) throw new Error("Family unavailable");
    const { children } = await response.json();
    if (version !== requestVersion) return;
    showFamily(false);
    if (!children.length) {
      showStatus("Семейной связи нет. Данные ребёнка недоступны.", "Написать администратору", openHelp);
      return;
    }
    if (children.length === 1) {
      await loadChild(children[0].id);
      return;
    }
    const labelCounts = new Map();
    for (const profile of children) {
      const label = childLabel(profile);
      labelCounts.set(label, 1 + (labelCounts.get(label) ?? 0));
    }
    const positions = new Map();
    child.append(new Option("Выберите ребёнка", ""));
    for (const profile of children) {
      const label = childLabel(profile);
      const position = 1 + (positions.get(label) ?? 0);
      positions.set(label, position);
      const option = labelCounts.get(label) > 1 ? label + " · профиль " + position : label;
      child.append(new Option(option, profile.id));
    }
    byId("select-label").hidden = false;
    showStatus("Выберите ребёнка, чтобы открыть профиль.");
  } catch {
    if (version !== requestVersion) return;
    if (!focus) {
      showLogin("Кабинет временно недоступен. Попробуйте ещё раз.");
      return;
    }
    showStatus("Не удалось загрузить семейные профили.", "Повторить", () => loadFamily({ focus: true }));
  }
}

signin.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = signin.querySelector("button");
  if (submit.getAttribute("aria-disabled") === "true") return;
  ++requestVersion;
  loginError.hidden = true;
  submit.setAttribute("aria-disabled", "true");
  try {
    const response = await request("session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: byId("login").value, password: byId("password").value }),
    });
    byId("password").value = "";
    if (!response.ok) {
      const message = (await response.json()).message;
      showLogin(message || "Не удалось войти. Попробуйте ещё раз.", true);
      return;
    }
    await loadFamily({ focus: true });
  } catch {
    byId("password").value = "";
    showLogin("Не удалось войти. Попробуйте ещё раз.", true);
  } finally {
    submit.removeAttribute("aria-disabled");
  }
});

child.addEventListener("change", () => loadChild(child.value));

logout.addEventListener("click", async () => {
  if (logout.getAttribute("aria-disabled") === "true") return;
  logout.setAttribute("aria-disabled", "true");
  ++requestVersion;
  clearProfile();
  try {
    const response = await request("session", { method: "DELETE" });
    if (!response.ok) throw new Error("Logout unavailable");
    showLogin("", true);
  } catch {
    showStatus("Не удалось завершить сеанс. Повторите выход.");
  } finally {
    logout.removeAttribute("aria-disabled");
  }
});

loadFamily();
