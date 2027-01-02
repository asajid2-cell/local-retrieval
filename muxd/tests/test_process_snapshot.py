"""HAR-79: NtQuerySystemInformation process snapshot parser/helper tests.

No Toolhelp snapshot handles or Process32NextW iterators are involved. These tests build real
in-memory SYSTEM_PROCESS_INFORMATION records so the parser's offset/pointer/status bounds are
exercised, plus a real `python -I -S process_snapshot.py` smoke test.
"""
import ctypes
import json
import os
import subprocess
import sys
import unittest

import process_snapshot


PREFIX = process_snapshot.SYSTEM_PROCESS_INFORMATION_PREFIX
PREFIX_SIZE = ctypes.sizeof(PREFIX)
RECORD_SPAN = 256
HELPER = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      "process_snapshot.py")


def build_snapshot(entries):
    """Build a synthetic contiguous SYSTEM_PROCESS_INFORMATION buffer.

    entries: list of dicts {pid, ppid, name, next_offset (optional)}. Strings are placed after the
    typed prefix inside each 256-byte record slot. Returns (raw_bytes, base_addr, keepalive_buf).
    """
    total = RECORD_SPAN * max(1, len(entries))
    buf = ctypes.create_string_buffer(total)
    base = ctypes.addressof(buf)
    for index, item in enumerate(entries):
        off = index * RECORD_SPAN
        rec = PREFIX.from_buffer(buf, off)
        rec.NextEntryOffset = RECORD_SPAN if index < len(entries) - 1 else 0
        if "next_offset" in item:
            rec.NextEntryOffset = int(item["next_offset"]) & 0xFFFFFFFF
        rec.UniqueProcessId = ctypes.c_void_p(int(item.get("pid", 0)))
        rec.InheritedFromUniqueProcessId = ctypes.c_void_p(int(item.get("ppid", 0)))
        name = item.get("name", "")
        if name:
            encoded = name.encode("utf-16le")
            str_off = off + PREFIX_SIZE + 16
            if str_off + len(encoded) > off + RECORD_SPAN:
                raise AssertionError("test name does not fit in record slot")
            buf[str_off:str_off + len(encoded)] = encoded
            rec.ImageName.Length = len(encoded)
            rec.ImageName.MaximumLength = len(encoded)
            rec.ImageName.Buffer = ctypes.c_void_p(base + str_off)
        else:
            rec.ImageName.Length = 0
            rec.ImageName.MaximumLength = 0
            rec.ImageName.Buffer = None
    return buf.raw, base, buf


