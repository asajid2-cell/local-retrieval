"""HAR-40: muxd instrument configuration and record capture.

The live production muxd.env carries MUX_INSTRUMENT=1, but production pythonw stdout is not
captured. The process environment must still win for a one-off override; otherwise the profile
env file decides, and INSTR records must land in the dedicated muxd.instr.log file as well as
stdout for tests/relay harnesses.
"""

import time

import muxd


def test_resolve_mux_instrument_prefers_process_env_and_falls_back_to_env_file():
    assert muxd.resolve_mux_instrument({}, {"MUX_INSTRUMENT": "1"}) is True
    assert muxd.resolve_mux_instrument({}, {"MUX_INSTRUMENT": "yes"}) is True
    assert muxd.resolve_mux_instrument({}, {}) is False
    assert muxd.resolve_mux_instrument({"MUX_INSTRUMENT": "0"}, {"MUX_INSTRUMENT": "1"}) is False
    assert muxd.resolve_mux_instrument({"MUX_INSTRUMENT": ""}, {"MUX_INSTRUMENT": "1"}) is False
    assert muxd.resolve_mux_instrument({"MUX_INSTRUMENT": "true"}, {"MUX_INSTRUMENT": "0"}) is True


def test_instr_writes_stdout_and_file_only_when_enabled(monkeypatch, capsys, tmp_path):
    log_path = tmp_path / "muxd.instr.log"
    monkeypatch.setattr(muxd, "INSTR_LOG", str(log_path))
    monkeypatch.setattr(muxd, "MUX_INSTRUMENT", False)
    muxd.instr({"path": "input", "n": 1})
    assert capsys.readouterr().out == ""
    assert not log_path.exists()

    monkeypatch.setattr(muxd, "MUX_INSTRUMENT", True)
    muxd.instr({"path": "input", "n": 2})
    line = capsys.readouterr().out.strip()
    assert line.startswith("INSTR ")
    deadline = time.perf_counter() + 2
    written = ""
    while time.perf_counter() < deadline:
        if log_path.exists():
            written = log_path.read_text(encoding="utf-8").strip()
            if written:
                break
        time.sleep(0.005)
    assert written == line
    muxd.INSTR_Q.join()


def test_instr_writer_uses_captured_path_and_appends_when_rotation_fails(monkeypatch, tmp_path):
    first = tmp_path / "first.instr.log"
    second = tmp_path / "second.instr.log"
    first.write_text("x" * 2_000_001, encoding="utf-8")
    monkeypatch.setattr(muxd, "MUX_INSTRUMENT", True)
    monkeypatch.setattr(muxd, "INSTR_LOG", str(first))
    def rotate_fails(src, dst):
        raise OSError("rotation busy")
    monkeypatch.setattr(muxd.os, "replace", rotate_fails)
    muxd.instr({"n": 1})
    monkeypatch.setattr(muxd, "INSTR_LOG", str(second))
    muxd.instr({"n": 2})
    muxd.INSTR_Q.join()
    assert '"n":1' in first.read_text(encoding="utf-8")
    assert '"n":2' in second.read_text(encoding="utf-8")
