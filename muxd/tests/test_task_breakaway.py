"""The Task Scheduler job must not trap muxd's descendants.

MuxdSessionHost runs inside a non-breakaway Windows job. Any process it spawns directly inherits that
job, so a leaf launched with Start-BreakawayLeaf cannot escape and the far side cannot own its own
job. launch_muxd.ps1 therefore asks WMI's service host (outside the task job) to create the actual
wrapper; this test runs the real script from inside a job and asserts the final pythonw leaf is
outside that job and that the task wrapper stays alive for the leaf's lifetime.
"""
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from ctypes import wintypes
from pathlib import Path

MUXD_DIR = Path(__file__).resolve().parents[1]
LAUNCH_SCRIPT = MUXD_DIR / "ops" / "launch_muxd.ps1"
POWERSHELL = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
PYTHONW = Path(r"C:\Python311\pythonw.exe")

CREATE_SUSPENDED = 0x00000004
CREATE_NO_WINDOW = 0x08000000
WAIT_TIMEOUT = 0x00000102
WAIT_OBJECT_0 = 0x00000000
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class _STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_ubyte)),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class _PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class LaunchScriptContractTests(unittest.TestCase):
    def test_production_launcher_breaks_out_of_the_task_job_and_waits_on_the_detached_wrapper(self):
        source = LAUNCH_SCRIPT.read_text(encoding="utf-8")
        self.assertIn("Win32_Process", source)
        self.assertIn("-MethodName Create", source)
        self.assertIn("-TaskChild", source)
        self.assertIn("WaitAndGetExitCode", source)
        self.assertIn("GetExitCodeProcess", source)
        self.assertIn("System.Diagnostics.ProcessStartInfo", source)
        self.assertIn("UseShellExecute = $false", source)
        self.assertNotIn("Start-Process -Wait", source)
        self.assertIn("Alias(\"Keysafe\")", source)
        self.assertIn("$effectiveKeysafe", source)
        self.assertNotIn("$keysafe = $Keysafe", source)
        self.assertIn("& $effectiveKeysafe run mux-host-token", source)
        self.assertIn("-ParentPid", source)
        self.assertIn("-ParentStartFileTime", source)
        self.assertIn("MUXD_ALLOW_KEYSAFE_OVERRIDE", source)
        self.assertIn("Get-TargetDescendants", source)
        self.assertIn("CreationDate", source)
        self.assertIn("tracked", source)
        self.assertIn("Stop-Process", source)
        self.assertNotIn("taskkill.exe /PID $targetPid /T /F", source)
        self.assertIn("Quote-WinArg", source)
        self.assertIn("-KeysafeGrant", source)
        self.assertIn("KeysafeGrantToken", source)
        self.assertIn("canonicalOverride", source)
        self.assertIn("PositionalBinding=$false", source)
        self.assertIn("[System.IO.File]::Delete($grantFull)", source)
        self.assertIn("[System.IO.FileShare]::Delete", source)
        self.assertIn("[System.Text.UTF8Encoding]::new($false)", source)
        self.assertIn("-StartupHandshake", source)
        self.assertIn("unchecked((int)code)", source)
        self.assertNotIn("-KeysafeAuthorized", source)
        self.assertNotIn("KeysafeAuthorized", source)


@unittest.skipUnless(os.name == "nt" and POWERSHELL.exists() and PYTHONW.exists(),
                     "requires Windows PowerShell and C:\\Python311\\pythonw.exe")