class ProcessSnapshotParserTests(unittest.TestCase):
    def test_normal_rows_linked_list_and_terminal_offset_zero(self):
        raw, base, keep = build_snapshot([
            {"pid": 0, "ppid": 0, "name": ""},
            {"pid": 4, "ppid": 0, "name": "System"},
            {"pid": 123, "ppid": 4, "name": "python.exe"},
        ])
        self.assertIsNotNone(keep)
        rows = process_snapshot.parse_process_snapshot(raw, base)
        self.assertEqual(rows, [(0, 0, ""), (4, 0, "System"), (123, 4, "python.exe")])

    def test_pid_zero_null_name_is_valid(self):
        raw, base, keep = build_snapshot([{"pid": 0, "ppid": 0, "name": ""}])
        self.assertIsNotNone(keep)
        self.assertEqual(process_snapshot.parse_process_snapshot(raw, base), [(0, 0, "")])

    def test_exact_length_read_does_not_overrun_into_garbage(self):
        raw, base, keep = build_snapshot([{"pid": 9, "ppid": 1, "name": "A"}])
        self.assertIsNotNone(keep)
        rec = PREFIX.from_buffer_copy(raw, 0)
        name_off = int(rec.ImageName.Buffer) - base
        # Write non-NUL garbage immediately after the 2-byte UTF-16LE name. The parser must read
        # exactly ImageName.Length bytes and not treat this as a NUL-terminated string.
        buf = ctypes.create_string_buffer(raw, len(raw))
        buf[name_off + int(rec.ImageName.Length):name_off + int(rec.ImageName.Length) + 4] = (
            "ZZZZ".encode("ascii")
        )
        patched = bytearray(buf.raw)
        newbase = ctypes.addressof(buf)
        # Relocate the pointer to the patched buffer's address.
        rec2 = PREFIX.from_buffer(patched, 0)
        rec2.ImageName.Buffer = ctypes.c_void_p(newbase + name_off)
        rows = process_snapshot.parse_process_snapshot(bytes(patched), newbase)
        self.assertEqual(rows, [(9, 1, "A")])

    def test_unpaired_surrogate_decodes_and_json_dumps_safely(self):
        buf = ctypes.create_string_buffer(RECORD_SPAN * 2)
        base = ctypes.addressof(buf)
        rec = PREFIX.from_buffer(buf, 0)
        rec.NextEntryOffset = RECORD_SPAN
        rec.UniqueProcessId = ctypes.c_void_p(7)
        rec.InheritedFromUniqueProcessId = ctypes.c_void_p(1)
        str_off = PREFIX_SIZE + 16
        buf[str_off:str_off + 2] = b"\x00\xd8"  # lone high surrogate
        rec.ImageName.Length = 2
        rec.ImageName.MaximumLength = 2
        rec.ImageName.Buffer = ctypes.c_void_p(base + str_off)
        rec2 = PREFIX.from_buffer(buf, RECORD_SPAN)
        rec2.NextEntryOffset = 0
        rec2.UniqueProcessId = ctypes.c_void_p(8)
        rec2.InheritedFromUniqueProcessId = ctypes.c_void_p(1)
        rec2.ImageName.Length = 0
        rec2.ImageName.Buffer = None
        rows = process_snapshot.parse_process_snapshot(buf.raw, base)
        self.assertEqual(rows[0][0], 7)
        self.assertEqual(len(rows), 2)
        serialized = json.dumps(rows, ensure_ascii=True)
        self.assertIsInstance(serialized.encode("ascii"), bytes)

    def test_bad_offsets_and_truncation_raise(self):
        raw, base, keep = build_snapshot([
            {"pid": 1, "ppid": 0, "next_offset": 16, "name": ""},
            {"pid": 2, "ppid": 0, "name": ""},
        ])
        self.assertIsNotNone(keep)
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.parse_process_snapshot(raw, base)

        raw, base, keep = build_snapshot([
            {"pid": 1, "ppid": 0, "next_offset": 100000, "name": ""},
        ])
        self.assertIsNotNone(keep)
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.parse_process_snapshot(raw, base)

        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.parse_process_snapshot(b"", base)

        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.parse_process_snapshot(raw[:10], base)

        raw, base, keep = build_snapshot([
            {"pid": 1, "ppid": 0, "name": ""},
            {"pid": 2, "ppid": 0, "name": ""},
        ])
        self.assertIsNotNone(keep)
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.parse_process_snapshot(raw, base, max_entries=1)

    def test_image_name_pointer_and_length_validation(self):
        cases = []
        # odd length
        raw, base, keep = build_snapshot([{"pid": 1, "ppid": 0, "name": "A"}])
        self.assertIsNotNone(keep)
        rec = PREFIX.from_buffer_copy(raw, 0)
        struct_off = 0 + PREFIX.ImageName.offset
        odd = bytearray(raw)
        odd[struct_off:struct_off + 2] = (3).to_bytes(2, "little")
        cases.append(("odd", bytes(odd), base))
        # pointer before base
        before = bytearray(raw)
        before[struct_off + 8:struct_off + 16] = (base - 8).to_bytes(8, "little")
        cases.append(("before", bytes(before), base))
        # pointer past end
        past = bytearray(raw)
        past[struct_off + 8:struct_off + 16] = (base + len(raw) + 8).to_bytes(8, "little")
        cases.append(("past", bytes(past), base))
        # pointer + length crosses end
        cross = bytearray(raw)
        cross[struct_off:struct_off + 2] = (len(raw)).to_bytes(2, "little")
        cross[struct_off + 8:struct_off + 16] = (base + len(raw) - 1).to_bytes(8, "little")
        cases.append(("cross", bytes(cross), base))
        # NULL pointer with non-zero length
        nullp = bytearray(raw)
        nullp[struct_off + 8:struct_off + 16] = (0).to_bytes(8, "little")
        cases.append(("null", bytes(nullp), base))
        # length over max_name_bytes
        too_long = bytearray(raw)
        too_long[struct_off:struct_off + 2] = (2).to_bytes(2, "little")
        cases.append(("max", bytes(too_long), base))
        for label, raw_case, base_case in cases:
            with self.subTest(label=label):
                if label == "max":
                    with self.assertRaises(process_snapshot.SnapshotError):
                        process_snapshot.parse_process_snapshot(raw_case, base_case, max_name_bytes=1)
                else:
                    with self.assertRaises(process_snapshot.SnapshotError):
                        process_snapshot.parse_process_snapshot(raw_case, base_case)

    def test_max_entries_cap_and_pid_roundtrip(self):
        raw, base, keep = build_snapshot([
            {"pid": 10, "ppid": 1, "name": "a.exe"},
            {"pid": 11, "ppid": 10, "name": "b.exe"},
        ])
        self.assertIsNotNone(keep)
        self.assertEqual(process_snapshot.parse_process_snapshot(raw, base),
                         [(10, 1, "a.exe"), (11, 10, "b.exe")])


