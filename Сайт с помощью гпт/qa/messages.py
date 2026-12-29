"""Select message regressions once per invocation. Run from any directory."""
import argparse
import ast
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit

APP = Path(__file__).resolve().parents[1]
SUITE = "qa/message-resilience.browser.py"
UI = {
    "session": (
        "expired_session_on_chat_refresh",
        "expired_session_on_first_read_returns_to_login",
        "expired_read_keeps_newly_selected_page",
        "expired_background_badge_keeps_current_page",
        "expired_session_during_send_returns_to_login",
    ),
    "history": ("initial_failure_and_retry", "admin_initial_read_failure_matrix"),
    "drafts": (
        "refresh_keeps_thread_and_draft",
        "forbidden_refresh_hides_history_and_keeps_session_drafts",
    ),
    "isolation": (
        "late_admin_history",
        "send_and_switch_with_stale_responses",
        "logout_invalidates_pending_responses_and_draft",
        "profile_change_discards_drafts_and_pending_responses_after_forbidden",
    ),
    "delivery": ("unchanged_draft_clears_and_lost_confirmation_does_not_retry",),
}
DB = {
    "delivery": "qa/message-send-repeat.postgres.browser.mjs",
    "unread": "qa/student-message-unread.postgres.browser.mjs",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list", action="store_true", help="show groups without running")
    parser.add_argument("groups", nargs="*", help="one or more groups, default: all")
    args = parser.parse_args()
    groups = list(dict.fromkeys([*UI, *DB]))
    if args.list:
        for name in groups:
            print(name, len(UI.get(name, ())), "UI", DB.get(name, ""))
        return 0
    unknown = set(args.groups) - set(groups) - {"all"}
    if unknown:
        parser.error("unknown groups: " + ", ".join(sorted(unknown)))
    selected = groups if not args.groups or "all" in args.groups else list(dict.fromkeys(args.groups))
    # Fail on a renamed or newly added method instead of silently omitting a regression.
    suite = ast.parse((APP / SUITE).read_text(encoding="utf-8"))
    actual = {node.name for cls in suite.body if isinstance(cls, ast.ClassDef)
              and cls.name == "MessageResilience" for node in cls.body
              if isinstance(node, ast.FunctionDef) and node.name.startswith("test_")}
    listed = {"test_" + name for names in UI.values() for name in names}
    if listed != actual:
        parser.error("update the message suite index: " + str(sorted(listed ^ actual)))
    scripts = [DB[g] for g in selected if g in DB]
    if scripts:
        url = urlsplit(os.environ.get("STARTUP_TEST_DATABASE_URL", ""))
        if (url.scheme not in ("postgres", "postgresql") or url.query or url.fragment
                or url.hostname not in ("127.0.0.1", "localhost", "::1")):
            parser.error("set STARTUP_TEST_DATABASE_URL for a disposable local PostgreSQL cluster")
    tests = list(dict.fromkeys("MessageResilience.test_" + name for g in selected
                               for name in UI.get(g, ())))
    print("Selected:", ", ".join(selected), flush=True)
    results = []
    if tests:
        results.append(subprocess.run([sys.executable, SUITE, "-v", *tests], cwd=APP).returncode)
    if scripts:
        results.append(subprocess.run(["node", "--test", "--test-concurrency=1", *scripts],
                                      cwd=APP).returncode)
    return int(any(results))


if __name__ == "__main__":
    sys.exit(main())
