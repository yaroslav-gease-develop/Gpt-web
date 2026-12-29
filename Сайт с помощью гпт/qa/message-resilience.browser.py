"""Run against the local static app with Python Playwright and Chromium."""
import json
import os
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

APP = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1"
TYPES = {".html": "text/html", ".js": "application/javascript", ".css": "text/css"}


class MessageResilience(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(
            executable_path=os.environ.get("CHROMIUM_PATH")
        )

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def open_messages(self, role, width, initial_failure=None):
        self.student = role == "Student"
        context = self.browser.new_context(viewport={"width": width, "height": 900})
        self.addCleanup(context.close)
        self.page = context.new_page()
        self.addCleanup(self.page.unroute_all, behavior="ignoreErrors")
        self.page.set_default_timeout(4500)
        self.profile = (
            {"student": {"studentId": 1}, "account": {"authToken": "fixture-student"}}
            if self.student
            else {"staff": {"staffId": 1, "role": role, "authToken": "fixture-staff"}}
        )
        storage = "tutor-current-account" if self.student else "tutor-current-staff"
        self.page.add_init_script(
            f"localStorage.setItem({json.dumps(storage)}, {json.dumps(json.dumps(self.profile))})"
        )
        self.next_read = initial_failure
        self.badge_status = 200
        self.expired = False
        self.hold_profile = False
        self.pending_profiles = []
        self.pending_reads = []
        self.pending_posts = []
        self.post_count = 0
        self.page.route("**/*", self.respond)
        self.page.goto(ORIGIN + ("/#messages" if self.student else "/#staff-messages"))
        self.thread = self.page.locator("#message-list")
        self.input = self.page.locator("#message-form textarea")
        self.form = self.page.locator("#message-form")
        self.retry = self.page.locator("#message-retry-button")
        self.refresh = self.page.locator("#messages-refresh-button")

    def history(self, chat_id, marker=None):
        chats = [
            {"conversationId": i, "chatType": "StudentTeacher", "studentName": f"Ученик {i}",
             "teacherName": f"Учитель {i}", "targetRole": "Teacher"}
            for i in (1, 2)
        ]
        return {
            "activeConversationId": chat_id,
            "conversations": chats,
            "recipients": [],
            "messages": [{"messageText": marker or f"История {chat_id}", "senderName": "Фикстура",
                          "sentAt": "2026-12-10T00:00:00Z"}],
        }

    def respond(self, route):
        parsed = urlparse(route.request.url)
        if parsed.netloc != "127.0.0.1":
            route.abort()
        elif parsed.path == "/api/messages/unread-count":
            route.fulfill(status=self.badge_status, json={"unreadTotal": 0})
        elif parsed.path == "/api/messages" and route.request.method == "POST":
            self.post_count += 1
            self.pending_posts.append(route)
        elif parsed.path == "/api/messages":
            chat_id = int(parse_qs(parsed.query).get("conversationId", [1])[0])
            mode, self.next_read = self.next_read, None
            if mode == "offline":
                route.abort("internetdisconnected")
            elif mode == "500":
                route.fulfill(status=500, json={})
            elif mode == "403":
                route.fulfill(status=403, json={})
            elif mode == "401":
                self.expired = True
                route.fulfill(status=401, json={})
            elif mode == "truncated":
                route.fulfill(content_type="application/json", body='{"messages":[')
            elif mode == "wrong-id":
                route.fulfill(json={**self.history(chat_id), "activeConversationId": 99})
            elif mode == "invalid":
                route.fulfill(json={"messages": ["broken"]})
            elif mode == "hold":
                self.pending_reads.append(route)
            else:
                route.fulfill(json=self.history(chat_id))
        elif parsed.path in ("/api/auth/login", "/api/staff/login"):
            self.expired = False
            identity = self.profile["account" if self.student else "staff"]
            identity["authToken"] = "fixture-renewed"
            route.fulfill(json=self.profile)
        elif parsed.path in ("/api/account", "/api/staff/me"):
            if self.expired and self.hold_profile:
                self.pending_profiles.append(route)
            elif self.expired:
                route.fulfill(status=401, json={})
            else:
                route.fulfill(json=self.profile)
        elif parsed.path.startswith("/api/"):
            route.fulfill(json={})
        else:
            path = APP / ("index.html" if parsed.path == "/" else parsed.path.lstrip("/"))
            if path.is_file() and path.suffix in TYPES:
                route.fulfill(path=path, content_type=TYPES[path.suffix])
            else:
                route.fulfill(status=404)

    def wait_for_routes(self, queue, expected=1, timeout=3000):
        for _ in range(timeout // 25):
            if len(queue) >= expected:
                return
            self.page.wait_for_timeout(25)
        self.fail(f"Expected {expected} intercepted requests, got {len(queue)}")

    def send(self, text):
        self.input.fill(text)
        self.form.evaluate("(form) => form.requestSubmit()")
        self.wait_for_routes(self.pending_posts)
        return self.pending_posts.pop(0)

    def select_chat(self, chat_id):
        self.page.locator(f'[data-conversation-id="{chat_id}"]').click()

    def test_admin_initial_read_failure_matrix(self):
        for mode in ("403", "500", "offline", "truncated", "wrong-id", "hold"):
            for width in (390, 1440):
                with self.subTest(failure=mode, width=width):
                    self.open_messages("Admin", width, initial_failure=mode)
                    expect(self.retry).to_be_visible(timeout=19000 if mode == "hold" else 4500)
                    expect(self.thread).not_to_contain_text("История 1")
                    expect(self.input).to_be_disabled()
                    if mode == "hold":
                        self.assertEqual(len(self.pending_reads), 1)
                        self.pending_reads.pop().fulfill(json=self.history(1, "Просроченный ответ"))
                    self.retry.click()
                    expect(self.thread).to_contain_text("История 1")
                    expect(self.thread).not_to_contain_text("Просроченный ответ")
                    expect(self.retry).to_be_hidden()
                    expect(self.input).to_be_enabled()
                    self.assertEqual(self.post_count, 0)
                    self.doCleanups()

    def test_expired_session_on_chat_refresh(self):
        for role in ("Student", "Teacher", "Curator", "Admin"):
            for width in (390, 1440):
                with self.subTest(role=role, width=width):
                    self.open_messages(role, width)
                    expect(self.thread).to_contain_text("История 1")
                    self.next_read = "401"
                    self.refresh.click()
                    form = self.page.locator("#login-form" if self.student else "#staff-login-form")
                    if not self.student:
                        expect(form.locator("[name=role]")).to_be_focused()
                        expect(form.locator("[name=role]")).to_have_value(role)
                        self.page.keyboard.press("Tab")
                    expect(form.locator("[name=login]")).to_be_focused()
                    expect(self.thread).not_to_contain_text("История 1")
                    expect(self.input).to_be_disabled()
                    self.page.keyboard.type("fixture")
                    self.page.keyboard.press("Tab")
                    self.page.keyboard.type("fixture-password")
                    self.page.keyboard.press("Enter")
                    if self.student:
                        expect(form).to_be_hidden()
                        self.page.evaluate("openMessages()")
                    expect(self.thread).to_contain_text("История 1")
                    self.assertEqual(self.post_count, 0)
                    self.doCleanups()

    def test_late_admin_history(self):
        # Hold a real Response at the fetch boundary. An aborted network route alone
        # would not exercise the guard after await in loadMessages().
        cases = (("draft", 200), ("switch", 200), ("return", 200),
                 ("switch", 503), ("return", 503), ("renew", 401),
                 ("replace", 401), ("replace", 200))
        for action, status in cases:
            for width in (390, 1440):
                with self.subTest(action=action, status=status, width=width):
                    self.open_messages("Admin", width)
                    expect(self.thread).to_contain_text("История 1")
                    self.page.evaluate("""([payload, status]) => {
                        const original = window.fetch;
                        window.fetch = (url, opts) => {
                            window.fetch = original;
                            if (new URL(url, location.href).pathname !== '/api/messages')
                                throw new Error('Expected message history');
                            return new Promise(resolve => {
                                window.releaseHistory = () => resolve(Response.json(payload, {status}));
                            });
                        };
                        window.heldRead = loadMessages(1);
                        if (!window.releaseHistory) throw new Error('No history request');
                    }""", [self.history(1, "Архив прежнего сеанса"), status])
                    if action in ("replace", "renew"):
                        self.profile["staff"].update(staffId=2 if action == "replace" else 1,
                                                     authToken="fixture-new-session")
                        self.page.evaluate("profile => { saveStoredStaff(profile); return loadMessages(); }",
                                           self.profile)
                    elif action in ("switch", "return"):
                        self.select_chat(2)
                        expect(self.thread).to_contain_text("История 2")
                        if action == "return":
                            self.select_chat(1)
                    current = "История 2" if action == "switch" else "История 1"
                    expect(self.thread).to_contain_text(current)
                    self.input.fill("Свежий черновик")
                    self.page.evaluate("() => { releaseHistory(); return window.heldRead; }")
                    if action == "draft":
                        # This read is still current, so the refreshed history is valid.
                        expect(self.thread).to_contain_text("Архив прежнего сеанса")
                    else:
                        expect(self.thread).to_contain_text(current)
                        expect(self.thread).not_to_contain_text("Архив прежнего сеанса")
                    expect(self.retry).to_be_hidden()
                    expect(self.input).to_be_enabled()
                    expect(self.input).to_have_value("Свежий черновик")
                    self.assertEqual(self.post_count, 0)
                    self.doCleanups()

    def test_initial_failure_and_retry(self):
        self.open_messages("Student", 390, initial_failure="offline")
        expect(self.thread).to_contain_text("Переписка не загрузилась.")
        expect(self.retry).to_be_visible()
        self.retry.click()
        expect(self.thread).to_contain_text("История 1")
        expect(self.retry).to_be_hidden()

    def test_refresh_keeps_thread_and_draft(self):
        self.open_messages("Student", 390)
        expect(self.thread).to_contain_text("История 1")
        self.input.fill("Черновик")
        for mode in ("offline", "500", "invalid", "hold"):
            self.next_read = mode
            self.refresh.click()
            if mode == "hold":
                self.wait_for_routes(self.pending_reads)
            expect(self.retry).to_be_visible(timeout=18000 if mode == "hold" else 4000)
            if mode == "hold":
                self.pending_reads.pop(0).fulfill(json=self.history(1, "Просроченный ответ"))
            expect(self.thread).to_contain_text("История 1")
            expect(self.input).to_have_value("Черновик")
            self.retry.click()
            expect(self.retry).to_be_hidden()
            expect(self.thread).to_contain_text("История 1")

    def test_send_and_switch_with_stale_responses(self):
        for role, width in (("Student", 390), ("Teacher", 1440), ("Curator", 1440), ("Admin", 1440)):
            with self.subTest(role=role):
                self.open_messages(role, width)
                expect(self.thread).to_contain_text("История 1")
                post = self.send("Первый текст")
                self.form.evaluate("(form) => form.requestSubmit()")
                self.input.fill("Новый текст")
                expect(self.form.locator("[type=submit]")).to_be_disabled()
                self.assertEqual(json.loads(post.request.post_data)["messageText"], "Первый текст")
                self.next_read = "hold"
                self.refresh.click()
                self.wait_for_routes(self.pending_reads)
                self.select_chat(2)
                expect(self.thread).to_contain_text("История 2")
                self.pending_reads.pop(0).fulfill(json=self.history(1, "Устаревший чат"))
                self.input.fill("Другой чат")
                post.fulfill(status=201, json={"ok": True, "activeConversationId": 1})
                expect(self.input).to_have_value("Другой чат")
                expect(self.thread).to_contain_text("История 2")
                self.assertEqual(self.post_count, 1)
                self.select_chat(1)
                expect(self.thread).to_contain_text("История 1")
                expect(self.input).to_have_value("Новый текст")

    def test_unchanged_draft_clears_and_lost_confirmation_does_not_retry(self):
        self.open_messages("Student", 1440)
        expect(self.thread).to_contain_text("История 1")
        post = self.send("Подтверждённый текст")
        post.fulfill(status=201, json={"ok": True, "activeConversationId": 1})
        expect(self.input).to_have_value("")
        post = self.send("Неизвестный результат")
        post.abort("connectionreset")
        expect(self.page.locator("#message-send-status")).to_contain_text("Доставка не подтверждена")
        expect(self.input).to_have_value("Неизвестный результат")
        self.refresh.click()
        expect(self.thread).to_contain_text("История 1")
        self.assertEqual(self.post_count, 2)

    def test_expired_session_on_first_read_returns_to_login(self):
        for role in ("Student", "Teacher"):
            for width in (390, 1440):
                with self.subTest(role=role, width=width):
                    self.open_messages(role, width, initial_failure="401")
                    form = self.page.locator("#login-form" if self.student else "#staff-login-form")
                    login = form.locator("[name=login]")
                    if not self.student:
                        role_field = form.locator("[name=role]")
                        expect(role_field).to_be_focused()
                        expect(role_field).to_have_value(role)
                        self.page.keyboard.press("Tab")
                    expect(login).to_be_focused()
                    expect(self.thread).not_to_contain_text("История 1")
                    expect(self.input).to_be_disabled()
                    self.page.keyboard.type("fixture")
                    self.page.keyboard.press("Tab")
                    self.page.keyboard.type("fixture-password")
                    self.page.keyboard.press("Enter")
                    if self.student:
                        expect(form).to_be_hidden()
                        self.page.evaluate("openMessages()")
                    expect(self.thread).to_contain_text("История 1")
                    self.assertEqual(self.post_count, 0)

    def test_expired_read_keeps_newly_selected_page(self):
        self.open_messages("Student", 1440)
        expect(self.thread).to_contain_text("История 1")
        self.hold_profile = True
        self.next_read = "401"
        self.refresh.click()
        self.wait_for_routes(self.pending_profiles)
        expect(self.thread).not_to_contain_text("История 1")
        expect(self.input).to_be_disabled()
        self.page.evaluate("openSupport()")
        self.pending_profiles.pop().fulfill(status=401, json={})
        expect(self.page.locator("[data-page=support]")).to_be_visible()
        expect(self.page.locator("#login-form")).to_be_hidden()
        expect(self.page.locator("#message-list")).to_contain_text("Войдите в аккаунт")
        self.assertEqual(self.post_count, 0)

    def test_expired_background_badge_keeps_current_page(self):
        self.open_messages("Student", 1440)
        expect(self.thread).to_contain_text("История 1")
        self.page.evaluate("openSupport()")
        self.badge_status = 401
        with self.page.expect_response("**/api/messages/unread-count") as count_response:
            self.page.evaluate("loadMessages(undefined, { markRead: false })")
        self.assertEqual(count_response.value.status, 401)
        expect(self.thread).to_contain_text("История 1")
        expect(self.page.locator("[data-page=support]")).to_be_visible()
        expect(self.page.locator("#login-form")).to_be_hidden()
        self.assertEqual(self.post_count, 0)

    def test_expired_session_during_send_returns_to_login(self):
        for role in ("Student", "Teacher"):
            for width in (390, 1440):
                with self.subTest(role=role, width=width):
                    self.open_messages(role, width)
                    expect(self.thread).to_contain_text("История 1")
                    self.send("Черновик").fulfill(status=500, json={})
                    expect(self.page.locator("#message-send-status")).to_contain_text("Доставка не подтверждена")
                    expect(self.thread).to_contain_text("История 1")
                    expect(self.input).to_have_value("Черновик")

                    self.send("Черновик").fulfill(status=401, json={})
                    login_form = self.page.locator("#login-form" if self.student else "#staff-login-form")
                    login = login_form.locator("[name=login]")
                    if self.student:
                        expect(login).to_be_focused()
                    else:
                        role_field = login_form.locator("[name=role]")
                        expect(role_field).to_be_focused()
                        expect(role_field).to_have_value(role)
                        self.page.keyboard.press("Tab")
                        expect(login).to_be_focused()
                    expect(self.thread).not_to_contain_text("История 1")
                    self.assertFalse(self.input.is_visible() and self.input.is_enabled())
                    self.assertEqual(self.post_count, 2)

                    self.page.keyboard.type("fixture")
                    self.page.keyboard.press("Tab")
                    self.page.keyboard.type("fixture-password")
                    self.page.keyboard.press("Enter")
                    if self.student:
                        expect(login_form).to_be_hidden()
                        self.page.evaluate("openMessages()")
                    expect(self.thread).to_contain_text("История 1")
                    expect(self.input).to_have_value("")
                    self.assertEqual(self.post_count, 2)

                    self.send("Новая отправка").fulfill(
                        status=201, json={"ok": True, "activeConversationId": 1}
                    )
                    expect(self.input).to_have_value("")
                    self.assertEqual(self.post_count, 3)

    def test_forbidden_refresh_hides_history_and_keeps_session_drafts(self):
        for role, width in (("Student", 390), ("Teacher", 1440)):
            with self.subTest(role=role):
                self.open_messages(role, width)
                expect(self.thread).to_contain_text("История 1")
                self.input.fill("Черновик первого чата")
                self.select_chat(2)
                expect(self.thread).to_contain_text("История 2")
                post = self.send("Отправляемый текст")
                self.input.fill("Черновик второго чата")

                self.next_read = "403"
                self.refresh.click()
                expect(self.retry).to_be_visible()
                expect(self.page.locator("#message-status")).to_contain_text("Доступ к сообщениям")
                expect(self.thread).not_to_contain_text("История 2")
                expect(self.page.locator("[data-conversation-id]")).to_have_count(0)
                expect(self.input).to_have_value("")
                expect(self.input).to_be_disabled()

                self.retry.click()
                expect(self.thread).to_contain_text("История 2")
                expect(self.input).to_have_value("Черновик второго чата")
                expect(self.form.locator("[type=submit]")).to_be_disabled()
                expect(self.page.locator("#message-send-status")).to_contain_text("Отправляю сообщение")
                self.select_chat(1)
                expect(self.input).to_have_value("Черновик первого чата")
                post.fulfill(status=201, json={"ok": True, "activeConversationId": 2})
                self.select_chat(2)
                expect(self.input).to_have_value("Черновик второго чата")
                expect(self.page.locator("#message-send-status")).to_contain_text("Сообщение отправлено")
                self.assertEqual(self.post_count, 1)

    def test_logout_invalidates_pending_responses_and_draft(self):
        self.open_messages("Student", 1440)
        expect(self.thread).to_contain_text("История 1")
        post = self.send("Черновик сессии")
        self.next_read = "hold"
        self.refresh.click()
        self.wait_for_routes(self.pending_reads)
        self.page.locator("#logout-button").evaluate("(button) => button.click()")
        self.pending_reads.pop(0).fulfill(json=self.history(1, "Ответ после выхода"))
        post.fulfill(status=201, json={"ok": True, "activeConversationId": 1})
        expect(self.thread).not_to_contain_text("История 1")
        expect(self.thread).not_to_contain_text("Ответ после выхода")
        expect(self.input).to_have_value("")
        expect(self.input).to_be_disabled()

    def test_profile_change_discards_drafts_and_pending_responses_after_forbidden(self):
        self.open_messages("Student", 390)
        expect(self.thread).to_contain_text("История 1")
        post = self.send("Первый профиль")
        self.next_read = "403"
        self.refresh.click()
        expect(self.retry).to_be_visible()

        self.next_read = "hold"
        self.retry.click()
        self.wait_for_routes(self.pending_reads)
        self.profile = {
            "student": {"studentId": 2}, "account": {"authToken": "fixture-new-student"}
        }
        self.page.evaluate("profile => { saveStoredAccount(profile); void loadMessages(); }", self.profile)
        self.pending_reads.pop(0).fulfill(json=self.history(1, "Ответ старого профиля"))
        post.fulfill(status=201, json={"ok": True, "activeConversationId": 1})
        expect(self.thread).to_contain_text("История 1")
        expect(self.thread).not_to_contain_text("Ответ старого профиля")
        expect(self.input).to_have_value("")
        expect(self.form.locator("[type=submit]")).to_be_enabled()
        expect(self.page.locator("#message-send-status")).to_have_text("")
        self.assertEqual(self.post_count, 1)


if __name__ == "__main__":
    unittest.main()