class QueryStatusTests(unittest.TestCase):
    def _synthetic(self):
        raw, base, keep = build_snapshot([{"pid": 5, "ppid": 1, "name": ""}])
        self.addCleanup(lambda: keep)
        return raw

    def test_length_mismatch_retries_and_grows_buffer(self):
        raw = self._synthetic()
        calls = []
        def query(buf, size):
            calls.append(size)
            if len(calls) == 1:
                return -1073741820, len(raw)  # signed form of STATUS_INFO_LENGTH_MISMATCH
            ctypes.memmove(ctypes.addressof(buf), raw, len(raw))
            return 0, len(raw)
        rows = process_snapshot.query_process_rows(query)
        self.assertEqual(rows, [(5, 1, "")])
        self.assertEqual(len(calls), 2)
        self.assertGreater(calls[1], calls[0])

    def test_buffer_too_small_retries(self):
        raw = self._synthetic()
        calls = [0]
        def query(buf, size):
            calls[0] += 1
            if calls[0] == 1:
                return 0xC0000023, len(raw)
            ctypes.memmove(ctypes.addressof(buf), raw, len(raw))
            return 0, len(raw)
        self.assertEqual(process_snapshot.query_process_rows(query), [(5, 1, "")])

    def test_insufficient_resources_fails_immediately(self):
        calls = [0]
        def query(buf, size):
            calls[0] += 1
            return 0xC000009A, 0
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.query_process_rows(query)
        self.assertEqual(calls[0], 1)

    def test_other_status_fails(self):
        def query(buf, size):
            return 0xC0000005, 0
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.query_process_rows(query)

    def test_buffer_cap_and_retry_cap_raise(self):
        calls = [0]
        def query(buf, size):
            calls[0] += 1
            return 0xC0000004, (1 << 40)
        with self.assertRaises(process_snapshot.SnapshotError):
            process_snapshot.query_process_rows(query)
        self.assertLessEqual(calls[0], 2)

    def test_zero_or_oversized_return_length_raises(self):
        for ret in (0, process_snapshot.INITIAL_BUFFER_BYTES + 1):
            def query(buf, size, ret=ret):
                return 0, ret
            with self.assertRaises(process_snapshot.SnapshotError):
                process_snapshot.query_process_rows(query)


class HelperCliTests(unittest.TestCase):
    def test_live_helper_cli_smoke(self):
        proc = subprocess.run(
            [sys.executable, "-I", "-S", HELPER],
            capture_output=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))
        rows = json.loads(proc.stdout.decode("utf-8"))
        self.assertIsInstance(rows, list)
        self.assertGreater(len(rows), 0)
        mine = [r for r in rows if int(r[0]) == os.getpid()]
        self.assertTrue(mine, "current process not in helper snapshot")
        self.assertEqual(int(mine[0][1]), os.getppid())
        self.assertIn("python", str(mine[0][2]).lower())


if __name__ == "__main__":
    unittest.main()
