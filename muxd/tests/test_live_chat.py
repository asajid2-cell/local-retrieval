"""HAR-61: structured live chat events from a real Gateway transcript.

The fake config tree is built from real state-file shapes (gateway-sessions peer pid, leaf family
members, viewer selection marker) and the fixture is a verbatim excerpt of a real live transcript
captured during the HAR-61 observation phase (20 records: cross-session peer message, operator
message, multi-block assistant thought/text/tool_use, tool results, Gateway peer reply, system
informational, compaction boundary, OPERATOR_WORDS handover, continuation summary).
"""

import json
import os
import shutil
import tempfile
import unittest

import live_chat

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(HERE, "fixtures", "har61-real-transcript.jsonl")


def read_fixture_lines():
    with open(FIXTURE, "rb") as fh:
        return [line for line in fh.read().split(b"\n") if line.strip()]


def fixture_entries():
    lines = read_fixture_lines()
    entries = []
    offset = 0
    for line in lines:
        entries.append((offset, line))
        offset += len(line) + 1
    return entries, offset


class ParseRealTranscriptTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        live_chat.reset_caches()
        entries, _ = fixture_entries()
        cls.rows = live_chat._normalize_lines(entries, "fixture|stream")
        cls.events = [row[0] for row in cls.rows]
        cls.by_uuid = {}
        for event, start, end in cls.rows:
            base = event["id"].split("#")[0]
            cls.by_uuid.setdefault(base, []).append((event, start, end))

    def test_role_separation_on_real_records(self):
        roles = {}
        for event in self.events:
            roles[event["role"]] = roles.get(event["role"], 0) + 1
        self.assertGreaterEqual(roles.get("user", 0), 1)
        self.assertGreaterEqual(roles.get("assistant", 0), 1)
        self.assertGreaterEqual(roles.get("thought", 0), 1)
        self.assertGreaterEqual(roles.get("toolcall", 0), 1)
        self.assertGreaterEqual(roles.get("tool", 0), 1)
        self.assertGreaterEqual(roles.get("peer", 0), 1)
        self.assertGreaterEqual(roles.get("compaction", 0), 1)
        self.assertGreaterEqual(roles.get("system", 0), 1)

        # The cross-session record 3 is another session messaging this one, NOT the operator.
        cross = self.by_uuid["fc98ee7b-2130-483e-9b6e-8c38f590f598"][0][0]
        self.assertEqual(cross["role"], "peer")
        self.assertEqual(cross["peer"]["senderSession"], "0206159d-3ece-42fd-9dcb-6ab82d48e833")
        self.assertIn("Catch-up", cross["peer"]["summary"])
        self.assertNotIn("[message from another session", cross["text"])

        # The real operator turn stays the only user-role turn in this excerpt.
        user_events = [e for e in self.events if e["role"] == "user"]
        self.assertEqual(len(user_events), 1)
        self.assertIn("idle", user_events[0]["text"].lower())

        # A Gateway peer reply is a peer event with summary/body separated.
        peer_reply = self.by_uuid["d87066d2-7e8f-4fef-9e2e-dea29793a378"][0][0]
        self.assertEqual(peer_reply["role"], "peer")
        self.assertEqual(peer_reply["peer"]["kind"], "reply")
        self.assertIn("Leaf 21", peer_reply["peer"]["sender"])
        self.assertTrue(peer_reply["peer"]["summary"])
        self.assertNotIn("Reply expected.", peer_reply["text"])

    def test_multiblock_records_share_line_offset_and_keep_unique_ids(self):
        rows = [(e, s, x) for e, s, x in self.rows if e["id"].startswith("msg:msg_011CiXrxYFagxBV7vHFiHg2P#")]
        # empty thinking block is skipped; one text + two tool_use blocks remain
        self.assertEqual([e["role"] for e, _s, _e in rows], ["assistant", "toolcall", "toolcall"])
        self.assertEqual(len({s for _e, s, _x in rows}), 1, "all blocks of one record share one line start")
        ids = [e["id"] for e, _s, _x in rows]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual([e["toolName"] for e, _s, _x in rows[1:]], ["Bash", "Bash"])
        self.assertIn("waits for both relays", rows[0][0]["text"])

        rows2 = [(e, s, x) for e, s, x in self.rows if e["id"].startswith("msg:29f208a526e03a32d0fe54707ad2bc95#")]
        self.assertEqual([e["role"] for e, _s, _x in rows2], ["thought", "toolcall"])

    def test_compaction_boundary_and_summaries(self):
        boundary = [e for e in self.events if e.get("kind") == "compaction_boundary"]
        self.assertEqual(len(boundary), 1)
        self.assertEqual(boundary[0]["role"], "compaction")
        self.assertEqual(boundary[0]["preTokens"], 470875)
        self.assertEqual(boundary[0]["trigger"], "auto")

        summaries = [e for e in self.events if e.get("kind") == "compaction_summary"]
        self.assertGreaterEqual(len(summaries), 2, "OPERATOR_WORDS handover + continuation summary")
        self.assertTrue(any("OPERATOR_WORDS" in e["text"] for e in summaries))
        # Continuation summary is context machinery, never operator speech.
        cont = [e for e in summaries if e["text"].startswith("This session is being continued")]
        self.assertEqual(len(cont), 1)

    def test_replayed_history_records_share_one_stable_id(self):
        # Real Gateway transcripts repeat older UUID blocks on resume/fork. The same logical event must
        # carry one id and render once, not duplicate (observed live in root d02db832: 17k repeated UUIDs).
        entries, _ = fixture_entries()
        multi_line = next(raw for _start, raw in entries if b"1edf4f8a-0f64-4152-ad8e-c721f7d16765" in raw)
        replayed = [(0, multi_line), (len(multi_line) + 1, multi_line)]
        live_chat.reset_caches()
        out = live_chat._normalize_lines(replayed, "dup|stream")
        ids = [e["id"] for e, _s, _e in out]
        self.assertEqual(len(out), 3, "replayed copy is collapsed to the same logical events")
        self.assertEqual(len(set(ids)), 3)
        self.assertTrue(all(i.startswith("msg:msg_011CiXrxYFagxBV7vHFiHg2P#") for i in ids))

    def test_process_identity_rejects_stale_started_at(self):
        import os
        import datetime
        if os.name == "nt":
            epoch = live_chat._process_start_epoch(os.getpid())
            if epoch is not None:
                stamp = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
                self.assertTrue(live_chat._process_identity_matches({"processStartedAt": stamp}, os.getpid()))
                self.assertFalse(live_chat._process_identity_matches({"processStartedAt": "2020-01-01T00:00:00Z"}, os.getpid()))
        self.assertFalse(live_chat._process_identity_matches({"processStartedAt": "2020-01-01T00:00:00Z"}, 99999999))

    def test_system_informational_and_tool_result_link(self):
        info = self.by_uuid["d7479db0-004b-4fa0-9850-9fa68b12f2e3"][0][0]
        self.assertEqual(info["role"], "system")
        self.assertEqual(info["kind"], "informational")
        self.assertIn("auto-compact threshold", info["text"])

        # tool_result resolving the matching earlier tool_use_id picks up its tool name
        results = self.by_uuid["89e81f73-0f59-4357-9f4f-2bf097eac565"]
        self.assertEqual(results[0][0]["role"], "tool")
        self.assertEqual(results[0][0]["toolName"], "Leaf")
        self.assertEqual(results[0][0]["toolId"], "call_req_azp105_01MB9KH1RTT8EPMV6JAXPRPF9H_0")

        calls = [e for e in self.events if e["role"] == "toolcall"]
        self.assertTrue(any(e.get("toolName") == "Leaf" and "read" in e["text"] for e in calls))
        self.assertTrue(all(e["id"] for e in self.events))
        self.assertEqual(len({e["id"] for e in self.events}), len(self.events), "event ids are unique")


class PaginationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="har61-livechat-")
        self.path = os.path.join(self.tmp, "t.jsonl")
        shutil.copyfile(FIXTURE, self.path)
        live_chat.reset_caches()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def full_ids(self):
        with open(self.path, "rb") as fh:
            raw = fh.read()
        entries, _ = live_chat._split_complete_lines(raw, 0)
        return [e["id"] for e, _s, _e in live_chat._normalize_lines(entries, "k")]

    def test_before_walk_covers_every_event_exactly_once(self):
        key = "k"
        expected = self.full_ids()
        tail = live_chat._read_tail(self.path, key, max_bytes=9000, max_events=5)
        self.assertTrue(tail["events"])
        collected = [e["id"] for e in tail["events"]]
        cursor = tail["startOffset"]
        pages = 0
        while cursor > 0 and pages < 80:
            page = live_chat._read_before(self.path, key, cursor, max_bytes=9000, max_events=5)
            if page["events"]:
                collected = [e["id"] for e in page["events"]] + collected
            new_cursor = page["startOffset"]
            self.assertLessEqual(new_cursor, cursor)
            cursor = new_cursor
            pages += 1
            if not page.get("hasOlder"):
                break
        self.assertEqual(collected, expected, "tail + before path loses/duplicates/reorders events")

    def test_after_walk_covers_every_event_exactly_once(self):
        key = "k"
        expected = self.full_ids()
        collected = []
        after = 0
        pages = 0
        while pages < 80:
            page = live_chat._read_after(self.path, key, after, max_bytes=9000, max_events=5)
            self.assertIsNotNone(page)
            collected.extend(e["id"] for e in page["events"])
            if page["endOffset"] == after:
                break
            after = page["endOffset"]
            pages += 1
            if not page.get("hasNewer"):
                break
        self.assertEqual(collected, expected, "after cursor path must see every event once")

    def test_record_boundaries_are_never_split_across_pages(self):
        key = "k"
        entries, _ = fixture_entries()
        full = live_chat._normalize_lines(entries, key)
        blocks_by_line = {}
        for event, start, _end in full:
            blocks_by_line.setdefault(start, set()).add(event["id"])
        multi = [ids for ids in blocks_by_line.values() if len(ids) > 1]
        self.assertTrue(multi, "fixture carries real multi-block assistant records")
        pages = []
        tail = live_chat._read_tail(self.path, key, max_bytes=7000, max_events=1)
        pages.append(tail)
        cursor = tail["startOffset"]
        for _ in range(80):
            if cursor <= 0:
                break
            page = live_chat._read_before(self.path, key, cursor, max_bytes=7000, max_events=1)
            pages.append(page)
            if page["startOffset"] >= cursor:
                self.fail("before cursor failed to make progress")
            cursor = page["startOffset"]
            if not page.get("hasOlder"):
                break
        for page in pages:
            ids = {e["id"] for e in page["events"]}
            for block_ids in multi:
                in_page = ids & block_ids
                if in_page:
                    self.assertEqual(in_page, block_ids,
                                     "a page split a multi-block record at the cut boundary")

    def test_torn_trailing_record_is_ignored_until_complete(self):
        key = "k"
        with open(self.path, "rb") as fh:
            raw = fh.read()
        lines = raw.split(b"\n")
        complete = b"\n".join(lines[:3]) + b"\n"
        extra = json.dumps({"type": "assistant", "uuid": "torn-1", "timestamp": "2027-01-01T00:00:00Z",
                            "message": {"content": [{"type": "text", "text": "second half arrives later"}]}}).encode()
        half = extra[:len(extra) // 2]
        with open(self.path, "wb") as fh:
            fh.write(complete + half)
        tail = live_chat._read_tail(self.path, key)
        self.assertFalse(any(e["id"].startswith("torn-1") for e in tail["events"]))
        self.assertEqual(tail["endOffset"], len(complete))
        after = live_chat._read_after(self.path, key, len(complete))
        self.assertEqual(after["events"], [])
        # the writer finishes the record (newline included)
        with open(self.path, "wb") as fh:
            fh.write(complete + extra + b"\n")
        poll = live_chat._read_after(self.path, key, len(complete))
        self.assertEqual([e["id"] for e in poll["events"]], ["torn-1#0"])
        self.assertEqual(poll["events"][0]["text"], "second half arrives later")


class ResolverAndHandleTests(unittest.TestCase):
    def setUp(self):
        live_chat.reset_caches()
        self.tmp = tempfile.mkdtemp(prefix="har61-config-")
        self.cfg = os.path.join(self.tmp, ".claude")
        self.proj = os.path.join(self.cfg, "projects", "projA")
        os.makedirs(self.proj)
        self.root_sid = "d02db832-ace0-42b6-948d-d98a6bd80e4d"
        self.leaf_sid = "674546f0-5a0e-453b-8612-cfbbaa3275c8"
        self.proc_sid = self.root_sid
        self.gw_pid = 16276
        self.root_path = os.path.join(self.proj, self.root_sid + ".jsonl")
        self.leaf_path = os.path.join(self.proj, self.leaf_sid + ".jsonl")
        shutil.copyfile(FIXTURE, self.leaf_path)
        # root gets a smaller distinct transcript so leaf-switch is observable
        with open(self.root_path, "wb") as fh:
            fh.write(json.dumps({"type": "user", "uuid": "root-u1", "timestamp": "2026-12-27T01:00:00Z",
                                 "message": {"role": "user", "content": "root operator prompt"}}).encode() + b"\n")
        self._write_json(os.path.join(self.cfg, "gateway-sessions", self.proc_sid + ".json"),
                         {"peer": {"sessionId": self.proc_sid, "pid": self.gw_pid}})
        self._write_json(os.path.join(self.cfg, "leaf-families", self.root_sid + ".json"), {
            "version": 1, "rootSessionId": self.root_sid,
            "members": [
                {"sessionId": self.leaf_sid, "number": 13, "name": "babyboy", "transcriptPath": self.leaf_path},
            ],
        })
        self._write_json(os.path.join(self.cfg, "leaf-families", "index", self.proc_sid + ".json"),
                         {"rootSessionId": self.root_sid, "rootName": "root-family"})
        self._write_json(os.path.join(self.cfg, "leaf-families", "index", self.leaf_sid + ".json"),
                         {"rootSessionId": self.root_sid})
        self._set_viewer(self.leaf_sid)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_json(self, path, data):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(data, fh)

    def _set_viewer(self, selected, updated="2027-01-01T22:00:00Z"):
        self._write_json(
            os.path.join(self.cfg, "leaf-families", "index", "viewers", self.root_sid, self.proc_sid + ".json"),
            {"sessionId": self.proc_sid, "pid": self.gw_pid, "selected": selected, "updatedAt": updated},
        )

    def _resolve(self):
        return live_chat.resolve_transcript(11256, descendants={self.gw_pid}, config_home=self.cfg)

    def test_resolves_process_to_selected_leaf_transcript(self):
        r = self._resolve()
        self.assertTrue(r["ok"])
        self.assertEqual(r["rootSessionId"], self.root_sid)
        self.assertEqual(r["viewedSessionId"], self.leaf_sid)
        self.assertEqual(r["processSessionId"], self.proc_sid)
        self.assertEqual(r["speaker"], "Leaf 13: babyboy")
        self.assertEqual(r["leaf"]["number"], 13)
        self.assertFalse(r["leaf"]["isRoot"])
        self.assertEqual(os.path.normcase(r["transcriptPath"]), os.path.normcase(os.path.realpath(self.leaf_path)))

    def test_tab_pid_parsing_and_handle_request_tail_after_before(self):
        self.assertEqual(live_chat.tab_pid_from_name("tab-2bf8"), 0x2BF8)
        self.assertEqual(live_chat.tab_pid_from_name("tab-zz"), 0)
        self.assertEqual(live_chat.tab_pid_from_name("alpha"), 0)

        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(first["ok"])
        self.assertTrue(first["reset"])
        self.assertEqual(first["resetReason"], "initial")
        self.assertEqual(first["streamKey"], self.root_sid + "|" + self.leaf_sid)
        self.assertEqual(first["speaker"], "Leaf 13: babyboy")
        self.assertNotIn("transcriptPath", first, "the wire payload never exposes a filesystem path")
        self.assertTrue(first["events"])
        self.assertFalse(first["hasNewer"])
        self.assertTrue(first.get("fileId"))
        self.assertTrue(first.get("endAnchor"))

        # Idle poll at EOF: no duplicates, no reset, cursor stays.
        idle = live_chat.handle_request("tab-2bf8", 11256,
                                       {"key": first["streamKey"], "gen": first["fileId"],
                                        "sig": first["endAnchor"], "after": first["endOffset"]},
                                       config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(idle["ok"])
        self.assertFalse(idle["reset"])
        self.assertEqual(idle["events"], [])
        self.assertEqual(idle["endOffset"], first["endOffset"])
        self.assertEqual(idle["endAnchor"], first["endAnchor"])

        # A new complete record appears live -> returned exactly once by after cursor.
        new_record = json.dumps({
            "type": "assistant", "uuid": "live-new-1", "timestamp": "2027-01-01T23:00:00Z",
            "message": {"role": "assistant", "content": [{"type": "text", "text": "fresh structured reply"}]},
        }).encode() + b"\n"
        with open(self.leaf_path, "ab") as fh:
            fh.write(new_record)
        poll = live_chat.handle_request("tab-2bf8", 11256,
                                        {"key": first["streamKey"], "gen": first["fileId"],
                                         "sig": idle["endAnchor"], "after": first["endOffset"]},
                                        config_home=self.cfg, descendants={self.gw_pid})
        self.assertFalse(poll["reset"])
        self.assertEqual([e["id"] for e in poll["events"]], ["live-new-1#0"])
        self.assertEqual(poll["events"][0]["role"], "assistant")
        self.assertEqual(poll["events"][0]["text"], "fresh structured reply")
        again = live_chat.handle_request("tab-2bf8", 11256,
                                         {"key": first["streamKey"], "gen": poll["fileId"],
                                          "sig": poll["endAnchor"], "after": poll["endOffset"]},
                                         config_home=self.cfg, descendants={self.gw_pid})
        self.assertEqual(again["events"], [])

    def test_leaf_switch_resets_with_boundary_identity_and_new_stream(self):
        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        self.assertEqual(first["speaker"], "Leaf 13: babyboy")
        self._set_viewer(self.root_sid, updated="2027-01-01T23:00:00Z")
        switched = live_chat.handle_request("tab-2bf8", 11256,
                                            {"key": first["streamKey"], "gen": first["fileId"],
                                             "sig": first["endAnchor"], "after": first["endOffset"]},
                                            config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(switched["ok"])
        self.assertTrue(switched["reset"])
        self.assertEqual(switched["resetReason"], "leaf-changed")
        self.assertEqual(switched["streamKey"], self.root_sid + "|" + self.root_sid)
        self.assertEqual(switched["viewedSessionId"], self.root_sid)
        self.assertEqual([e["text"] for e in switched["events"]], ["root operator prompt"])
        self.assertEqual(switched["resetReason"] != "initial", True)

    def test_leaf_changed_reset_from_other_viewer_keeps_destination_checkpoint(self):
        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(first["ok"])
        leaf_key, leaf_gen = first["streamKey"], first["fileId"]
        chunks = []
        with open(self.leaf_path, "ab") as fh:
            for i in range(160):
                piece = ("L%03d-" % i) + "q" * 8000
                chunks.append(piece)
                rec = {"type": "assistant", "uuid": "u-leaf-big-" + str(i),
                       "timestamp": "2027-01-02T00:00:00Z",
                       "message": {"id": "msg_leaf_big", "role": "assistant",
                                   "content": [{"type": "text", "text": piece}],
                                   "stop_reason": None}}
                fh.write((json.dumps(rec) + "\n").encode())
        p_a1 = live_chat.handle_request("tab-2bf8", 11256,
                                       {"key": leaf_key, "gen": leaf_gen, "sig": first["endAnchor"],
                                        "after": first["endOffset"]},
                                       config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(p_a1["ok"])
        self.assertFalse(p_a1["reset"])
        cursor_a = p_a1["endOffset"]
        self.assertGreater(cursor_a, first["endOffset"])
        self.assertLess(cursor_a, os.path.getsize(self.leaf_path))
        self.assertTrue(live_chat._ASSIST_RUNS.get((leaf_key, leaf_gen)),
                        "viewer A's progressive checkpoint was stored")
        # Viewer B is on the root leaf, then switches to this leaf with a stale root cursor.
        self._set_viewer(self.root_sid, updated="2027-01-02T00:00:01Z")
        b_root = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(b_root["ok"])
        self._set_viewer(self.leaf_sid, updated="2027-01-02T00:00:02Z")
        b_switch = live_chat.handle_request(
            "tab-2bf8", 11256,
            {"key": b_root["streamKey"], "gen": b_root["fileId"], "sig": b_root["endAnchor"],
             "after": b_root["endOffset"]},
            config_home=self.cfg, descendants={self.gw_pid},
        )
        self.assertTrue(b_switch["ok"])
        self.assertTrue(b_switch["reset"])
        self.assertEqual(b_switch["resetReason"], "leaf-changed")
        self.assertEqual(b_switch["streamKey"], leaf_key)
        self.assertTrue(live_chat._ASSIST_RUNS.get((leaf_key, leaf_gen)),
                        "leaf-changed reset from another viewer must not clear destination checkpoints")
        # Viewer A continues seamlessly and gets the full coalesced text, not a suffix.
        with open(self.leaf_path, "ab") as fh:
            final = {"type": "assistant", "uuid": "u-leaf-big-final",
                     "timestamp": "2027-01-02T00:01:00Z",
                     "message": {"id": "msg_leaf_big", "role": "assistant",
                                 "content": [{"type": "text", "text": "Lfinal"}],
                                 "stop_reason": "end_turn"}}
            chunks.append("Lfinal")
            fh.write((json.dumps(final) + "\n").encode())
        p_a2 = live_chat.handle_request("tab-2bf8", 11256,
                                       {"key": leaf_key, "gen": leaf_gen, "sig": p_a1["endAnchor"],
                                        "after": cursor_a},
                                       config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(p_a2["ok"])
        self.assertFalse(p_a2["reset"])
        ev = [e for e in p_a2["events"] if e.get("id") == "msg:msg_leaf_big#text:0"]
        self.assertTrue(ev)
        self.assertEqual(ev[-1]["text"], live_chat._clean_text("".join(chunks)))
        self.assertEqual(p_a2["endOffset"], os.path.getsize(self.leaf_path))

    def test_size_snapshot_ignores_concurrent_append_and_keeps_cursor_anchor(self):
        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(first["ok"])
        appended = (json.dumps({"type": "assistant", "uuid": "race-append-1",
                                "message": {"role": "assistant",
                                            "content": [{"type": "text", "text": "race appended"}]}}) + "\n").encode()
        state = {"done": False}
        orig = live_chat._read_after

        def growing(path, stream_key, after, *args, **kwargs):
            if not state["done"]:
                with open(self.leaf_path, "ab") as fh:
                    fh.write(appended)
                state["done"] = True
            return orig(path, stream_key, after, *args, **kwargs)

        live_chat._read_after = growing
        try:
            raced = live_chat.handle_request(
                "tab-2bf8", 11256,
                {"key": first["streamKey"], "gen": first["fileId"],
                 "sig": first["endAnchor"], "after": first["endOffset"]},
                config_home=self.cfg, descendants={self.gw_pid})
        finally:
            live_chat._read_after = orig
        self.assertTrue(raced["ok"])
        self.assertFalse(raced["reset"])
        self.assertLessEqual(raced["endOffset"], first["fileSize"],
                             "page offsets stay inside the stat snapshot prefix")
        # The signed anchor must match the returned offset on the next poll (no false rewrite reset).
        follow = live_chat.handle_request(
            "tab-2bf8", 11256,
            {"key": first["streamKey"], "gen": first["fileId"],
             "sig": raced["endAnchor"], "after": raced["endOffset"]},
            config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(follow["ok"])
        self.assertFalse(follow["reset"])
        self.assertIn("race appended", [e["text"] for e in follow["events"]])

    def test_truncation_and_bad_cursors(self):
        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        truncated = live_chat.handle_request(
            "tab-2bf8", 11256, {"key": first["streamKey"], "gen": first["fileId"],
                                "sig": first["endAnchor"], "after": first["fileSize"] + 50},
            config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(truncated["reset"])
        self.assertEqual(truncated["resetReason"], "truncated")
        self.assertTrue(truncated["events"])

        # A rewrite of bytes already behind the cursor must reset instead of emitting garbled events.
        raw = bytearray(open(self.leaf_path, "rb").read())
        pos = raw.find(b"parentUuid\":\"") + len(b"parentUuid\":\"")
        if pos <= 0 or pos >= len(raw):
            # fallback: mutate one byte inside the first JSON string value
            pos = raw.find(b"{") + 3
        raw[pos] = ord("0") if raw[pos] != ord("0") else ord("1")
        with open(self.leaf_path, "wb") as fh:
            fh.write(raw)
        rewritten = live_chat.handle_request(
            "tab-2bf8", 11256, {"key": first["streamKey"], "gen": first["fileId"],
                                "sig": first["endAnchor"], "after": first["endOffset"]},
            config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(rewritten["reset"])
        self.assertIn(rewritten["resetReason"], ("rewritten", "file-changed"))
        self.assertTrue(rewritten["events"])

    def test_file_replacement_changes_generation_and_resets(self):
        first = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg, descendants={self.gw_pid})
        old_gen = first["fileId"]
        # replace the transcript with a new file (new inode/creation identity)
        replacement = os.path.join(self.tmp, "replacement.jsonl")
        with open(replacement, "wb") as fh:
            fh.write(json.dumps({"type": "user", "uuid": "replace-u1",
                                 "message": {"role": "user", "content": "replacement content"}}).encode() + b"\n")
        os.replace(replacement, self.leaf_path)
        replaced = live_chat.handle_request(
            "tab-2bf8", 11256, {"key": first["streamKey"], "gen": old_gen,
                                "sig": first["endAnchor"], "after": first["endOffset"]},
            config_home=self.cfg, descendants={self.gw_pid})
        self.assertTrue(replaced["reset"])
        self.assertEqual(replaced["resetReason"], "file-changed")
        self.assertNotEqual(replaced["fileId"], old_gen)
        self.assertEqual([e["text"] for e in replaced["events"]], ["replacement content"])

        bad = live_chat.handle_request("tab-2bf8", 11256, {"after": "not-a-number"},
                                       config_home=self.cfg, descendants={self.gw_pid})
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["code"], "bad-cursor")
        both = live_chat.handle_request("tab-2bf8", 11256, {"after": 1, "before": 100},
                                        config_home=self.cfg, descendants={self.gw_pid})
        self.assertFalse(both["ok"])
        self.assertEqual(both["code"], "bad-cursor")

    def test_security_unregistered_gateway_and_path_escape_rejected(self):
        nope = live_chat.handle_request("tab-9999", 11256, {}, config_home=self.cfg, descendants=set())
        self.assertFalse(nope["ok"])
        self.assertEqual(nope["code"], "no-gateway-session")

        # A family member pointing outside <config>/projects must be refused.
        evil_sid = "evilsid-aaaa-4a00-8000-000000000001"
        with open(os.path.join(self.tmp, "outside.jsonl"), "w", encoding="utf-8") as fh:
            fh.write("{}\n")
        fam_path = os.path.join(self.cfg, "leaf-families", self.root_sid + ".json")
        with open(fam_path, "r", encoding="utf-8") as fh:
            fam = json.load(fh)
        fam["members"].append({"sessionId": evil_sid, "number": 14, "name": "evil",
                               "transcriptPath": os.path.join(self.tmp, "outside.jsonl")})
        with open(fam_path, "w", encoding="utf-8") as fh:
            json.dump(fam, fh)
        self._write_json(os.path.join(self.cfg, "leaf-families", "index", evil_sid + ".json"),
                         {"rootSessionId": self.root_sid})
        self._set_viewer(evil_sid, updated="2027-01-01T23:10:00Z")
        r = self._resolve()
        # Fail closed on the selected leaf instead of silently substituting the root transcript.
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "unresolved-leaf")
        self.assertNotIn("transcriptPath", r)

    def test_missing_transcript_reports_unresolved(self):
        os.remove(self.root_path)
        fam_path = os.path.join(self.cfg, "leaf-families", self.root_sid + ".json")
        with open(fam_path, "r", encoding="utf-8") as fh:
            fam = json.load(fh)
        fam["members"][0]["transcriptPath"] = os.path.join(self.proj, "does-not-exist.jsonl")
        with open(fam_path, "w", encoding="utf-8") as fh:
            json.dump(fam, fh)
        os.remove(self.leaf_path)
        r = self._resolve()
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "unresolved-leaf")

        # With no viewer marker (selected root) a missing root transcript is unresolved-transcript.
        self._set_viewer(self.proc_sid)
        r2 = self._resolve()
        self.assertFalse(r2["ok"])
        self.assertEqual(r2["code"], "unresolved-transcript")

    def test_ambiguous_gateway_and_stale_session_token_fail_closed(self):
        other_pid = self.gw_pid + 1
        self._write_json(os.path.join(self.cfg, "gateway-sessions", "other-session.json"), {
            "peer": {"sessionId": "11111111-2222-4333-8444-555555555555", "pid": other_pid,
                     "status": "idle"},
        })
        r = live_chat.resolve_transcript(11256, descendants={self.gw_pid, other_pid}, config_home=self.cfg)
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "ambiguous-gateway")
        stale = live_chat.handle_request("tab-2bf8", 11256, {}, config_home=self.cfg,
                                        descendants={self.gw_pid}, expected_start_token="deadbeef")
        self.assertFalse(stale["ok"])
        self.assertEqual(stale["code"], "stale-session")


class RealClassifierTests(unittest.TestCase):
    """Real records from live transcripts covering the non-operator user shapes Gemini flagged."""

    @classmethod
    def setUpClass(cls):
        live_chat.reset_caches()
        path = os.path.join(HERE, "fixtures", "har61-classifier-records.jsonl")
        with open(path, "rb") as fh:
            raw = fh.read()
        cls.entries, _ = live_chat._split_complete_lines(raw, 0)
        cls.rows = live_chat._normalize_lines(cls.entries, "classifier|stream")
        cls.events = [e for e, _s, _x in cls.rows]

    def test_stop_hook_peer_is_peer_not_system_or_user(self):
        peers = [e for e in self.events if e["role"] == "peer" and e["peer"].get("sender") == "chron"]
        self.assertGreaterEqual(len(peers), 1, "Stop-hook delivered Gateway peer must parse as peer")
        self.assertEqual(peers[0]["peer"]["kind"], "request")
        self.assertIn("Persistent chron", peers[0]["peer"]["summary"])
        self.assertFalse(any(e["role"] == "user" and "Stop hook feedback" in e["text"] for e in self.events))

    def test_questions_rail_is_system_rail_not_operator(self):
        rails = [e for e in self.events if e["role"] == "system" and e.get("kind") == "rail"]
        self.assertEqual(len(rails), 1)
        self.assertIn("Questions rail update", rails[0]["text"])
        self.assertEqual(rails[0]["systemKind"], "rail")

    def test_duplicate_message_id_text_blocks_collapse_to_one_event(self):
        # Real records 217/272 in leaf 674546f0: same message.id/timestamp/text, fresh record uuids.
        assistant_text = [e for e in self.events if e["role"] == "assistant" and "msg_011CiRbsMSnm8hf4fhhSismm" in e["id"]]
        self.assertEqual(len(assistant_text), 1, "replayed identical assistant block renders once")
        self.assertIn("On it. I'll merge the PR", assistant_text[0]["text"])

    def test_stop_hook_multi_peer_batch_splits_into_peer_events(self):
        multi = [e for e in self.events if e["role"] == "peer" and e["peer"].get("sender") == "Leaf 5: archor"]
        self.assertGreaterEqual(len(multi), 1)
        leaf5box = [e for e in self.events if e["role"] == "peer" and e["peer"].get("sender", "").startswith("Leaf 5: box")]
        self.assertGreaterEqual(len(leaf5box), 1, "second peer in a batched Stop-hook record is its own peer event")
        self.assertTrue(all(e["role"] != "user" for e in self.events if "Gateway peer" in e["text"]))

    def test_synthetic_heartbeat_leaf_wire_sidechain_and_redaction(self):
        live_chat.reset_caches()
        raw_lines = [
            json.dumps({"type": "user", "uuid": "hb-1", "timestamp": "2027-01-01T00:00:00Z",
                        "message": {"role": "user", "content": "[heartbeat] wake up and check"}}),
            json.dumps({"type": "user", "uuid": "leaf-1", "timestamp": "2027-01-01T00:00:01Z",
                        "message": {"role": "user", "content": "Message from Leaf 21: report is ready\nLEAF_REPORT_BACK_LINE do not reply"}}),
            json.dumps({"type": "assistant", "uuid": "side-1", "isSidechain": True, "timestamp": "2027-01-01T00:00:02Z",
                        "message": {"id": "m-side", "role": "assistant", "content": [{"type": "text", "text": "subagent only"}]}}),
            json.dumps({"type": "user", "uuid": "sec-1", "timestamp": "2027-01-01T00:00:03Z",
                        "message": {"role": "user", "content": "curl -H 'Authorization: Bearer abcdefghijklmnop123456' --token=supersecret sk-ant-abcdef1234567890"}}),
        ]
        entries = [(i, line.encode()) for i, line in enumerate(raw_lines)]
        events = [e for e, _s, _x in live_chat._normalize_lines(entries, "classifier|synthetic")]
        by_uuid = {e["id"].split("#")[0]: e for e in events}
        self.assertEqual(by_uuid["hb-1"]["role"], "system")
        self.assertEqual(by_uuid["hb-1"]["kind"], "heartbeat")
        self.assertEqual(by_uuid["leaf-1"]["role"], "peer")
        self.assertEqual(by_uuid["leaf-1"]["peer"]["kind"], "leaf")
        self.assertEqual(by_uuid["leaf-1"]["peer"]["sender"], "Leaf 21")
        self.assertNotIn("LEAF_REPORT_BACK_LINE", by_uuid["leaf-1"]["text"])
        self.assertFalse(any("subagent only" in e["text"] for e in events), "sidechain records are dropped")
        sec = by_uuid["sec-1"]["text"]
        self.assertNotIn("abcdefghijklmnop123456", sec)
        self.assertNotIn("supersecret", sec)
        self.assertNotIn("sk-ant-abcdef1234567890", sec)
        self.assertIn("[redacted]", sec)

    def test_base64_image_blocks_are_summarized_not_inlined(self):
        live_chat.reset_caches()
        blob = "A" * 50000
        rec = {"type": "user", "uuid": "img-1", "timestamp": "2027-01-01T00:00:04Z",
               "message": {"role": "user", "content": [
                   {"type": "tool_result", "tool_use_id": "t1",
                    "content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": blob}}]},
                   {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": blob}},
               ]}}
        events = [e for e, _s, _x in live_chat._normalize_lines([(0, json.dumps(rec).encode())], "classifier|img")]
        self.assertTrue(any(e["role"] == "tool" and "image/png" in e["text"] for e in events))
        self.assertTrue(any(e["role"] == "user" and "image/jpeg" in e["text"] for e in events))
        self.assertFalse(any("AAAA" * 100 in e["text"] for e in events))


class HardeningTests(unittest.TestCase):
    def setUp(self):
        live_chat.reset_caches()
        self.tmp = tempfile.mkdtemp(prefix="har61-hardening-")
        self.path = os.path.join(self.tmp, "t.jsonl")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, raw_lines):
        data = b"".join((line if isinstance(line, bytes) else json.dumps(line).encode()) + b"\n"
                        for line in raw_lines)
        with open(self.path, "wb") as fh:
            fh.write(data)
        entries, _ = live_chat._split_complete_lines(data, 0)
        return entries

    def test_streamed_chunks_coalesce_by_message_id_and_replay_once(self):
        def chunk(kind, text, stop=None):
            return {"type": "assistant", "uuid": "u-" + kind + "-" + text[:4], "timestamp": "2027-01-01T10:00:00Z",
                    "message": {"id": "msg_stream_A", "role": "assistant", "stop_reason": stop,
                                "content": [{"type": kind, ("thinking" if kind == "thinking" else "text"): text}]}}
        stream = [
            chunk("thinking", "Let me "), chunk("text", "Dismissed"),
            chunk("thinking", "check."), chunk("text", " the standing chron", "end_turn"),
        ]
        entries = self._write(stream + stream)  # exact replay later in the file (separate message run)
        events = [e for e, _s, _x in live_chat._normalize_lines(entries, "stream|chunks")]
        self.assertEqual([e["role"] for e in events], ["thought", "assistant"])
        self.assertEqual(events[0]["text"], "Let me check.")
        self.assertEqual(events[1]["text"], "Dismissed the standing chron")
        self.assertEqual(len({e["id"] for e in events}), 2, "replayed stream chunks keep one stable id each")

        # A single record with two identical text blocks must NOT collapse into one event.
        rec = {"type": "assistant", "uuid": "u-repeat", "timestamp": "2027-01-01T10:01:00Z",
               "message": {"id": "msg_repeat_B", "role": "assistant", "content": [
                   {"type": "text", "text": "same words"}, {"type": "text", "text": "same words"}]}}
        events2 = [e for e, _s, _x in live_chat._normalize_lines([(0, json.dumps(rec).encode())], "stream|repeat")]
        self.assertEqual([e["role"] for e in events2], ["assistant", "assistant"])
        self.assertNotEqual(events2[0]["id"], events2[1]["id"])
        self.assertEqual([e["text"] for e in events2], ["same words", "same words"])

    def test_read_after_torn_trailing_keeps_complete_events_and_wakes_on_completion(self):
        complete = json.dumps({"type": "user", "uuid": "complete-1",
                               "message": {"role": "user", "content": "complete first"}}).encode() + b"\n"
        torn_head = b'{"type":"assistant","uuid":"torn-1","message":{"role":"assistant","content":[{"type":"text","text":"torn event"}]}'
        with open(self.path, "wb") as fh:
            fh.write(complete + torn_head)
        page = live_chat._read_after(self.path, "torn|k", 0, max_bytes=5000)
        self.assertEqual([e["text"] for e in page["events"]], ["complete first"])
        self.assertFalse(page["hasNewer"], "incomplete trailing bytes must not spin-poll")
        self.assertEqual(page["endOffset"], len(complete))
        with open(self.path, "ab") as fh:
            fh.write(b"}\n")
        poll = live_chat._read_after(self.path, "torn|k", page["endOffset"], max_bytes=5000)
        self.assertEqual([e["text"] for e in poll["events"]], ["torn event"])
        self.assertFalse(poll["reset"])

    def test_preserved_tail_copies_dropped_and_list_user_blocks_classified(self):
        records = [
            {"type": "assistant", "uuid": "assist-keep", "isPreservedTailCopy": False,
             "message": {"id": "msg_tail_A", "role": "assistant",
                         "content": [{"type": "text", "text": "assistant content"}]}},
            {"type": "assistant", "uuid": "assist-copy", "isPreservedTailCopy": True,
             "message": {"id": "msg_tail_A", "role": "assistant",
                         "content": [{"type": "text", "text": "assistant content"}]}},
            {"type": "user", "uuid": "user-copy", "isPreservedTailCopy": True,
             "message": {"role": "user", "content": "preserved operator copy must drop"}},
            {"type": "user", "uuid": "list-meta", "message": {"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>runtime note</system-reminder>"},
                {"type": "text", "text": "[Request interrupted by user for tool use]"},
                {"type": "text", "text": "Message from Leaf 9: peer results"},
                {"type": "text", "text": "real operator prompt"},
            ]}},
            {"type": "user", "uuid": "list-meta-flag", "isMeta": True,
             "message": {"role": "user", "content": [{"type": "text", "text": "internal meta"}]}},
        ]
        entries = [(i, json.dumps(rec).encode()) for i, rec in enumerate(records)]
        events = [e for e, _s, _x in live_chat._normalize_lines(entries, "tail|classifier")]
        self.assertFalse(any("preserved operator copy" in e["text"] for e in events))
        self.assertEqual([e["text"] for e in events if e["role"] == "assistant"], ["assistant content"])
        users = [e["text"] for e in events if e["role"] == "user"]
        self.assertEqual(users, ["real operator prompt"])
        self.assertTrue(any(e["role"] == "system" and "runtime note" in e["text"] for e in events))
        self.assertTrue(any(e["role"] == "system" and "Request interrupted" in e["text"] for e in events))
        self.assertTrue(any(e["role"] == "peer" and e["peer"].get("sender") == "Leaf 9" for e in events))
        self.assertTrue(any(e["role"] == "system" and "internal meta" in e["text"] for e in events))

    def test_peer_payload_allowlisted_redacted_and_bounded(self):
        raw_peer = "\n".join([
            'Gateway peer message from "agent" (peer-session-1)',
            "Kind: message",
            "Message ID: m-1",
            "Reply-to: r-1",
            "Summary: token=supersecret " + ("S" * 900),
            "",
            "body Authorization: Bearer abcdefghijklmnop password=\"hunter2\" sk-ant-abcdef1234567890 " + ("B" * 5000),
        ])
        rec = {"type": "user", "uuid": "peer-raw", "timestamp": "2027-01-01T10:02:00Z",
               "message": {"role": "user", "content": raw_peer}}
        events = [e for e, _s, _x in live_chat._normalize_lines([(0, json.dumps(rec).encode())], "peer|raw")]
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertEqual(ev["role"], "peer")
        peer = ev["peer"]
        self.assertNotIn("text", peer, "nested peer metadata never forwards the raw body")
        self.assertNotIn("supersecret", json.dumps(peer))
        self.assertNotIn("abcdefghijklmnop", json.dumps(peer))
        self.assertLessEqual(len(peer["summary"]), 300)
        self.assertNotIn("sk-ant-abcdef1234567890", ev["text"])
        self.assertNotIn("hunter2", ev["text"])
        self.assertLessEqual(len(ev["text"]), live_chat.MAX_EVENT_TEXT + 100)

        # Quoted JSON credential keys in tool inputs are redacted too.
        tool_rec = {"type": "assistant", "uuid": "u-tool-secret", "timestamp": "2027-01-01T10:03:00Z",
                    "message": {"id": "msg_tool_secret", "role": "assistant", "content": [
                        {"type": "tool_use", "id": "toolu_secret", "name": "Bash",
                         "input": {"password": "hunter2", "api_key": "sk-ant-abcdef1234567890", "cmd": "echo hi"}}]}}
        tool_events = [e for e, _s, _x in live_chat._normalize_lines(
            [(0, json.dumps(tool_rec).encode())], "tool|secret")]
        self.assertEqual(len(tool_events), 1)
        self.assertNotIn("hunter2", tool_events[0]["input"])
        self.assertNotIn("sk-ant-abcdef1234567890", tool_events[0]["input"])
        self.assertNotIn("hunter2", tool_events[0]["text"])

    def test_bounded_scan_and_oversized_forward_gap_without_midline_cursor(self):
        # Shrink bounds for a deterministic small test.
        old_record, old_scan, old_events = (live_chat.MAX_RECORD_BYTES, live_chat.MAX_LINE_SCAN_BYTES,
                                            live_chat.MAX_PAGE_EVENTS)
        live_chat.MAX_RECORD_BYTES = 200
        live_chat.MAX_LINE_SCAN_BYTES = 300
        live_chat.MAX_PAGE_EVENTS = 4
        try:
            huge = json.dumps({"type": "user", "uuid": "huge-1",
                               "message": {"role": "user", "content": "X" * 1000}}).encode()
            normal = json.dumps({"type": "user", "uuid": "after-1",
                                 "message": {"role": "user", "content": "after huge"}}).encode()
            with open(self.path, "wb") as fh:
                fh.write(huge + b"\n" + normal + b"\n")
            self.assertIsNone(live_chat._line_start_at_or_before(self.path, len(huge)))
            tail = live_chat._read_tail(self.path, "k", max_bytes=5000)
            self.assertTrue(any(e.get("kind") == "gap" for e in tail["events"]))
            self.assertTrue(any(e.get("text") == "after huge" for e in tail["events"]))

            # Forward oversized record: skip to the newline, never leave a cursor inside the huge line.
            page = live_chat._read_after(self.path, "k", 0, max_bytes=5000)
            self.assertTrue(any(e.get("kind") == "gap" for e in page["events"]))
            self.assertEqual(page["endOffset"], len(huge) + 1 + len(normal) + 1)
            self.assertTrue(any(e.get("text") == "after huge" for e in page["events"]))

            # A record with more blocks than the page budget is explicitly capped with a gap event.
            live_chat.MAX_RECORD_BYTES = 4096
            blocks = [{"type": "text", "text": "t%d" % i} for i in range(10)]
            big = {"type": "assistant", "uuid": "u-many", "timestamp": "2027-01-01T10:05:00Z",
                   "message": {"id": "msg_many_C", "role": "assistant", "content": blocks}}
            evs = [e for e, _s, _x in live_chat._normalize_lines(
                [(0, json.dumps(big).encode())], "cap|events")]
            self.assertLessEqual(len(evs), live_chat.MAX_PAGE_EVENTS)
            self.assertEqual(evs[-1]["kind"], "gap")
            self.assertIn("Omitted", evs[-1]["text"])
        finally:
            live_chat.MAX_RECORD_BYTES = old_record
            live_chat.MAX_LINE_SCAN_BYTES = old_scan
            live_chat.MAX_PAGE_EVENTS = old_events


