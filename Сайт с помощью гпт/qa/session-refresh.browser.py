"""Run from the app directory with Python Playwright and local Chromium."""
import json
import os
import re
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright


class StaticHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def profile(role, version):
    person = {"login": f"fixture-{version}", "authToken": f"fixture-{role}-{version}"}
    if role == "Student":
        return {"account": person, "student": {"studentId": 1, "firstName": version}}
    return {"staff": {**person, "staffId": 1, "role": role, "name": version}}


class SessionRefresh(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app = Path(__file__).resolve().parents[1]
        cls.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(StaticHandler, directory=app)
        )
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.origin = f"http://127.0.0.1:{cls.server.server_port}"
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(
            executable_path=os.environ.get("CHROMIUM_PATH")
        )

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server_thread.join()
        cls.server.server_close()

    def open_session(self, role, respond, *, viewport=None, staff_login=None, workspace=None):
        context = self.browser.new_context(viewport=viewport)
        self.addCleanup(context.close)
        page = context.new_page()
        student = role == "Student"
        mode = "student" if student else "staff"
        storage = "tutor-current-account" if student else "tutor-current-staff"
        endpoint = "/api/account" if student else "/api/staff/me"
        initial = profile(role, "initial")
        refreshed = profile(role, "refreshed")
        page.add_init_script(
            f"localStorage.setItem({json.dumps(storage)}, {json.dumps(json.dumps(initial))})"
        )

        def fixture(route):
            path = urlparse(route.request.url).path
            if path == endpoint:
                respond(route, refreshed)
            elif path == "/api/staff/login" and staff_login is not None:
                staff_login(route)
            elif path == "/api/staff/workspace" and workspace is not None:
                workspace(route)
            else:
                route.fulfill(json={})

        page.route("**/api/**", fixture)
        page.route("**/*", lambda route: route.fallback() if route.request.url.startswith(self.origin + "/") else route.abort())
        page.goto(self.origin + "/#home", wait_until="domcontentloaded")
        notice = page.locator(f'[data-session-notice="{mode}"]')
        return page, notice, storage, initial, refreshed

    def assert_profile(self, page, storage, expected):
        self.assertEqual(page.evaluate("(key) => JSON.parse(localStorage.getItem(key))", storage), expected)

    def test_temporary_errors_preserve_all_roles_and_retry(self):
        for role in ("Student", "Admin", "Teacher", "Curator"):
            with self.subTest(role=role):
                failures = iter(("offline", 500, 502, 503, "json", "shape", 403))

                def respond(route, refreshed):
                    failure = next(failures, None)
                    if failure == "offline":
                        route.abort("internetdisconnected")
                    elif failure == "json":
                        route.fulfill(content_type="application/json", body="{")
                    elif failure == "shape":
                        route.fulfill(json={})
                    elif failure:
                        route.fulfill(status=failure, json={})
                    else:
                        route.fulfill(json=refreshed)

                page, notice, storage, initial, refreshed = self.open_session(role, respond)
                expect(notice).to_be_visible()
                for label in (
                    "Не удалось связаться",
                    "Не удалось обновить",
                    "Не удалось обновить",
                    "Не удалось обновить",
                    "некорректные данные",
                    "некорректные данные",
                    "отказал в доступе",
                ):
                    expect(notice.get_by_role("button")).to_be_enabled()
                    expect(notice.get_by_role("status")).to_contain_text(label)
                    self.assert_profile(page, storage, initial)
                    expect(notice.get_by_role("status")).to_contain_text("устаревшими")
                    with page.expect_request(lambda request: urlparse(request.url).path in ("/api/account", "/api/staff/me")):
                        notice.get_by_role("button").click()
                expect(notice).to_be_hidden()
                self.assert_profile(page, storage, refreshed)
                if role != "Student":
                    expect(page.locator(".app")).to_have_class(re.compile(f"is-staff-{role.lower()}"))
                    expect(page.locator('section[data-page="messages"]')).to_be_visible()

    def test_401_clears_the_current_session(self):
        for role in ("Student", "Admin", "Teacher", "Curator"):
            with self.subTest(role=role):
                page, _, storage, _, _ = self.open_session(
                    role, lambda route, _payload: route.fulfill(status=401, json={})
                )
                page.wait_for_function("(key) => localStorage.getItem(key) === null", arg=storage)
                if role == "Student":
                    expect(page.locator('section[data-page="home"]')).to_be_visible()
                    page.get_by_role("button", name="Профиль пользователя").click()
                    expect(page.locator("#login-form")).to_be_visible()
                    expect(page.locator("#staff-login-form")).to_be_hidden()

    def test_staff_expiry_opens_login_and_allows_sign_in_again(self):
        for role in ("Admin", "Teacher", "Curator"):
            for width in (390, 1440):
                with self.subTest(role=role, width=width):
                    signed_in = profile(role, "signed-in")

                    def login(route):
                        payload = route.request.post_data_json
                        if payload == {"role": role, "login": "fixture-login", "password": "fixture-password"}:
                            route.fulfill(json=signed_in)
                        else:
                            route.fulfill(status=400, json={"message": "Unexpected fixture credentials"})

                    page, notice, storage, _, _ = self.open_session(
                        role, lambda route, _payload: route.fulfill(status=401, json={}),
                        viewport={"width": width, "height": 900}, staff_login=login,
                    )
                    form = page.locator("#staff-login-form")
                    role_input = form.get_by_role("combobox", name="Роль")
                    login_input = form.get_by_label("Логин")
                    password_input = form.get_by_label("Пароль")
                    submit = form.get_by_role("button", name="Войти")
                    expect(form).to_be_visible()
                    status = page.locator("#staff-auth-status")
                    expect(status).to_contain_text("Сессия команды истекла")
                    expect(status).to_be_in_viewport()
                    expect(page.locator('section[data-page="messages"]')).to_be_hidden()
                    expect(page.locator(".app")).not_to_have_class(re.compile("is-staff-mode"))
                    expect(notice).to_be_hidden()
                    expect(page.locator('[data-session-notice="workspace"]')).to_be_hidden()
                    self.assert_profile(page, storage, None)
                    expect(role_input).to_have_value(role)
                    expect(role_input).to_be_focused()
                    page.keyboard.press("Tab")
                    expect(login_input).to_be_focused()
                    page.keyboard.type("fixture-login")
                    page.keyboard.press("Tab")
                    expect(password_input).to_be_focused()
                    page.keyboard.type("fixture-password")
                    page.keyboard.press("Tab")
                    expect(submit).to_be_focused()
                    page.keyboard.press("Enter")
                    expect(page.locator(".app")).to_have_class(re.compile(f"is-staff-{role.lower()}"))
                    expect(page.locator('section[data-page="messages"]')).to_be_visible()
                    expect(form).to_be_hidden()
                    self.assert_profile(page, storage, signed_in)
                    page.get_by_role("button", name="Профиль пользователя").click()
                    page.get_by_role("button", name="Выйти из кабинета команды").click()
                    expect(form).to_be_visible()
                    expect(status).to_contain_text("Вы вышли")
                    self.assert_profile(page, storage, None)

    def test_staff_workspace_expiry_opens_the_same_login(self):
        page, notice, storage, _, _ = self.open_session(
            "Teacher", lambda route, _payload: route.fulfill(json=profile("Teacher", "initial")),
            workspace=lambda route: route.fulfill(status=401, json={}),
        )
        expect(page.locator("#staff-login-form")).to_be_visible()
        expect(page.locator("#staff-auth-status")).to_contain_text("Сессия команды истекла")
        expect(notice).to_be_hidden()
        self.assert_profile(page, storage, None)

    def test_timeout_keeps_session(self):
        for role in ("Student", "Teacher"):
            with self.subTest(role=role):
                # Hold the profile response until the application's deadline cancels it.
                pending = []
                page, notice, storage, initial, _ = self.open_session(
                    role, lambda route, _payload: pending.append(route)
                )
                expect(notice.get_by_role("status")).to_contain_text("слишком долго", timeout=14000)
                self.assert_profile(page, storage, initial)
                self.assertTrue(pending)

    def test_superseded_profile_refresh_is_ignored(self):
        for role in ("Student", "Admin", "Teacher", "Curator"):
            with self.subTest(role=role):
                page, notice, storage, _, refreshed = self.open_session(
                    role, lambda route, payload: route.fulfill(json=payload)
                )
                page.wait_for_function(
                    "(arg) => localStorage.getItem(arg[0])?.includes(arg[1])",
                    arg=[storage, "fixture-refreshed"],
                )
                refresh = "loadAccount" if role == "Student" else "loadStaffMe"
                clear = "clearStoredAccount" if role == "Student" else "clearStoredStaff"
                save = "saveStoredAccount" if role == "Student" else "saveStoredStaff"
                page.wait_for_function(f"() => typeof {refresh} === 'function'")
                page.wait_for_function("(key) => !!localStorage.getItem(key)", arg=storage)
                endpoint = "/api/account" if role == "Student" else "/api/staff/me"
                page.evaluate("""() => {
                    let resolve;
                    window.deferredResponse = new Promise((done) => { resolve = done; });
                    window.resolveProfile = (status, data) => {
                        resolve(new Response(JSON.stringify(data), { status }));
                    };
                    window.realFetch = window.fetch;
                }""")
                page.evaluate("""(endpoint) => {
                    window.fetch = (url, options) => url === endpoint
                        ? window.deferredResponse : window.realFetch(url, options);
                }""", endpoint)
                page.evaluate(f"() => {{ window.pendingRefresh = {refresh}(); {clear}(); }}")
                page.evaluate("(profile) => window.resolveProfile(200, profile)", refreshed)
                page.evaluate("() => window.pendingRefresh")
                self.assert_profile(page, storage, None)

                next_profile = profile(role, "next")
                page.evaluate("""() => {
                    window.deferredResponse = new Promise((resolve) => {
                        window.resolveProfile = (status) => resolve(new Response(null, { status }));
                    });
                }""")
                page.evaluate(f"(initial) => {{ {save}(initial); window.pendingRefresh = {refresh}(); }}", refreshed)
                page.evaluate(f"(next) => {{ {save}(next); window.resolveProfile(401); }}", next_profile)
                page.evaluate("() => window.pendingRefresh")
                self.assert_profile(page, storage, next_profile)
                expect(notice).to_be_hidden()


if __name__ == "__main__":
    unittest.main()
