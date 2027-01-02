"""Read the Windows process table without a Toolhelp snapshot handle.

muxd's agent-truth probe used `CreateToolhelp32Snapshot` + `Process32FirstW/NextW` + `CloseHandle`.
Those kernel calls cannot be cancelled from Python: when paging/memory pressure wedged one of
them, the probe thread was abandoned while still holding the snapshot handle, and after four such
threads agent-truth stayed in heuristic mode for the life of the process (HAR-79).

`NtQuerySystemInformation(SystemProcessInformation)` returns the same pid/parent/name rows in one
sized caller buffer, with no snapshot handle and no iterator to wedge in `Process32NextW`. muxd
runs this module as a short-lived, killable helper process so even a kernel stall stays out of
muxd's process and can be terminated with its handles released by the OS.
"""
import ctypes
import json
import os
import sys
from ctypes import wintypes

SYSTEM_PROCESS_INFORMATION = 5
STATUS_SUCCESS = 0
STATUS_BUFFER_TOO_SMALL = 0xC0000023
STATUS_INFO_LENGTH_MISMATCH = 0xC0000004
STATUS_INSUFFICIENT_RESOURCES = 0xC000009A
INITIAL_BUFFER_BYTES = 1 << 20
MAX_BUFFER_BYTES = 32 << 20
MAX_GROW_ATTEMPTS = 8
MAX_ENTRIES = 131072
MAX_NAME_BYTES = 65536
MAX_OUTPUT_BYTES = 16 << 20


class SnapshotError(RuntimeError):
    """The process snapshot could not be obtained or parsed safely."""


class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [
        ("Length", wintypes.USHORT),
        ("MaximumLength", wintypes.USHORT),
        ("Buffer", ctypes.c_void_p),
    ]


class SYSTEM_PROCESS_INFORMATION_PREFIX(ctypes.Structure):
    """The fixed prefix of SYSTEM_PROCESS_INFORMATION through InheritedFromUniqueProcessId.

    We only need NextEntryOffset, ImageName, UniqueProcessId and InheritedFromUniqueProcessId.
    The real record has a variable-size tail (threads), so offsets are taken from this typed prefix
    rather than a hand-coded total record size. Asserted for 64-bit Windows below.
    """

    _fields_ = [
        ("NextEntryOffset", wintypes.ULONG),
        ("NumberOfThreads", wintypes.ULONG),
        ("WorkingSetPrivateSize", ctypes.c_longlong),
        ("HardFaultCount", wintypes.ULONG),
        ("NumberOfThreadsHighWatermark", wintypes.ULONG),
        ("CycleTime", ctypes.c_ulonglong),
        ("CreateTime", ctypes.c_longlong),
        ("UserTime", ctypes.c_longlong),
        ("KernelTime", ctypes.c_longlong),
        ("ImageName", _UNICODE_STRING),
        ("BasePriority", wintypes.LONG),
        ("UniqueProcessId", ctypes.c_void_p),
        ("InheritedFromUniqueProcessId", ctypes.c_void_p),
    ]


_PREFIX_SIZE = ctypes.sizeof(SYSTEM_PROCESS_INFORMATION_PREFIX)

# The structure is only valid on 64-bit Windows (pointer fields and their alignment). Tests run on
# the same platform; a mistaken layout must fail loudly rather than reading garbage pids.
if ctypes.sizeof(ctypes.c_void_p) == 8:
    assert SYSTEM_PROCESS_INFORMATION_PREFIX.NextEntryOffset.offset == 0
    assert SYSTEM_PROCESS_INFORMATION_PREFIX.ImageName.offset == 56
    assert SYSTEM_PROCESS_INFORMATION_PREFIX.UniqueProcessId.offset == 80
    assert SYSTEM_PROCESS_INFORMATION_PREFIX.InheritedFromUniqueProcessId.offset == 88
    assert _PREFIX_SIZE == 96


def _decode_image_name(image_name, raw, base_addr, max_name_bytes=MAX_NAME_BYTES):
    length = int(image_name.Length or 0)
    if length == 0:
        # PID 0 (System Idle Process) and PID 4 have no image name; Buffer is NULL.
        return ""
    if length & 1:
        raise SnapshotError("ImageName.Length is not even")
    if length > max_name_bytes:
        raise SnapshotError(f"ImageName.Length {length} exceeds cap {max_name_bytes}")
    pointer = int(image_name.Buffer or 0)
    if pointer <= 0:
        raise SnapshotError("ImageName.Buffer is NULL with non-zero length")
    if base_addr is None:
        raise SnapshotError("missing snapshot base address for ImageName")
    if pointer < base_addr or pointer + length > base_addr + len(raw):
        raise SnapshotError("ImageName.Buffer is outside the snapshot buffer")
    try:
        data = ctypes.string_at(pointer, length)
    except Exception as error:
        raise SnapshotError(f"could not read ImageName: {error}")
    return data.decode("utf-16le", errors="replace").rstrip("\x00")


