"""Run with Python Playwright and Chromium. Files and API fixtures are served in-process."""

import json
import os
import unittest
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright


SITE = "http://127.0.0.1:8765"
APP_DIR = Path(__file__).resolve().parents[1]
STUDENT = {
    "student": {"studentId": 901, "name": "Ученик QA"},
    "account": {"login": "qa-student", "authToken": "local-fixture"},
    "courses": [{"courseSlug": "math", "courseTitle": "Математика", "isOwned": True}],
}
STAFF = {
    "staff": {"staffId": 902, "name": "Преподаватель QA", "role": "Teacher",
              "authToken": "local-fixture"},
}


def respond_to_api(route):
    path = urlsplit(route.request.url).path
    if path.endswith("/api/staff/me"):
        route.fulfill(json=STAFF)
    elif path.endswith("/api/account"):
        route.fulfill(json=STUDENT)
    elif path == "/api/courses/no-such-course/lessons":
        route.fulfill(status=404, json={})
    else:
        route.fulfill(json={"items": [], "lessons": []})


def serve_app(route):
    url = urlsplit(route.request.url)
    if url.netloc != urlsplit(SITE).netloc:
        route.abort()
        return
    if url.path.startswith("/api/"):
        respond_to_api(route)
        return
    if url.path == "/before-visit.html":
        route.fulfill(content_type="text/html", body="<title>Before visiting the site</title>")
        return
    file_path = (APP_DIR / (unquote(url.path).lstrip("/") or "index.html")).resolve()
    if file_path.is_relative_to(APP_DIR) and file_path.is_file():
        route.fulfill(path=file_path)
    else:
        route.fulfill(status=404)