class StreamingRevisionTests(unittest.TestCase):
    def _assistant(self, mid, text, stop=None):
        return {"type": "assistant", "uuid": "u-" + mid + "-" + str(len(text)),
                "timestamp": "2027-01-01T10:00:00Z",
                "message": {"id": mid, "role": "assistant",
                            "content": [{"type": "text", "text": text}],
                            "stop_reason": stop}}

    def _user(self, text):
        return {"type": "user", "uuid": "u-user-" + text, "timestamp": "2027-01-01T09:59:00Z",
                "message": {"role": "user", "content": text}}

    def test_growing_assistant_run_is_deferred_then_emitted_complete(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            with open(path, "wb") as fh:
                fh.write((json.dumps(self._assistant("msg_grow_C", "Hello")) + "\n").encode())
            p1 = live_chat._read_after(path, "grow|k", 0)
            self.assertEqual([e["id"] for e in p1["events"]], ["msg:msg_grow_C#text:0"])
            self.assertEqual(p1["events"][0]["text"], "Hello")
            self.assertEqual(p1["endOffset"], 0, "pinned at run start so the next poll re-reads the whole run")
            self.assertFalse(p1["hasNewer"])
            with open(path, "ab") as fh:
                fh.write((json.dumps(self._assistant("msg_grow_C", " world")) + "\n").encode())
            p2 = live_chat._read_after(path, "grow|k", p1["endOffset"])
            self.assertEqual([e["id"] for e in p2["events"]], ["msg:msg_grow_C#text:0"])
            self.assertEqual(p2["events"][0]["text"], "Hello world")
            self.assertEqual(p2["endOffset"], 0)
            with open(path, "ab") as fh:
                fh.write((json.dumps(self._assistant("msg_grow_C", "!", "end_turn")) + "\n").encode())
            p3 = live_chat._read_after(path, "grow|k", p2["endOffset"])
            self.assertEqual(len(p3["events"]), 1)
            ev = p3["events"][0]
            self.assertEqual(ev["id"], "msg:msg_grow_C#text:0")
            self.assertEqual(ev["text"], "Hello world!")
            self.assertEqual(p3["endOffset"], os.path.getsize(path))
            self.assertFalse(p3["hasNewer"])
            p4 = live_chat._read_after(path, "grow|k", p3["endOffset"])
            self.assertEqual(p4["events"], [])

            # A complete earlier user event plus the reconstructed partial trailing run, cursor pinned.
            with open(path, "ab") as fh:
                fh.write((json.dumps(self._user("done first")) + "\n").encode())
                fh.write((json.dumps(self._assistant("msg_grow_D", "partial")) + "\n").encode())
            p5 = live_chat._read_after(path, "grow|k", p4["endOffset"])
            self.assertEqual([e["role"] for e in p5["events"]], ["user", "assistant"])
            self.assertEqual(p5["events"][-1]["text"], "partial")
            self.assertLess(p5["endOffset"], os.path.getsize(path))
        finally:
            try: os.remove(path)
            except OSError: pass

    def test_eof_stop_reason_null_turn_is_visible_and_gap_after_partial_does_not_rollback(self):
        live_chat.reset_caches()
        old_record = live_chat.MAX_RECORD_BYTES
        old_scan = live_chat.MAX_LINE_SCAN_BYTES
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            # A finalized content-block record with stop_reason null (approval/idle EOF) must be visible.
            with open(path, "wb") as fh:
                fh.write((json.dumps(self._assistant("msg_eof_C", "approval prompt text")) + "\n").encode())
            tail = live_chat._read_tail(path, "eof|k")
            self.assertTrue(any(e.get("text") == "approval prompt text" for e in tail["events"]),
                            "stop_reason null turn at EOF is emitted, not hidden")
            self.assertEqual(tail["endOffset"], 0, "tail cursor pinned at run start for revision growth")
            live_chat.reset_caches()
            # An oversized gap AFTER a partial run must not roll the cursor back or repeat the gap.
            live_chat.MAX_RECORD_BYTES = 400
            live_chat.MAX_LINE_SCAN_BYTES = 1000
            with open(path, "wb") as fh:
                fh.write((json.dumps(self._assistant("msg_gap_C", "before gap")) + "\n").encode())
                fh.write(b'{"type":"attachment","data":"' + b"Z" * 600 + b'"}\n')
            p1 = live_chat._read_after(path, "gaprun|k", 0, file_id="f1")
            self.assertTrue(any(e.get("text") == "before gap" for e in p1["events"]),
                            "partial run before gap is returned: " + json.dumps(p1["events"])[:300])
            self.assertTrue(any(e.get("kind") == "gap" for e in p1["events"]),
                            "oversized gap is reported")
            self.assertEqual(p1["endOffset"], os.path.getsize(path), "cursor advances past the gap (no rollback)")
            p2 = live_chat._read_after(path, "gaprun|k", p1["endOffset"], file_id="f1")
            self.assertEqual(p2["events"], [], "no duplicate gap or replayed run on the next poll")
            self.assertEqual(p2["endOffset"], p1["endOffset"])
        finally:
            live_chat.MAX_RECORD_BYTES = old_record
            live_chat.MAX_LINE_SCAN_BYTES = old_scan
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_completed_assistant_run_larger_than_hard_cap_is_assembled_progressively(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            chunks = []
            with open(path, "wb") as fh:
                for i in range(90):
                    piece = ("p%03d-" % i) + "x" * 800
                    chunks.append(piece)
                    stop = "end_turn" if i == 89 else None
                    fh.write((json.dumps(self._assistant("msg_huge_C", piece, stop)) + "\n").encode())
                fh.write((json.dumps(self._user("after huge assistant run")) + "\n").encode())
            full_text = "".join(chunks)
            cursor = 0
            last_cursor = -1
            revisions = []
            saw_tail = False
            for _ in range(12):
                page = live_chat._read_after(path, "huge-run|k", cursor, max_bytes=5000, max_events=500,
                                             file_id="file-A")
                self.assertGreaterEqual(page["endOffset"], cursor)
                cursor = page["endOffset"]
                for ev in page["events"]:
                    if ev.get("id") == "msg:msg_huge_C#text:0":
                        revisions.append(ev["text"])
                    if ev.get("text") == "after huge assistant run":
                        saw_tail = True
                if saw_tail:
                    break
                self.assertGreater(cursor, last_cursor, "cursor advances through a run larger than the hard cap")
                last_cursor = cursor
            self.assertTrue(revisions, "large streaming run produces revisions instead of stalling")
            self.assertEqual(revisions[-1], live_chat._clean_text(full_text),
                             "final revision reconstructs the complete run (capped text matches clean_text)")
            self.assertTrue(saw_tail, "messages after the huge completed run become visible")
            self.assertEqual(cursor, os.path.getsize(path))
            snaps = live_chat._ASSIST_RUNS.get(("huge-run|k", "file-A"), {})
            self.assertLessEqual(len(snaps), live_chat.MAX_RUN_CHECKPOINTS)
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_progressive_checkpoints_are_replay_safe_and_survive_a_second_viewer(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            chunks = []
            with open(path, "wb") as fh:
                for i in range(90):
                    piece = ("q%03d-" % i) + "y" * 800
                    chunks.append(piece)
                    stop = "end_turn" if i == 89 else None
                    fh.write((json.dumps(self._assistant("msg_replay_C", piece, stop)) + "\n").encode())
                fh.write((json.dumps(self._user("after replay run")) + "\n").encode())
            full_text = live_chat._clean_text("".join(chunks))
            p1 = live_chat._read_after(path, "replay|k", 0, max_bytes=5000, max_events=500, file_id="file-A")
            cursor1 = p1["endOffset"]
            self.assertGreater(cursor1, 0)
            self.assertLess(cursor1, os.path.getsize(path))
            # Lost first response: replaying the exact same cursor produces the same partial revision.
            p1_again = live_chat._read_after(path, "replay|k", 0, max_bytes=5000, max_events=500, file_id="file-A")
            self.assertEqual([e["text"] for e in p1_again["events"] if e.get("id") == "msg:msg_replay_C#text:0"],
                             [e["text"] for e in p1["events"] if e.get("id") == "msg:msg_replay_C#text:0"])
            self.assertEqual(p1_again["endOffset"], cursor1)
            # A second viewer's initial tail must not clear the first viewer's checkpoint.
            tail = live_chat._read_tail(path, "replay|k")
            self.assertTrue(tail["events"])
            # Lost continuation response: retrying cursor1 twice yields the same complete revision.
            p2 = live_chat._read_after(path, "replay|k", cursor1, max_bytes=5000, max_events=500, file_id="file-A")
            p2_again = live_chat._read_after(path, "replay|k", cursor1, max_bytes=5000, max_events=500, file_id="file-A")
            ev2 = [e for e in p2["events"] if e.get("id") == "msg:msg_replay_C#text:0"]
            ev2_again = [e for e in p2_again["events"] if e.get("id") == "msg:msg_replay_C#text:0"]
            self.assertEqual(len(ev2), 1)
            self.assertEqual(ev2[0]["text"], full_text)
            self.assertEqual(ev2_again, ev2)
            self.assertEqual(p2_again["endOffset"], p2["endOffset"])
            self.assertTrue(any(e.get("text") == "after replay run" for e in p2["events"]))
            self.assertEqual(p2["endOffset"], os.path.getsize(path))
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_two_consecutive_streamed_runs_across_page_boundaries_keep_both_prefixes(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            a_chunks = []
            with open(path, "wb") as fh:
                for i in range(80):
                    piece = ("a%03d-" % i) + "z" * 900
                    a_chunks.append(piece)
                    fh.write((json.dumps(self._assistant("msg_two_A", piece)) + "\n").encode())
            p1 = live_chat._read_after(path, "two|k", 0, max_bytes=5000, max_events=500, file_id="file-A")
            cursor1 = p1["endOffset"]
            self.assertGreater(cursor1, 0)
            self.assertLess(cursor1, os.path.getsize(path))
            b_chunks = ["Bprefix-one", "Bprefix-two"]
            with open(path, "ab") as fh:
                for i in range(80, 90):
                    piece = ("a%03d-" % i) + "z" * 900
                    a_chunks.append(piece)
                    stop = "end_turn" if i == 89 else None
                    fh.write((json.dumps(self._assistant("msg_two_A", piece, stop)) + "\n").encode())
                b_start = fh.tell()
                for piece in b_chunks:
                    fh.write((json.dumps(self._assistant("msg_two_B", piece)) + "\n").encode())
            p2 = live_chat._read_after(path, "two|k", cursor1, max_bytes=5000, max_events=500, file_id="file-A")
            a_ev = [e for e in p2["events"] if e.get("id") == "msg:msg_two_A#text:0"]
            b_ev = [e for e in p2["events"] if e.get("id") == "msg:msg_two_B#text:0"]
            self.assertEqual(a_ev[-1]["text"], live_chat._clean_text("".join(a_chunks)))
            self.assertTrue(b_ev, "second incomplete run is emitted as a partial revision")
            self.assertTrue(b_ev[-1]["text"].startswith("Bprefix-one"))
            self.assertIn("Bprefix-two", b_ev[-1]["text"])
            self.assertTrue(p2["endOffset"] in (b_start, os.path.getsize(path)),
                            "second run is either pinned at its start or advanced with a checkpoint: %r" % p2["endOffset"])
            with open(path, "ab") as fh:
                fh.write((json.dumps(self._assistant("msg_two_B", "!", "end_turn")) + "\n").encode())
            p3 = live_chat._read_after(path, "two|k", p2["endOffset"], max_bytes=5000, max_events=500, file_id="file-A")
            b_ev3 = [e for e in p3["events"] if e.get("id") == "msg:msg_two_B#text:0"]
            self.assertEqual(len(b_ev3), 1)
            self.assertEqual(b_ev3[0]["text"], "Bprefix-oneBprefix-two!",
                             "second run keeps its prefix when it completes")
            self.assertEqual(p3["endOffset"], os.path.getsize(path))
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_replacement_during_oversized_skip_does_not_inherit_old_progress(self):
        live_chat.reset_caches()
        old_record = live_chat.MAX_RECORD_BYTES
        old_scan = live_chat.MAX_LINE_SCAN_BYTES
        live_chat.MAX_RECORD_BYTES = 256
        live_chat.MAX_LINE_SCAN_BYTES = 80
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            with open(path, "wb") as fh:
                fh.write(b'{"type":"attachment","data":"' + b"A" * 440 + b'"}')  # 480 bytes, no newline
            for _ in range(4):
                page = live_chat._read_after(path, "replace|k", 0, file_id="old-file")
                self.assertEqual(page["endOffset"], 0)
            # Progress for old-file is now at byte 320. Replace the transcript with a shorter huge line
            # whose newline (byte 300) is before that stale cursor, followed by a normal message.
            with open(path, "wb") as fh:
                fh.write(b'{"type":"attachment","data":"' + b"B" * 280 + b'"}\n')
                fh.write((json.dumps(self._user("after replacement")) + "\n").encode())
            got = []
            cursor = 0
            for _ in range(10):
                page = live_chat._read_after(path, "replace|k", cursor, file_id="new-file")
                cursor = page["endOffset"]
                got.extend(page["events"])
                if any(e.get("text") == "after replacement" for e in got):
                    break
            self.assertTrue(any(e.get("text") == "after replacement" for e in got),
                            "new file identity starts a fresh skip instead of inheriting stale progress: "
                            + json.dumps(got)[:300])
            self.assertTrue(any(e.get("kind") == "gap" for e in got))
        finally:
            live_chat.MAX_RECORD_BYTES = old_record
            live_chat.MAX_LINE_SCAN_BYTES = old_scan
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_resumable_oversized_line_skip_preserves_later_messages(self):
        live_chat.reset_caches()
        old_record = live_chat.MAX_RECORD_BYTES
        old_scan = live_chat.MAX_LINE_SCAN_BYTES
        live_chat.MAX_RECORD_BYTES = 256
        live_chat.MAX_LINE_SCAN_BYTES = 80
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            huge = b'{"type":"attachment","data":"' + b"A" * 380 + b'"}'  # no newline yet
            with open(path, "wb") as fh:
                fh.write(huge)
            page = live_chat._read_after(path, "huge|k", 0)
            self.assertEqual(page["events"], [])
            self.assertEqual(page["endOffset"], 0, "cursor never advances into the middle of the huge line")
            self.assertFalse(page["hasNewer"])
            with open(path, "ab") as fh:
                fh.write(b"\n")
                fh.write((json.dumps(self._user("after huge")) + "\n").encode())
            # The skip budget is smaller than the line: resumable scans walk it in bounded steps and
            # still emit the valid message after the newline.
            got = []
            cursor = 0
            for _ in range(12):
                page = live_chat._read_after(path, "huge|k", cursor)
                cursor = page["endOffset"]
                got.extend(page["events"])
                if any(e.get("text") == "after huge" for e in got):
                    break
            names = [e.get("text") for e in got if e.get("role") == "system" and e.get("kind") == "gap"]
            self.assertTrue(names, "oversized line reported as explicit gap: " + json.dumps(got)[:300])
            self.assertTrue(any(e.get("text") == "after huge" for e in got),
                            "valid message after huge line preserved: " + json.dumps(got)[:300])
        finally:
            live_chat.MAX_RECORD_BYTES = old_record
            live_chat.MAX_LINE_SCAN_BYTES = old_scan
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass


class CheckpointRecoveryTests(unittest.TestCase):
    def _assistant(self, mid, text, stop=None):
        return {"type": "assistant", "uuid": "u-" + mid + "-" + str(len(text)),
                "timestamp": "2027-01-01T10:00:00Z",
                "message": {"id": mid, "role": "assistant",
                            "content": [{"type": "text", "text": text}],
                            "stop_reason": stop}}

    def _user(self, text):
        return {"type": "user", "uuid": "u-" + text[:8],
                "timestamp": "2027-01-01T10:00:00Z",
                "message": {"role": "user", "content": text}}

    def test_restarted_mid_run_without_checkpoint_rebuilds_full_prefix_not_suffix(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            chunks = []
            with open(path, "wb") as fh:
                for i in range(80):
                    piece = ("r%03d-" % i) + "x" * 900
                    chunks.append(piece)
                    fh.write((json.dumps(self._assistant("msg_rebuild_C", piece)) + "\n").encode())
            p1 = live_chat._read_after(path, "rebuild|k", 0, max_bytes=5000, max_events=500, file_id="fA")
            cursor1 = p1["endOffset"]
            self.assertGreater(cursor1, 0)
            self.assertLess(cursor1, os.path.getsize(path))
            # Simulate a muxd restart/eviction losing every checkpoint while the cursor is mid-run.
            live_chat._drop_run_checkpoint(("rebuild|k", "fA"), cursor1)
            with open(path, "ab") as fh:
                for i in range(80, 90):
                    piece = ("r%03d-" % i) + "x" * 900
                    chunks.append(piece)
                    stop = "end_turn" if i == 89 else None
                    fh.write((json.dumps(self._assistant("msg_rebuild_C", piece, stop)) + "\n").encode())
            p2 = live_chat._read_after(path, "rebuild|k", cursor1, max_bytes=5000, max_events=500,
                                       file_id="fA")
            self.assertIsNotNone(p2)
            self.assertEqual(p2.get("recoveredFromRunStart"), 0)
            ev = [e for e in p2["events"] if e.get("id") == "msg:msg_rebuild_C#text:0"]
            self.assertTrue(ev, "rebuilt revision emitted under the same stable id")
            self.assertTrue(ev[-1]["text"].startswith("r000-"),
                            "recovery starts at the validated run start, not at the suffix cursor")
            self.assertFalse(ev[-1]["text"].startswith("r02"), "suffix was not mistaken for a full message")
            full_text = live_chat._clean_text("".join(chunks))
            latest = ev[-1]["text"]
            cursor = p2["endOffset"]
            for _ in range(20):
                if latest == full_text:
                    break
                nxt = live_chat._read_after(path, "rebuild|k", cursor, max_bytes=5000, max_events=500,
                                            file_id="fA")
                self.assertIsNotNone(nxt)
                evn = [e for e in nxt["events"] if e.get("id") == "msg:msg_rebuild_C#text:0"]
                if evn:
                    latest = evn[-1]["text"]
                self.assertGreaterEqual(nxt["endOffset"], cursor)
                cursor = nxt["endOffset"]
            self.assertEqual(latest, full_text, "continuation after recovery reconstructs the complete run")
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_evicted_checkpoint_by_count_recovers_from_run_start(self):
        live_chat.reset_caches()
        old_max = live_chat.MAX_RUN_CHECKPOINTS
        live_chat.MAX_RUN_CHECKPOINTS = 1
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            chunks = []
            with open(path, "wb") as fh:
                for i in range(160):
                    piece = ("e%03d-" % i) + "y" * 800
                    chunks.append(piece)
                    fh.write((json.dumps(self._assistant("msg_evict_C", piece)) + "\n").encode())
            p1 = live_chat._read_after(path, "evict|k", 0, max_bytes=5000, max_events=500, file_id="fE")
            cursor1 = p1["endOffset"]
            self.assertGreater(cursor1, 0)
            self.assertLess(cursor1, os.path.getsize(path))
            # Force another checkpoint at the next cursor; the count bound evicts cursor1's checkpoint.
            p2 = live_chat._read_after(path, "evict|k", cursor1, max_bytes=5000, max_events=500, file_id="fE")
            self.assertGreater(p2["endOffset"], cursor1)
            self.assertNotIn(cursor1, live_chat._ASSIST_RUNS.get(("evict|k", "fE"), {}))
            with open(path, "ab") as fh:
                stop = self._assistant("msg_evict_C", "e160-final", "end_turn")
                chunks.append("e160-final")
                fh.write((json.dumps(stop) + "\n").encode())
            # A lost response retried at the evicted cursor rebuilds from the validated start.
            retried = live_chat._read_after(path, "evict|k", cursor1, max_bytes=300000, max_events=500,
                                            file_id="fE")
            self.assertEqual(retried.get("recoveredFromRunStart"), 0)
            ev = [e for e in retried["events"] if e.get("id") == "msg:msg_evict_C#text:0"]
            self.assertEqual(ev[-1]["text"], live_chat._clean_text("".join(chunks)))
        finally:
            live_chat.MAX_RUN_CHECKPOINTS = old_max
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_retained_checkpoint_bytes_are_bounded_and_oversized_snapshots_dropped(self):
        live_chat.reset_caches()
        old_key = live_chat.MAX_RUN_CHECKPOINT_BYTES
        old_total = live_chat.MAX_RUN_RETAINED_BYTES
        live_chat.MAX_RUN_CHECKPOINT_BYTES = 5000
        live_chat.MAX_RUN_RETAINED_BYTES = 7000
        try:
            key = ("bytes|k", "fB")
            builder = {"message_id": "msg_bytes", "ts": "", "think_segments": [],
                       "text_segments": ["x" * 2000], "items": [], "tool_ordinal": 0}
            for i in range(10):
                live_chat._store_run_checkpoint(key, i * 100, builder)
                self.assertLessEqual(live_chat._ASSIST_RUN_TOTAL_BYTES, live_chat.MAX_RUN_RETAINED_BYTES)
                self.assertLessEqual(sum(live_chat._ASSIST_RUN_BYTES.get(key, {}).values()),
                                     live_chat.MAX_RUN_CHECKPOINT_BYTES)
            snaps = live_chat._ASSIST_RUNS.get(key, {})
            self.assertGreater(len(snaps), 0)
            self.assertLess(len(snaps), 10, "old checkpoints evicted under byte pressure")
            kept = set(snaps.keys())
            self.assertIn(900, kept, "newest checkpoint retained")
            # A snapshot larger than the per-key budget is never retained.
            huge = {"message_id": "msg_huge_bytes", "ts": "", "think_segments": [],
                    "text_segments": ["z" * 6000], "items": [], "tool_ordinal": 0}
            self.assertIsNone(live_chat._store_run_checkpoint(key, 999, huge))
            self.assertNotIn(999, live_chat._ASSIST_RUNS.get(key, {}))
        finally:
            live_chat.MAX_RUN_CHECKPOINT_BYTES = old_key
            live_chat.MAX_RUN_RETAINED_BYTES = old_total
            live_chat.reset_caches()

    def test_unvalidated_partial_run_is_gap_or_reset_never_a_complete_suffix(self):
        live_chat.reset_caches()
        old_back = live_chat.MAX_RUN_BACK_BYTES
        live_chat.MAX_RUN_BACK_BYTES = 600
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            lines = []
            with open(path, "wb") as fh:
                for i in range(12):
                    piece = ("p%02d-" % i) + "u" * 220
                    rec = json.dumps(self._assistant("msg_partial_C", piece)) + "\n"
                    lines.append((fh.tell(), rec.encode()))
                    fh.write(rec.encode())
            # Cursor at a mid-run record with no checkpoint and the run start beyond walk-back.
            cursor_mid = lines[8][0]
            self.assertIsNone(live_chat._read_after(path, "partial|k", cursor_mid, max_bytes=5000,
                                                   max_events=500, file_id="fP"),
                              "no suffix event is emitted when the run start cannot be validated")
            # Tail that starts mid-run also shows a gap instead of a suffix assistant message.
            tail = live_chat._read_tail(path, "partial|k", max_bytes=3000)
            self.assertTrue(any(e.get("kind") == "gap" for e in tail["events"]),
                            "unvalidatable leading suffix is reported as a gap: " + json.dumps(tail["events"])[:300])
            self.assertFalse(any(e.get("id") == "msg:msg_partial_C#text:0" and e.get("role") == "assistant"
                                 for e in tail["events"]),
                             "suffix is not rendered as a complete assistant event")
        finally:
            live_chat.MAX_RUN_BACK_BYTES = old_back
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass


class CheckpointRecoveryFollowupTests(unittest.TestCase):
    def _assistant(self, mid, text, stop=None):
        return {"type": "assistant", "uuid": "u-" + mid + "-" + str(len(text)),
                "timestamp": "2027-01-01T10:00:00Z",
                "message": {"id": mid, "role": "assistant",
                            "content": [{"type": "text", "text": text}],
                            "stop_reason": stop}}

    def _user(self, text):
        return {"type": "user", "uuid": "u-" + text[:8],
                "timestamp": "2027-01-01T10:00:00Z",
                "message": {"role": "user", "content": text}}

    def test_trimmed_page_does_not_commit_a_checkpoint_past_its_end(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            with open(path, "wb") as fh:
                fh.write((json.dumps(self._user("earlier visible")) + "\n").encode())
                chunks = []
                for i in range(12):
                    piece = ("t%02d-" % i) + "v" * 500
                    chunks.append(piece)
                    fh.write((json.dumps(self._assistant("msg_trim_C", piece)) + "\n").encode())
            p1 = live_chat._read_after(path, "trim|k", 0, max_bytes=500, max_events=1, file_id="fT")
            self.assertEqual([e["text"] for e in p1["events"]], ["earlier visible"])
            self.assertLess(p1["endOffset"], os.path.getsize(path))
            self.assertFalse(live_chat._ASSIST_RUNS.get(("trim|k", "fT")),
                             "a checkpoint beyond the trimmed page end is not committed")
            p2 = live_chat._read_after(path, "trim|k", p1["endOffset"], max_bytes=500, max_events=500,
                                       file_id="fT")
            ev2 = [e for e in p2["events"] if e.get("id") == "msg:msg_trim_C#text:0"]
            self.assertTrue(ev2)
            self.assertTrue(ev2[-1]["text"].startswith("t00-"), "next poll restarts the run at its full prefix")
            with open(path, "ab") as fh:
                final = self._assistant("msg_trim_C", "t12-end", "end_turn")
                chunks.append("t12-end")
                fh.write((json.dumps(final) + "\n").encode())
            cursor = p2["endOffset"]
            latest = ev2[-1]["text"]
            for _ in range(10):
                if latest == live_chat._clean_text("".join(chunks)):
                    break
                p3 = live_chat._read_after(path, "trim|k", cursor, max_bytes=500, max_events=500, file_id="fT")
                ev3 = [e for e in p3["events"] if e.get("id") == "msg:msg_trim_C#text:0"]
                if ev3:
                    latest = ev3[-1]["text"]
                self.assertGreaterEqual(p3["endOffset"], cursor)
                cursor = p3["endOffset"]
            self.assertEqual(latest, live_chat._clean_text("".join(chunks)))
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_continuation_then_tool_result_and_new_run_keeps_new_run_prefix(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            a_chunks = []
            with open(path, "wb") as fh:
                for i in range(80):
                    piece = ("u%03d-" % i) + "w" * 800
                    a_chunks.append(piece)
                    fh.write((json.dumps(self._assistant("msg_ct_A", piece)) + "\n").encode())
            p1 = live_chat._read_after(path, "ct|k", 0, max_bytes=5000, max_events=500, file_id="fC")
            cursor1 = p1["endOffset"]
            self.assertGreater(cursor1, 0)
            self.assertLess(cursor1, os.path.getsize(path))
            b_chunks = ["B-new-one", "B-new-two"]
            with open(path, "ab") as fh:
                for i in range(80, 90):
                    piece = ("u%03d-" % i) + "w" * 800
                    a_chunks.append(piece)
                    stop = "end_turn" if i == 89 else None
                    fh.write((json.dumps(self._assistant("msg_ct_A", piece, stop)) + "\n").encode())
                fh.write((json.dumps({"type": "user", "uuid": "tool-result-1",
                                      "message": {"role": "user", "content": [
                                          {"type": "tool_result", "tool_use_id": "tid1", "content": "tool done"}]}}) + "\n").encode())
                for piece in b_chunks:
                    fh.write((json.dumps(self._assistant("msg_ct_B", piece)) + "\n").encode())
            p2 = live_chat._read_after(path, "ct|k", cursor1, max_bytes=5000, max_events=500, file_id="fC")
            a_ev = [e for e in p2["events"] if e.get("id") == "msg:msg_ct_A#text:0"]
            b_ev = [e for e in p2["events"] if e.get("id") == "msg:msg_ct_B#text:0"]
            self.assertEqual(a_ev[-1]["text"], live_chat._clean_text("".join(a_chunks)))
            self.assertTrue(b_ev, "new streaming run after a tool_result is emitted as a partial revision")
            self.assertTrue(b_ev[-1]["text"].startswith("B-new-one"))
            with open(path, "ab") as fh:
                fh.write((json.dumps(self._assistant("msg_ct_B", "!", "end_turn")) + "\n").encode())
            p3 = live_chat._read_after(path, "ct|k", p2["endOffset"], max_bytes=5000, max_events=500, file_id="fC")
            b_ev3 = [e for e in p3["events"] if e.get("id") == "msg:msg_ct_B#text:0"]
            self.assertEqual(b_ev3[-1]["text"], "B-new-oneB-new-two!")
            self.assertEqual(p3["endOffset"], os.path.getsize(path))
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass


class FenceTests(unittest.TestCase):
    def test_large_previous_record_does_not_hide_fresh_assistant_turn(self):
        live_chat.reset_caches()
        fd, path = tempfile.mkstemp(suffix=".jsonl")
        os.close(fd)
        try:
            with open(path, "wb") as fh:
                huge = {"type": "user", "uuid": "huge-tool", "timestamp": "2027-01-01T10:00:00Z",
                        "message": {"role": "user", "content": [
                            {"type": "tool_result", "tool_use_id": "tid-huge", "content": "Z" * 300000}]}}
                fh.write((json.dumps(huge) + "\n").encode())
                fresh_offset = fh.tell()
                rec = {"type": "assistant", "uuid": "u-fresh-after-huge",
                       "timestamp": "2027-01-01T10:01:00Z",
                       "message": {"id": "msg_fresh_after_huge", "role": "assistant",
                                   "content": [{"type": "text", "text": "fresh assistant turn"}],
                                   "stop_reason": "end_turn"}}
                fresh = (json.dumps(rec) + "\n").encode()
                fh.write(fresh)
            self.assertGreater(fresh_offset, live_chat.MAX_RUN_BACK_BYTES)
            self.assertEqual(live_chat._validated_assistant_run_start(path, fresh_offset),
                             fresh_offset,
                             "a huge preceding non-assistant record is a valid boundary")
            page = live_chat._read_after(path, "largeprev|k", fresh_offset, max_bytes=5000,
                                         max_events=500, file_id="fL")
            self.assertIsNotNone(page)
            ev = [e for e in page["events"] if e.get("id") == "msg:msg_fresh_after_huge#text:0"]
            self.assertEqual(len(ev), 1)
            self.assertEqual(ev[0]["text"], "fresh assistant turn")
            tail = live_chat._read_tail(path, "largeprev|k", max_bytes=80)
            tail_ev = [e for e in tail["events"] if e.get("id") == "msg:msg_fresh_after_huge#text:0"]
            self.assertEqual(len(tail_ev), 1,
                             "tail starting on the fresh assistant line renders it, not a partial-message gap")
            self.assertEqual(tail_ev[0]["text"], "fresh assistant turn")
        finally:
            live_chat.reset_caches()
            try: os.remove(path)
            except OSError: pass

    def test_fence_matches_stream_and_viewed_leaf(self):
        base = {"ok": True, "streamKey": "fam|leaf-a", "viewedSessionId": "leaf-a"}
        self.assertTrue(live_chat.fence_matches(base, "fam|leaf-a", "leaf-a"))
        self.assertFalse(live_chat.fence_matches(base, "fam|leaf-b", "leaf-a"))
        self.assertFalse(live_chat.fence_matches(base, "fam|leaf-a", "leaf-b"))
        self.assertFalse(live_chat.fence_matches({"ok": False}, "fam|leaf-a", "leaf-a"))
        self.assertFalse(live_chat.fence_matches(None, "fam|leaf-a", "leaf-a"))


if __name__ == "__main__":
    unittest.main()