def parse_process_snapshot(raw, base_addr, max_entries=MAX_ENTRIES, max_name_bytes=MAX_NAME_BYTES):
    """Parse a SYSTEM_PROCESS_INFORMATION linked list from `raw` into [(pid, ppid, exe)].

    `base_addr` is the address `ImageName.Buffer` values are relative to (ctypes.addressof of the
    buffer that produced `raw`). Bounds are checked before every read.
    """
    if not isinstance(raw, (bytes, bytearray)):
        raise SnapshotError("snapshot buffer must be bytes")
    raw = bytes(raw)
    if not raw:
        raise SnapshotError("snapshot buffer is empty")
    if _PREFIX_SIZE > len(raw):
        raise SnapshotError("snapshot buffer is shorter than the record prefix")
    rows = []
    offset = 0
    while True:
        if len(rows) >= max_entries:
            raise SnapshotError(f"snapshot entry cap {max_entries} exceeded")
        if offset < 0 or offset + _PREFIX_SIZE > len(raw):
            raise SnapshotError("process record prefix crosses snapshot end")
        try:
            prefix = SYSTEM_PROCESS_INFORMATION_PREFIX.from_buffer_copy(raw, offset)
        except Exception as error:
            raise SnapshotError(f"could not decode process record: {error}")
        pid = int(prefix.UniqueProcessId or 0)
        ppid = int(prefix.InheritedFromUniqueProcessId or 0)
        if pid < 0 or ppid < 0:
            raise SnapshotError("negative process id")
        exe = _decode_image_name(prefix.ImageName, raw, base_addr, max_name_bytes)
        rows.append((pid, ppid, exe))
        next_offset = int(prefix.NextEntryOffset or 0)
        if next_offset == 0:
            break
        if next_offset < _PREFIX_SIZE:
            raise SnapshotError(f"NextEntryOffset {next_offset} is inside the record prefix")
        if offset + next_offset + _PREFIX_SIZE > len(raw):
            raise SnapshotError("next process record crosses snapshot end")
        offset += next_offset
    if not rows:
        raise SnapshotError("snapshot contained no process entries")
    return rows


def _query_system_information(buffer, size):
    """Call NtQuerySystemInformation once. Returns (uint32 status, return_length)."""
    if os.name != "nt":
        raise SnapshotError("process snapshot is Windows-only")
    try:
        ntdll = ctypes.WinDLL("ntdll")
        query = ntdll.NtQuerySystemInformation
        query.argtypes = [
            wintypes.ULONG,
            ctypes.c_void_p,
            wintypes.ULONG,
            ctypes.POINTER(wintypes.ULONG),
        ]
        query.restype = ctypes.c_uint32
        return_length = wintypes.ULONG(0)
        status = query(
            SYSTEM_PROCESS_INFORMATION,
            ctypes.cast(buffer, ctypes.c_void_p),
            int(size),
            ctypes.byref(return_length),
        )
        return int(status) & 0xFFFFFFFF, int(return_length.value)
    except SnapshotError:
        raise
    except Exception as error:
        raise SnapshotError(f"NtQuerySystemInformation failed: {error}")


def query_process_rows(query_fn=None):
    """Return [(pid, ppid, exe)] from NtQuerySystemInformation."""
    query_fn = query_fn or _query_system_information
    size = INITIAL_BUFFER_BYTES
    for _attempt in range(MAX_GROW_ATTEMPTS):
        try:
            buf = ctypes.create_string_buffer(size)
        except Exception as error:
            raise SnapshotError(f"could not allocate {size}-byte snapshot buffer: {error}")
        try:
            status, return_length = query_fn(buf, size)
        except SnapshotError:
            raise
        except Exception as error:
            raise SnapshotError(f"snapshot query failed: {error}")
        status = int(status) & 0xFFFFFFFF
        return_length = int(return_length)
        if status == STATUS_SUCCESS:
            if return_length <= 0 or return_length > size:
                raise SnapshotError(
                    f"invalid snapshot return length {return_length} for buffer {size}"
                )
            raw = buf.raw[:return_length]
            rows = parse_process_snapshot(raw, ctypes.addressof(buf))
            if not rows:
                raise SnapshotError("empty process snapshot")
            return rows
        if status in (STATUS_INFO_LENGTH_MISMATCH, STATUS_BUFFER_TOO_SMALL):
            needed = max(return_length, size + 1)
            growth = needed + max(256 * 1024, needed // 4)
            new_size = min(MAX_BUFFER_BYTES, max(size * 2, growth))
            if new_size <= size:
                raise SnapshotError(f"snapshot needs more than cap {MAX_BUFFER_BYTES} bytes")
            size = new_size
            continue
        if status == STATUS_INSUFFICIENT_RESOURCES:
            raise SnapshotError("STATUS_INSUFFICIENT_RESOURCES")
        raise SnapshotError(f"NTSTATUS 0x{status:08X}")
    raise SnapshotError(f"snapshot buffer growth exceeded {MAX_GROW_ATTEMPTS} attempts")


def main(argv=None):
    try:
        rows = query_process_rows()
        text = json.dumps(rows, ensure_ascii=True, separators=(",", ":"))
        if len(text) > MAX_OUTPUT_BYTES:
            raise SnapshotError(f"serialized snapshot exceeds {MAX_OUTPUT_BYTES} bytes")
        sys.stdout.write(text)
        return 0
    except Exception as error:
        try:
            sys.stderr.write(f"process_snapshot: {error}\n")
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