class NavigationHistory(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(
            executable_path=os.environ.get("CHROMIUM_PATH"),
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        print(f"Chromium {cls.browser.version}")

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def open_site(self, width, fragment="", role=None):
        context = self.browser.new_context(viewport={"width": width, "height": 780})
        self.addCleanup(context.close)
        context.route("**/*", serve_app)
        if role:
            key, fixture = role
            context.add_init_script(
                f"localStorage.setItem({json.dumps(key)}, {json.dumps(json.dumps(fixture))});"
            )
        page = context.new_page()
        page.set_default_timeout(5000)
        page.goto(f"{SITE}/before-visit.html")
        page.goto(f"{SITE}/{fragment}", wait_until="domcontentloaded")
        return page

    def assert_route(self, page, fragment, section, nav):
        expect(page).to_have_url(f"{SITE}/{fragment}")
        expect(page.locator("[data-page]:visible")).to_have_attribute("data-page", section)
        expect(page.locator(nav)).to_have_class("side-link is-active")

    def navigate_student_pages(self, width, role=None):
        page = self.open_site(width, role=role)
        self.assert_route(page, "#home", "home", ".side-nav [data-open-home]")
        initial_length = page.evaluate("history.length")
        page.locator(".side-nav [data-open-study]").click()
        page.locator('[data-tab="all"]').click()
        page.locator('[data-page="study"] [data-course="math"]').click()
        page.locator(".side-nav [data-open-library]").click()
        page.locator(".side-nav [data-open-points]").click()
        self.assertEqual(page.evaluate("history.length"), initial_length + 4)
        page.locator(".side-nav [data-open-points]").click()
        self.assertEqual(page.evaluate("history.length"), initial_length + 4)

        routes = [
            ("#home", "home", ".side-nav [data-open-home]"),
            ("#study", "study", ".side-nav [data-open-study]"),
            ("#course-math", "course", ".side-nav [data-open-study]"),
            ("#library", "library", ".side-nav [data-open-library]"),
            ("#points", "account", ".side-nav [data-open-points]"),
        ]
        for fragment, section, nav in reversed(routes[:-1]):
            page.go_back()
            self.assert_route(page, fragment, section, nav)
            expect(page.locator("[data-page]:focus")).to_have_attribute("data-page", section)
            if fragment == "#study":
                expect(page.locator('[data-tab="all"]')).to_have_attribute("aria-selected", "true")
        page.go_back(wait_until="domcontentloaded")
        expect(page).to_have_url(f"{SITE}/before-visit.html")
        for route in routes:
            page.go_forward()
            self.assert_route(page, *route)
        self.assertEqual(page.evaluate("history.length"), initial_length + 4)

    def test_guest_back_forward_and_focus(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                self.navigate_student_pages(width)

    def test_student_back_forward_and_focus(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                self.navigate_student_pages(width, ("tutor-current-account", STUDENT))

    def test_public_deep_links_and_unknown_route(self):
        for width in (390, 1440):
            for fragment, section in (("#library", "library"), ("#points", "account"),
                                      ("#course-math", "course")):
                with self.subTest(width=width, fragment=fragment):
                    page = self.open_site(width, fragment)
                    page.reload(wait_until="domcontentloaded")
                    expect(page).to_have_url(f"{SITE}/{fragment}")
                    expect(page.locator("[data-page]:visible")).to_have_attribute("data-page", section)
            page = self.open_site(width, "#unknown")
            expect(page).to_have_url(f"{SITE}/#home")
            expect(page.locator("[data-route-notice]")).to_contain_text("не найден")
            page = self.open_site(width, "#course-no-such-course")
            expect(page).to_have_url(f"{SITE}/#home")
            expect(page.locator("[data-route-notice]")).to_contain_text("недоступен")

    def test_staff_deep_links_and_access(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                page = self.open_site(width, "#staff-students", ("tutor-current-staff", STAFF))
                initial_length = page.evaluate("history.length")
                self.assert_route(page, "#staff-students", "staff-workspace", '[data-staff-page="students"]')
                page.reload(wait_until="domcontentloaded")
                self.assert_route(page, "#staff-students", "staff-workspace", '[data-staff-page="students"]')
                self.assertEqual(page.evaluate("history.length"), initial_length)
                page.locator('[data-staff-page="messages"]').click()
                self.assert_route(page, "#staff-messages", "messages", '[data-staff-page="messages"]')
                page.go_back()
                self.assert_route(page, "#staff-students", "staff-workspace", '[data-staff-page="students"]')
                page.go_forward()
                self.assert_route(page, "#staff-messages", "messages", '[data-staff-page="messages"]')
                page.goto(f"{SITE}/#staff-applications")
                expect(page.locator("[data-route-notice]")).to_contain_text("недоступен для вашей роли")
                self.assert_route(page, "#staff-messages", "messages", '[data-staff-page="messages"]')

                guest = self.open_site(width, "#staff-students")
                expect(guest).to_have_url(f"{SITE}/#account")
                expect(guest.locator("[data-route-notice]")).to_contain_text("Войдите")
                expect(guest.locator("[data-page]:visible")).to_have_attribute("data-page", "account")

    def test_course_restores_tab_and_scroll_after_loading(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                page = self.open_site(width, "#course-math")
                notes = page.locator('[data-course-view="notes"]')
                panel = page.locator('[data-course-panel="notes"]')
                notes.click()
                page.add_style_tag(content='[data-course-panel="notes"] { min-height: 1500px; }')
                expect(panel).to_be_visible()
                page.evaluate("window.scrollTo({top: 640, behavior: 'instant'})")
                self.assertEqual(page.evaluate("window.scrollY"), 640)
                page.locator(".side-nav [data-open-library]").evaluate("(button) => button.click()")
                expect(page).to_have_url(f"{SITE}/#library")
                page.go_back()
                expect(page).to_have_url(f"{SITE}/#course-math")
                expect(notes).to_have_attribute("aria-selected", "true")
                expect(panel).to_be_visible()
                page.wait_for_function("window.scrollY === 640")

    def test_scroll_restores_previous_entry(self):
        page = self.open_site(1440)
        page.evaluate("window.scrollTo({top: 400, behavior: 'instant'})")
        self.assertEqual(page.evaluate("window.scrollY"), 400)
        page.evaluate("document.querySelector('.side-nav [data-open-library]').click()")
        expect(page).to_have_url(f"{SITE}/#library")
        self.assertEqual(page.evaluate("window.scrollY"), 0)
        page.go_back()
        expect(page).to_have_url(f"{SITE}/#home")
        self.assertEqual(page.evaluate("window.scrollY"), 400)

    def test_scroll_restores_previous_entry_after_reload(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                page = self.open_site(width)
                page.evaluate("window.scrollTo({top: 400, behavior: 'instant'})")
                self.assertEqual(page.evaluate("window.scrollY"), 400)
                nav = page.locator(".side-nav [data-open-library]")
                nav.evaluate("(button) => button.focus({preventScroll: true})")
                nav.press("Enter")
                expect(page).to_have_url(f"{SITE}/#library")
                page.reload(wait_until="domcontentloaded")
                page.go_back()
                expect(page).to_have_url(f"{SITE}/#home")
                expect(page.locator('[data-page="home"]')).to_be_focused()
                self.assertEqual(page.evaluate("window.scrollY"), 400)

    def test_scroll_restores_distinct_entries_with_the_same_url(self):
        for width in (390, 1440):
            with self.subTest(width=width):
                page = self.open_site(width)
                initial_length = page.evaluate("history.length")
                home = ".side-nav [data-open-home]"
                library = ".side-nav [data-open-library]"
                for position in (400, 550):
                    page.evaluate("(top) => window.scrollTo({top, behavior: 'instant'})", position)
                    self.assertEqual(page.evaluate("window.scrollY"), position)
                    page.locator(library).evaluate("(button) => button.click()")
                    self.assert_route(page, "#library", "library", library)
                    if position == 400:
                        page.locator(home).evaluate("(button) => button.click()")
                        self.assert_route(page, "#home", "home", home)

                page.reload(wait_until="domcontentloaded")
                for position in (550, 400):
                    page.go_back()
                    self.assert_route(page, "#home", "home", home)
                    expect(page.locator('[data-page="home"]')).to_be_focused()
                    self.assertEqual(page.evaluate("window.scrollY"), position)
                    if position == 550:
                        page.go_back()
                        self.assert_route(page, "#library", "library", library)

                page.go_forward()
                self.assert_route(page, "#library", "library", library)
                page.go_forward()
                self.assert_route(page, "#home", "home", home)
                self.assertEqual(page.evaluate("window.scrollY"), 550)
                self.assertEqual(page.evaluate("history.length"), initial_length + 3)


if __name__ == "__main__":
    unittest.main()
