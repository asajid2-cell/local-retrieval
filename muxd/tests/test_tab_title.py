"""Tab titles: the child app's own name (OSC 0/1/2 through the tee) must reach the phone.

Display only - the session NAME stays the identity the relay addresses - so these tests pin the
passthrough, the bound, and that an unchanged title is not reported as a change.
"""
import importlib
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

muxd = importlib.import_module("muxd")


class Owner:
    pass


class TabTitleTests(unittest.TestCase):
    def test_title_message_sets_and_bounds_the_display_name(self):
        owner = Owner()
        self.assertTrue(muxd.owner_apply_title(owner, {"title": "  snap  "}))
        self.assertEqual(owner.title, "snap")
        self.assertFalse(muxd.owner_apply_title(owner, {"title": "snap"}),
                         "an unchanged title must not be reported as a change")
        self.assertTrue(muxd.owner_apply_title(owner, {"title": "x" * 300}))
        self.assertEqual(len(owner.title), 120)
        self.assertFalse(muxd.owner_apply_title(owner, {"title": "   "}))
        self.assertEqual(owner.title, "x" * 120, "a blank title never clears the last real one")

    def test_session_payload_carries_the_title(self):
        from tests.test_agent_truth import TruthSession
        sess = TruthSession(child_pid=0)
        sess.title = "htv dashboard"
        payload = muxd.session_payload("tab-test", sess)
        self.assertEqual(payload["title"], "htv dashboard")
        self.assertEqual(payload["name"], "tab-test", "title must never replace the session identity")

    def test_a_session_without_a_title_reports_an_empty_string(self):
        from tests.test_agent_truth import TruthSession
        sess = TruthSession(child_pid=0)
        self.assertEqual(muxd.session_payload("tab-test", sess)["title"], "")


if __name__ == "__main__":
    raise SystemExit(unittest.main())
