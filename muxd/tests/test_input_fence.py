"""The input identity fence: exact means the session's OWN identity, empty included.

A teed local tab has no chat session id ('' by design); its epoch (generationId) is the entire identity
it has. Upload insertion into such a tab was refused at every layer because a non-empty sessionId was
demanded, so the fence must accept exact empty == empty while still failing closed on anything stale,
malformed, or belonging to a chat session that does carry an id.
"""
import importlib
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

muxd = importlib.import_module("muxd")


class FakeSession:
    def __init__(self, session_id, generation_id):
        self.session_id = session_id
        self.generation_id = generation_id


class InputIdentityTests(unittest.TestCase):
    def test_unfenced_input_is_always_allowed(self):
        chat = FakeSession("s1", "g1")
        tab = FakeSession("", "g2")
        self.assertTrue(muxd.input_identity_matches({"t": "input", "d": "x"}, chat))
        self.assertTrue(muxd.input_identity_matches({"t": "input", "d": "x"}, tab))

    def test_a_chat_session_requires_its_own_non_empty_identity(self):
        chat = FakeSession("s1", "g1")
        self.assertTrue(muxd.input_identity_matches({"sessionId": "s1", "generationId": "g1"}, chat))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "", "generationId": "g1"}, chat),
                         "an empty id must never satisfy a chat session's fence")
        self.assertFalse(muxd.input_identity_matches({"sessionId": "other", "generationId": "g1"}, chat))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "s1", "generationId": "old"}, chat))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "s1"}, chat), "epoch is mandatory")
        self.assertFalse(muxd.input_identity_matches({"generationId": "g1"}, chat), "session id key is mandatory")
        self.assertFalse(muxd.input_identity_matches({"sessionId": "s1", "generationId": ""}, chat))

    def test_a_teed_tab_matches_its_empty_id_and_current_epoch(self):
        tab = FakeSession("", "g2")
        self.assertTrue(muxd.input_identity_matches({"sessionId": "", "generationId": "g2"}, tab))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "x", "generationId": "g2"}, tab))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "", "generationId": "g1"}, tab),
                         "a stale epoch must fail closed")

    def test_malformed_identity_fails_closed(self):
        tab = FakeSession("", "g2")
        self.assertFalse(muxd.input_identity_matches({"sessionId": 7, "generationId": "g2"}, tab))
        self.assertFalse(muxd.input_identity_matches({"sessionId": "", "generationId": None}, tab))
        self.assertFalse(muxd.input_identity_matches({"sessionId": None, "generationId": "g2"}, tab))


if __name__ == "__main__":
    raise SystemExit(unittest.main())