class BreakawayIntegrationTests(unittest.TestCase):
    def test_stopping_outer_task_kills_detached_wrapper_tree(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-taskstop-"))
        outer = None
        leaf_pid = 0
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text(
                "import json, os, time\n"
                "from pathlib import Path\n"
                "Path(__file__).with_name('probe.json').write_text(json.dumps({'pid': os.getpid()}), encoding='utf-8')\n"
                "time.sleep(30)\n",
                encoding="utf-8",
            )
            (temp / "fake-keysafe.ps1").write_text(
                "$index = [Array]::IndexOf($args, '-Command')\n"
                "if ($index -lt 0 -or $index -ge ($args.Count - 1)) { throw 'missing -Command' }\n"
                "Set-Content -Path (Join-Path (Get-Location) 'wrapper.json') -Value $PID -Encoding ASCII\n"
                "$env:MUX_HOST_TOKEN = 'test-token'\n"
                "Invoke-Expression ([string]$args[$index + 1])\n"
                "if ($null -eq $LASTEXITCODE) { exit 0 }\n"
                "exit $LASTEXITCODE\n",
                encoding="utf-8",
            )
            args = [
                str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                "-RuntimeRoot", str(temp), "-Keysafe", str(temp / "fake-keysafe.ps1"),
            ]
            env = os.environ.copy()
            env["MUXD_ALLOW_KEYSAFE_OVERRIDE"] = "1"
            outer = subprocess.Popen(
                args, cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW, env=env,
            )
            probe_path = temp / "probe.json"
            deadline = time.time() + 15
            while time.time() < deadline and not probe_path.exists():
                time.sleep(0.1)
            self.assertTrue(probe_path.exists(), "detached wrapper never started the leaf probe")
            leaf_pid = int(json.loads(probe_path.read_text(encoding="utf-8"))["pid"])
            self.assertTrue(ctypes_pid_alive(leaf_pid), "leaf was not alive before stopping the task")
            wrapper_path = temp / "wrapper.json"
            wrapper_pid = int(wrapper_path.read_text(encoding="ascii").strip()) if wrapper_path.exists() else 0
            self.assertTrue(wrapper_pid, "detached wrapper did not record its own pid")

            # Stopping the Task Scheduler task terminates only this outer PowerShell. The detached wrapper
            # must notice its parent vanished and tear down its own tree (keysafe + pythonw leaf).
            subprocess.run(
                ["taskkill.exe", "/PID", str(outer.pid), "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
            )
            deadline = time.time() + 8
            while time.time() < deadline and (ctypes_pid_alive(leaf_pid) or ctypes_pid_alive(wrapper_pid)):
                time.sleep(0.2)
            self.assertFalse(
                ctypes_pid_alive(leaf_pid),
                "stopping the outer task left the detached wrapper/pythonw leaf orphaned",
            )
            self.assertFalse(
                ctypes_pid_alive(wrapper_pid),
                "stopping the outer task left the detached wrapper process alive",
            )
        finally:
            if outer is not None and outer.poll() is None:
                try:
                    outer.kill()
                except Exception:
                    pass
            if leaf_pid and ctypes_pid_alive(leaf_pid):
                subprocess.run(
                    ["taskkill.exe", "/PID", str(leaf_pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
                )
            shutil.rmtree(temp, ignore_errors=True)

    def test_task_wrapper_propagates_a_distinctive_leaf_exit_code(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-exitcode-"))
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text("import sys\nsys.exit(7)\n", encoding="utf-8")
            (temp / "fake-keysafe.ps1").write_text(
                "$index = [Array]::IndexOf($args, '-Command')\n"
                "if ($index -lt 0 -or $index -ge ($args.Count - 1)) { throw 'missing -Command' }\n"
                "$env:MUX_HOST_TOKEN = 'test-token'\n"
                "Invoke-Expression ([string]$args[$index + 1])\n"
                "if ($null -eq $LASTEXITCODE) { exit 0 }\n"
                "exit $LASTEXITCODE\n",
                encoding="utf-8",
            )
            env = os.environ.copy()
            env["MUXD_ALLOW_KEYSAFE_OVERRIDE"] = "1"
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                    "-RuntimeRoot", str(temp), "-Keysafe", str(temp / "fake-keysafe.ps1"),
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            self.assertEqual(result.returncode, 7,
                             f"expected leaf exit 7, got {result.returncode}: {result.stderr.decode(errors='replace')}")
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_keysafe_override_requires_explicit_environment_gate(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-keysafe-gate-"))
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text("import time\ntime.sleep(1)\n", encoding="utf-8")
            (temp / "fake-keysafe.ps1").write_text("exit 0\n", encoding="utf-8")
            env = os.environ.copy()
            env.pop("MUXD_ALLOW_KEYSAFE_OVERRIDE", None)
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                    "-RuntimeRoot", str(temp), "-Keysafe", str(temp / "fake-keysafe.ps1"),
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            output = (result.stdout + result.stderr).decode(errors="replace")
            self.assertNotEqual(result.returncode, 0, "override without gate must fail")
            self.assertIn("Keysafe override is disabled", output)
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_watchdog_retains_a_leaf_after_its_parent_is_gone(self):
        source = LAUNCH_SCRIPT.read_text(encoding="utf-8")
        match = re.search(r"\$watchBody = @'\r?\n(?P<body>.*?)\r?\n'@", source, re.S)
        self.assertIsNotNone(match, "watchBody here-string is missing")
        temp = Path(tempfile.mkdtemp(prefix="muxd-watchdog-"))
        try:
            (temp / "watch.ps1").write_text(match.group("body"), encoding="utf-8")
            wrapper = r"""
$global:attemptsPath = Join-Path $PSScriptRoot 'attempts.log'
Remove-Item $global:attemptsPath -ErrorAction SilentlyContinue
$global:stopCount = @{}
function Get-Process {
    [CmdletBinding()]
    param([int]$Id)
    if ($Id -eq 999) { return $null }
    return [pscustomobject]@{ Id = $Id }
}
$global:snapshots = @(
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' },
        [pscustomobject]@{ ProcessId = 200; ParentProcessId = 100; CreationDate = [datetime]'2026-01-01T00:00:11' },
        [pscustomobject]@{ ProcessId = 300; ParentProcessId = 200; CreationDate = [datetime]'2026-01-01T00:00:12' }
    ),
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' },
        [pscustomobject]@{ ProcessId = 300; ParentProcessId = 200; CreationDate = [datetime]'2026-01-01T00:00:12' }
    ),
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' }
    ),
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' }
    )
)
$global:snapIndex = 0
function Get-CimInstance {
    [CmdletBinding()]
    param([string]$ClassName)
    $i = [Math]::Min($global:snapIndex, $global:snapshots.Count - 1)
    $global:snapIndex++
    return $global:snapshots[$i]
}
function Stop-Process {
    [CmdletBinding()]
    param([int]$Id, [switch]$Force)
    Add-Content -Path $global:attemptsPath -Value ([string]$Id)
    $n = 0
    if ($global:stopCount.ContainsKey($Id)) { $n = $global:stopCount[$Id] }
    $global:stopCount[$Id] = $n + 1
    if ($Id -eq 300 -and $n -eq 0) { throw 'simulated leaf kill failure' }
}
& (Join-Path $PSScriptRoot 'watch.ps1') 999 123 100
"""
            (temp / "wrapper.ps1").write_text(wrapper, encoding="utf-8")
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(temp / "wrapper.ps1"),
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, timeout=30,
            )
            stderr = result.stderr.decode(errors="replace")
            stdout = result.stdout.decode(errors="replace")
            attempts_path = temp / "attempts.log"
            self.assertTrue(attempts_path.exists(),
                            f"watchdog never attempted a kill: rc={result.returncode} stdout={stdout} stderr={stderr}")
            log = attempts_path.read_text(encoding="utf-8").split()
            self.assertGreaterEqual(log.count("300"), 2,
                                    f"retained leaf must be retried after its parent is gone; attempts={log} stderr={stderr}")
            self.assertIn("200", log, "parent is killed on the first pass")
            self.assertNotIn("descendants still alive", stderr)
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_watchdog_survives_enumeration_failure_and_finds_new_child_of_survivor(self):
        source = LAUNCH_SCRIPT.read_text(encoding="utf-8")
        match = re.search(r"\$watchBody = @'\r?\n(?P<body>.*?)\r?\n'@", source, re.S)
        self.assertIsNotNone(match, "watchBody here-string is missing")
        temp = Path(tempfile.mkdtemp(prefix="muxd-watchdog-enum-"))
        try:
            (temp / "watch.ps1").write_text(match.group("body"), encoding="utf-8")
            wrapper = r"""
$global:attemptsPath = Join-Path $PSScriptRoot 'attempts.log'
Remove-Item $global:attemptsPath -ErrorAction SilentlyContinue
$global:stopCount = @{}
function Get-Process {
    [CmdletBinding()]
    param([int]$Id)
    if ($Id -eq 999) { return $null }
    return [pscustomobject]@{ Id = $Id }
}
$global:snapshots = @(
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' },
        [pscustomobject]@{ ProcessId = 200; ParentProcessId = 100; CreationDate = [datetime]'2026-01-01T00:00:11' },
        [pscustomobject]@{ ProcessId = 300; ParentProcessId = 200; CreationDate = [datetime]'2026-01-01T00:00:12' }
    ),
    'FAIL',
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' },
        [pscustomobject]@{ ProcessId = 300; ParentProcessId = 200; CreationDate = [datetime]'2026-01-01T00:00:12' },
        [pscustomobject]@{ ProcessId = 400; ParentProcessId = 300; CreationDate = [datetime]'2026-01-01T00:00:13' }
    ),
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' }
    ),
    @(
        [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; CreationDate = [datetime]'2026-01-01T00:00:10' }
    )
)
$global:snapIndex = 0
function Get-CimInstance {
    [CmdletBinding()]
    param([string]$ClassName)
    $i = [Math]::Min($global:snapIndex, $global:snapshots.Count - 1)
    $global:snapIndex++
    if ($global:snapshots[$i] -eq 'FAIL') { throw 'simulated CIM enumeration failure' }
    return $global:snapshots[$i]
}
function Stop-Process {
    [CmdletBinding()]
    param([int]$Id, [switch]$Force)
    Add-Content -Path $global:attemptsPath -Value ([string]$Id)
    $n = 0
    if ($global:stopCount.ContainsKey($Id)) { $n = $global:stopCount[$Id] }
    $global:stopCount[$Id] = $n + 1
    if ($Id -eq 300 -and $n -eq 0) { throw 'simulated leaf kill failure' }
}
& (Join-Path $PSScriptRoot 'watch.ps1') 999 123 100
"""
            (temp / "wrapper.ps1").write_text(wrapper, encoding="utf-8")
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(temp / "wrapper.ps1"),
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, timeout=30,
            )
            stderr = result.stderr.decode(errors="replace")
            attempts_path = temp / "attempts.log"
            self.assertTrue(attempts_path.exists(),
                            f"watchdog never attempted a kill: rc={result.returncode} stderr={stderr}")
            log = attempts_path.read_text(encoding="utf-8").split()
            self.assertIn("400", log,
                          f"a child spawned by a retained survivor must be discovered and killed; attempts={log} stderr={stderr}")
            self.assertGreaterEqual(log.count("300"), 2,
                                    f"enumeration failure must preserve the tracked leaf; attempts={log} stderr={stderr}")
            self.assertNotIn("descendants still alive", stderr)
            self.assertNotIn("verification unavailable", stderr)
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_keysafe_grant_nonce_and_target_are_enforced_and_consumed(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-keysafe-grant-"))
        grant = None
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
            fake_keysafe = temp / "fake-keysafe.ps1"
            marker = temp / "ran.txt"
            fake_keysafe.write_text(
                f"Set-Content -Path '{marker}' -Value ran -Encoding ASCII\n"
                "$index = [Array]::IndexOf($args, '-Command')\n"
                "if ($index -lt 0 -or $index -ge ($args.Count - 1)) { throw 'missing -Command' }\n"
                "$env:MUX_HOST_TOKEN = 'test-token'\n"
                "Invoke-Expression ([string]$args[$index + 1])\n"
                "if ($null -eq $LASTEXITCODE) { exit 0 }\n"
                "exit $LASTEXITCODE\n",
                encoding="utf-8",
            )
            start_ft = subprocess.check_output(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-Command",
                    f"(Get-Process -Id {os.getpid()}).StartTime.ToFileTimeUtc()",
                ],
                text=True,
            ).strip().splitlines()[-1].strip()
            grant = Path(tempfile.gettempdir()) / f"muxd-keysafe-grant-test-{os.getpid()}-{time.time_ns()}.txt"
            grant.write_text(
                f"{os.getpid()} {start_ft}\n{fake_keysafe.resolve()}\ncorrect-token\n",
                encoding="ascii",
            )
            env = os.environ.copy()
            env.pop("MUXD_ALLOW_KEYSAFE_OVERRIDE", None)
            base_args = [
                str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                "-RuntimeRoot", str(temp), "-Keysafe", str(fake_keysafe), "-TaskChild",
                "-ParentPid", str(os.getpid()), "-ParentStartFileTime", start_ft,
                "-KeysafeGrant", str(grant),
            ]
            wrong = subprocess.run(
                base_args + ["-KeysafeGrantToken", "wrong-token"],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            self.assertNotEqual(wrong.returncode, 0, "a grant with the wrong nonce must be refused")
            self.assertIn("Keysafe override is disabled", (wrong.stdout + wrong.stderr).decode(errors="replace"))
            self.assertTrue(grant.exists(), "a refused grant is not consumed")
            self.assertFalse(marker.exists(), "the keysafe override must not run on refusal")
            good = subprocess.run(
                base_args + ["-KeysafeGrantToken", "correct-token"],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            self.assertEqual(good.returncode, 0,
                             f"matching parent-bound grant should run: {good.stderr.decode(errors='replace')}")
            self.assertTrue(marker.exists(), "the keysafe override ran after grant validation")
            self.assertFalse(grant.exists(), "a valid grant is one-time and consumed immediately")
            marker.unlink()
            blocked_grant = Path(tempfile.gettempdir()) / f"muxd-keysafe-grant-ro-{os.getpid()}-{time.time_ns()}.txt"
            blocked_grant.write_text(
                f"{os.getpid()} {start_ft}\n{fake_keysafe.resolve()}\ncorrect-token\n",
                encoding="ascii",
            )
            # Hold DELETE access without sharing it: the child can still open for read/write because
            # this handle shares READ|WRITE and the child shares DELETE, but File.Delete is refused
            # by this handle's missing delete sharing. This reaches deletion after successful validation.
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CreateFileW.argtypes = [
                wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
            ]
            kernel32.CreateFileW.restype = wintypes.HANDLE
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            holder = kernel32.CreateFileW(
                str(blocked_grant), 0x00010000, 0x00000003, None, 3, 0x80, None
            )
            if not holder or holder == ctypes.c_void_p(-1).value:
                raise OSError(ctypes.get_last_error(), "could not hold delete access on grant")
            try:
                failed_delete = subprocess.run(
                    [str(blocked_grant) if x == str(grant) else x for x in base_args]
                    + ["-KeysafeGrantToken", "correct-token"],
                    cwd=str(temp), stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
                )
                self.assertNotEqual(failed_delete.returncode, 0,
                                    "a grant whose exclusive consumption fails must not authorize")
                self.assertIn("Keysafe override is disabled",
                              (failed_delete.stdout + failed_delete.stderr).decode(errors="replace"))
                self.assertTrue(blocked_grant.exists(), "the unconsumed grant remains on disk")
                self.assertFalse(marker.exists(), "the override must not run when deletion fails")
            finally:
                kernel32.CloseHandle(holder)
                try:
                    blocked_grant.unlink()
                except OSError:
                    pass
            concurrent_grant = Path(tempfile.gettempdir()) / f"muxd-keysafe-grant-race-{os.getpid()}-{time.time_ns()}.txt"
            concurrent_grant.write_text(
                f"{os.getpid()} {start_ft}\n{fake_keysafe.resolve()}\ncorrect-token\n",
                encoding="ascii",
            )
            try:
                concurrent_args = [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                    "-RuntimeRoot", str(temp), "-Keysafe", str(fake_keysafe), "-TaskChild",
                    "-ParentPid", str(os.getpid()), "-ParentStartFileTime", start_ft,
                    "-KeysafeGrant", str(concurrent_grant), "-KeysafeGrantToken", "correct-token",
                ]
                procs = [
                    subprocess.Popen(concurrent_args, cwd=str(temp), stdin=subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     creationflags=CREATE_NO_WINDOW, env=env)
                    for _ in range(2)
                ]
                results = [p.communicate(timeout=30) + (p.returncode,) for p in procs]
                successes = [r for r in results if r[2] == 0]
                self.assertEqual(len(successes), 1,
                                 f"exactly one concurrent consumer may use the grant: {results}")
                self.assertFalse(concurrent_grant.exists(), "the winning consumer deleted the grant")
                self.assertTrue(marker.exists(), "the one winning consumer ran the override")
            finally:
                try:
                    concurrent_grant.unlink()
                except OSError:
                    pass
        finally:
            if grant is not None:
                try:
                    grant.unlink()
                except OSError:
                    pass
            shutil.rmtree(temp, ignore_errors=True)

    def test_positional_keysafe_argument_cannot_bypass_override_gate(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-keysafe-pos-"))
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text("import time\ntime.sleep(1)\n", encoding="utf-8")
            marker = temp / "positional-ran.txt"
            fake_keysafe = temp / "fake-keysafe.ps1"
            fake_keysafe.write_text(
                f"Set-Content -Path '{marker}' -Value ran -Encoding ASCII\nexit 0\n",
                encoding="utf-8",
            )
            env = os.environ.copy()
            env.pop("MUXD_ALLOW_KEYSAFE_OVERRIDE", None)
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                    "-RuntimeRoot", str(temp), str(fake_keysafe),
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            self.assertNotEqual(result.returncode, 0, "positional binding must be disabled")
            self.assertFalse(marker.exists(), "a positional path must not become KeysafeOverride")
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_keysafe_authorized_switch_cannot_bypass_the_environment_gate(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-keysafe-auth-"))
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text("import time\ntime.sleep(1)\n", encoding="utf-8")
            (temp / "fake-keysafe.ps1").write_text("exit 0\n", encoding="utf-8")
            env = os.environ.copy()
            env.pop("MUXD_ALLOW_KEYSAFE_OVERRIDE", None)
            result = subprocess.run(
                [
                    str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                    "-RuntimeRoot", str(temp), "-Keysafe", str(temp / "fake-keysafe.ps1"),
                    "-KeysafeAuthorized",
                ],
                cwd=str(temp), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW, env=env, timeout=30,
            )
            output = (result.stdout + result.stderr).decode(errors="replace")
            self.assertNotEqual(result.returncode, 0, "-KeysafeAuthorized must not exist as a gate bypass")
        finally:
            shutil.rmtree(temp, ignore_errors=True)

    def test_leaf_launched_by_task_wrapper_is_outside_the_nonbreakaway_job(self):
        temp = Path(tempfile.mkdtemp(prefix="muxd-breakaway-"))
        outer_handle = None
        job = None
        probe_pid = 0
        old_override = os.environ.get("MUXD_ALLOW_KEYSAFE_OVERRIDE")
        os.environ["MUXD_ALLOW_KEYSAFE_OVERRIDE"] = "1"
        try:
            ops = temp / "ops"
            ops.mkdir()
            shutil.copy2(LAUNCH_SCRIPT, ops / "launch_muxd.ps1")
            (temp / "muxd.py").write_text(
                "import ctypes, json, os, subprocess, sys, time\n"
                "from ctypes import wintypes\n"
                "from pathlib import Path\n"
                "k = ctypes.windll.kernel32\n"
                "k.GetCurrentProcess.restype = wintypes.HANDLE\n"
                "k.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]\n"
                "k.IsProcessInJob.restype = wintypes.BOOL\n"
                "in_job = wintypes.BOOL(False)\n"
                "ok = k.IsProcessInJob(k.GetCurrentProcess(), None, ctypes.byref(in_job))\n"
                "breakaway = {}\n"
                "try:\n"
                "    grandchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(0.05)'], creationflags=0x01000000)\n"
                "    grandchild.wait(5)\n"
                "    breakaway = {'ok': True}\n"
                "except OSError as error:\n"
                "    breakaway = {'ok': False, 'winerror': getattr(error, 'winerror', None), 'error': str(error)}\n"
                "payload = {'pid': os.getpid(), 'inJob': bool(in_job.value), 'ok': bool(ok), 'breakaway': breakaway, 'token': os.environ.get('MUX_HOST_TOKEN'), 'argv': sys.argv}\n"
                "Path(__file__).with_name('probe.json').write_text(json.dumps(payload), encoding='utf-8')\n"
                "time.sleep(1.2)\n",
                encoding="utf-8",
            )
            (temp / "fake-keysafe.ps1").write_text(
                "$index = [Array]::IndexOf($args, '-Command')\n"
                "if ($index -lt 0 -or $index -ge ($args.Count - 1)) { throw 'missing -Command' }\n"
                "$env:MUX_HOST_TOKEN = 'test-token'\n"
                "Invoke-Expression ([string]$args[$index + 1])\n"
                "if ($null -eq $LASTEXITCODE) { exit 0 }\n"
                "exit $LASTEXITCODE\n",
                encoding="utf-8",
            )

            k32 = ctypes.windll.kernel32
            k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
            k32.CreateJobObjectW.restype = wintypes.HANDLE
            k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
            k32.SetInformationJobObject.restype = wintypes.BOOL
            k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
            k32.AssignProcessToJobObject.restype = wintypes.BOOL
            k32.ResumeThread.argtypes = [wintypes.HANDLE]
            k32.ResumeThread.restype = wintypes.DWORD
            k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            k32.WaitForSingleObject.restype = wintypes.DWORD
            k32.CreateProcessW.argtypes = [
                wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p,
                wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
                ctypes.POINTER(_STARTUPINFOW), ctypes.POINTER(_PROCESS_INFORMATION),
            ]
            k32.CreateProcessW.restype = wintypes.BOOL
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            k32.CloseHandle.restype = wintypes.BOOL
            k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            k32.OpenProcess.restype = wintypes.HANDLE
            k32.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
            k32.IsProcessInJob.restype = wintypes.BOOL

            job = k32.CreateJobObjectW(None, None)
            self.assertTrue(job, "CreateJobObjectW failed")
            limits = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            self.assertTrue(
                k32.SetInformationJobObject(
                    job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(limits), ctypes.sizeof(limits)
                ),
                "SetInformationJobObject failed",
            )

            args = [
                str(POWERSHELL), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-File", str(ops / "launch_muxd.ps1"), "-Profile", "production",
                "-RuntimeRoot", str(temp), "-Keysafe", str(temp / "fake-keysafe.ps1"),
            ]
            command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline(args))
            startup = _STARTUPINFOW()
            startup.cb = ctypes.sizeof(startup)
            process_info = _PROCESS_INFORMATION()
            started = time.monotonic()
            created = k32.CreateProcessW(
                None, command_line, None, None, False, CREATE_SUSPENDED | CREATE_NO_WINDOW,
                None, str(temp), ctypes.byref(startup), ctypes.byref(process_info),
            )
            self.assertTrue(created, f"CreateProcessW failed: {ctypes.WinError()}")
            outer_handle = process_info.hProcess
            thread_handle = process_info.hThread
            try:
                self.assertTrue(
                    k32.AssignProcessToJobObject(job, process_info.hProcess),
                    f"AssignProcessToJobObject failed: {ctypes.WinError()}",
                )
                k32.ResumeThread(thread_handle)
            finally:
                k32.CloseHandle(thread_handle)

            probe_path = temp / "probe.json"
            deadline = time.time() + 15
            while time.time() < deadline:
                if probe_path.exists():
                    break
                self.assertEqual(
                    k32.WaitForSingleObject(outer_handle, 0),
                    WAIT_TIMEOUT,
                    "task wrapper exited before the detached leaf started",
                )
                time.sleep(0.1)
            self.assertTrue(probe_path.exists(), "detached leaf never wrote its probe")
            probe = json.loads(probe_path.read_text(encoding="utf-8"))
            probe_pid = int(probe.get("pid") or 0)
            self.assertTrue(probe.get("ok"), probe)
            self.assertEqual(
                probe.get("token"), "test-token",
                "the wrapper did not run the injected -Keysafe override; it may have executed real keysafe",
            )
            outer_in_job = wintypes.BOOL(False)
            self.assertTrue(k32.IsProcessInJob(outer_handle, job, ctypes.byref(outer_in_job)))
            self.assertTrue(outer_in_job.value, "test wrapper was not actually inside the non-breakaway job")
            leaf_handle = k32.OpenProcess(0x1000, False, probe_pid)
            self.assertTrue(leaf_handle, f"could not open leaf process {probe_pid}: {ctypes.WinError()}")
            try:
                leaf_in_job = wintypes.BOOL(False)
                self.assertTrue(k32.IsProcessInJob(leaf_handle, job, ctypes.byref(leaf_in_job)))
                self.assertFalse(
                    leaf_in_job.value,
                    f"leaf inherited the task job: {probe}",
                )
            finally:
                k32.CloseHandle(leaf_handle)
            self.assertTrue(probe.get("breakaway", {}).get("ok"),
                            f"leaf could not break away from its job: {probe}")
            self.assertTrue(
                wait_is_timeout(k32, outer_handle, 300),
                "outer task wrapper stopped waiting while the leaf was still alive",
            )
            self.assertTrue(
                wait_object(k32, outer_handle, 15000),
                "outer task wrapper did not exit after the leaf exited",
            )
            elapsed = time.monotonic() - started
            self.assertGreaterEqual(elapsed, 1.0, "outer wrapper did not stay attached for the leaf lifetime")
        finally:
            if probe_pid:
                subprocess.run(
                    ["taskkill.exe", "/PID", str(probe_pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
                )
            if job:
                close_job = getattr(ctypes.windll.kernel32, "CloseHandle")
                close_job.argtypes = [wintypes.HANDLE]
                close_job(job)
            if outer_handle:
                close_handle = ctypes.windll.kernel32.CloseHandle
                close_handle.argtypes = [wintypes.HANDLE]
                close_handle(outer_handle)
            if old_override is None:
                os.environ.pop("MUXD_ALLOW_KEYSAFE_OVERRIDE", None)
            else:
                os.environ["MUXD_ALLOW_KEYSAFE_OVERRIDE"] = old_override
            shutil.rmtree(temp, ignore_errors=True)


def wait_is_timeout(k32, handle, milliseconds):
    return k32.WaitForSingleObject(handle, milliseconds) == WAIT_TIMEOUT


def wait_object(k32, handle, milliseconds):
    return k32.WaitForSingleObject(handle, milliseconds) == WAIT_OBJECT_0


def ctypes_pid_alive(pid):
    k32 = ctypes.windll.kernel32
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    k32.GetExitCodeProcess.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = k32.OpenProcess(0x1000, False, int(pid))
    if not handle:
        return False
    try:
        code = wintypes.DWORD(0)
        if not k32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == 259  # STILL_ACTIVE
    finally:
        k32.CloseHandle(handle)


if __name__ == "__main__":
    unittest.main()
