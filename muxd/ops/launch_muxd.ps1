# launch_muxd.ps1 - the SINGLE launch entrypoint for muxd, wrapped so MUX_HOST_TOKEN is injected
# from the keysafe DPAPI vault instead of living plaintext in muxd.env.
#
# Every relaunch path funnels through the MuxdSessionHost scheduled task (restart_muxd.ps1 and
# watch_muxd.ps1 both call Start-ScheduledTask MuxdSessionHost), and that task runs this file via
# launch_muxd.vbs (hidden). So wrapping here covers boot, manual restart, and watchdog recovery.
#
# keysafe 'run' sets MUX_HOST_TOKEN on its own process; the child inherits it. pythonw is a
# GUI-subsystem exe that PowerShell would NOT wait on, which would make the scheduled task flip to
# 'Ready' while muxd runs orphaned -- so the child is started via .NET ProcessStartInfo with
# UseShellExecute=$false and WaitForExit(), keeping the whole chain attached and the task 'Running'.
[CmdletBinding()]
param(
    [string]$Profile = $(if ($env:MUXD_PROFILE) { $env:MUXD_PROFILE } else { "production" }),
    [string]$RuntimeRoot = "",
    [Alias("Keysafe")][string]$KeysafeOverride = "",
    [switch]$TaskChild,
    [switch]$KeysafeAuthorized,
    [int]$ParentPid = 0,
    [long]$ParentStartFileTime = 0
)
$ErrorActionPreference = "Stop"
$root = if ($RuntimeRoot) { [IO.Path]::GetFullPath($RuntimeRoot) } else { Split-Path -Parent $PSScriptRoot }
$env:MUXD_PROFILE = $Profile
if ($Profile -ne "production") {
    $env:MUXD_RUNTIME_ROOT = $root
    $env:MUXD_ENV_FILE = Join-Path $root "muxd.env"
}
$profileArgs = @("--profile", $Profile)
$python = if ($Profile -eq "production") { "C:\Python311\pythonw.exe" } else { "C:\Python311\python.exe" }
$entry = Join-Path $root "muxd.py"
if (-not (Test-Path -LiteralPath $entry)) { throw "muxd entrypoint not found: $entry" }
# Profile-scoped launches do not consult production keysafe/task/path resources. The profile
# contract resolves MUXD_TOKEN_SOURCE and refuses missing isolation before the child starts.
if ($Profile -eq "production") {
    $quotedPython = $python.Replace("'", "''")
    $quotedEntry = $entry.Replace("'", "''")
    # Do not launch through ShellExecute: on this host it lands the child in a non-breakaway job,
    # which traps Start-BreakawayLeaf. A .NET ProcessStartInfo with UseShellExecute=$false uses
    # CreateProcess directly in this already-detached wrapper and waits for the leaf.
    $childTemplate = @'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = '__PYTHON__'
$psi.Arguments = '"__ENTRY__" --profile production'
$psi.UseShellExecute = $false
$proc = [System.Diagnostics.Process]::Start($psi)
$proc.WaitForExit()
exit $proc.ExitCode
'@
    $child = $childTemplate.Replace('__PYTHON__', $quotedPython).Replace('__ENTRY__', $quotedEntry)
    $keysafe =Join-Path $env:USERPROFILE ".claude\skills\keysafe\scripts\keysafe.ps1"
    $effectiveKeysafe = $keysafe
    if ($KeysafeOverride) {
        if ($env:MUXD_ALLOW_KEYSAFE_OVERRIDE -ne "1" -and -not $KeysafeAuthorized) {
            throw "-Keysafe override is disabled; set MUXD_ALLOW_KEYSAFE_OVERRIDE=1 only for controlled test harnesses"
        }
        if (-not (Test-Path -LiteralPath $KeysafeOverride)) {
            throw "keysafe override not found: $KeysafeOverride"
        }
        $effectiveKeysafe = [IO.Path]::GetFullPath($KeysafeOverride)
    }
    if ($TaskChild) {
        if ($ParentPid -gt 0) {
            if ($ParentStartFileTime -le 0) {
                throw "parent task start token is missing; refusing an orphan-prone launch"
            }
            # Stopping the scheduled task kills only the outer PowerShell. Watch it from inside the
            # detached wrapper (a background runspace, never a child process in the wrapper's own
            # process tree) and terminate descendants directly, deepest first, before exiting.
            $watchBody = @'
param([int]$outerPid, [long]$outerStart, [int]$targetPid)
function Get-TargetDescendants([int]$rootPid) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId)
    $result = New-Object System.Collections.Generic.List[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $seen = @{}
    $queue.Enqueue($rootPid)
    while ($queue.Count -gt 0) {
        $parent = $queue.Dequeue()
        foreach ($proc in $all) {
            if ($proc.ParentProcessId -eq $parent) {
                $childPid = [int]$proc.ProcessId
                if ($childPid -ne $targetPid -and $childPid -ne $outerPid -and -not $seen.ContainsKey($childPid)) {
                    $seen[$childPid] = $true
                    $result.Add($childPid)
                    $queue.Enqueue($childPid)
                }
            }
        }
    }
    return $result
}
while ($true) {
    $target = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if (-not $target) { break }
    $outer = Get-Process -Id $outerPid -ErrorAction SilentlyContinue
    $same = $false
    if ($outer) {
        try { $same = ($outer.StartTime.ToFileTimeUtc() -eq $outerStart) } catch { $same = $false }
    }
    if (-not $same) {
        $last = @()
        for ($attempt = 0; $attempt -lt 8; $attempt++) {
            $descendants = @(Get-TargetDescendants $targetPid)
            if ($descendants.Count -eq 0) { break }
            $last = $descendants
            [array]::Reverse($descendants)
            foreach ($childPid in $descendants) {
                if ($childPid -ne $targetPid -and $childPid -ne $outerPid) {
                    try { Stop-Process -Id $childPid -Force -ErrorAction Stop } catch {}
                }
            }
            Start-Sleep -Milliseconds 150
        }
        $remaining = @(Get-TargetDescendants $targetPid)
        if ($remaining.Count -gt 0) {
            [Console]::Error.WriteLine("watchdog: outer task process $outerPid exited; descendants still alive after retries: $($remaining -join ',') (last seen: $($last -join ','))")
        }
        [Environment]::Exit(1)
    }
    Start-Sleep -Milliseconds 500
}
'@
            $runspace = [runspacefactory]::CreateRunspace()
            $runspace.Open()
            $watcher = [powershell]::Create()
            $watcher.Runspace = $runspace
            $watcher.AddScript($watchBody).AddArgument($ParentPid).AddArgument($ParentStartFileTime).AddArgument($PID) | Out-Null
            $watcherHandle = $watcher.BeginInvoke()
        }
        & $effectiveKeysafe run mux-host-token -EnvVar MUX_HOST_TOKEN -Command $child
        exit $LASTEXITCODE
    }
    # The Task Scheduler action runs inside a non-breakaway outer job. Children inherit that job, so
    # Start-BreakawayLeaf cannot escape it. Ask WMI's service host (outside the job) to create the
    # wrapper that actually launches keysafe/pythonw, then stay alive waiting for that wrapper so
    # the scheduled task remains Running for muxd's lifetime exactly as it did before.
    $powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    function Quote-WinArg([string]$value) {
        $v = $value -replace '(\\*)"', '$1$1\"'
        $v = $v -replace '(\\+)$', '$1$1'
        return '"' + $v + '"'
    }
    $parentStartFileTime = 0L
    try {
        $parentStartFileTime = (Get-Process -Id $PID -ErrorAction Stop).StartTime.ToFileTimeUtc()
    } catch {
        throw "could not read task wrapper start time; refusing an orphan-prone launch"
    }
    $keysafeArg = if ($KeysafeOverride) { " -Keysafe " + (Quote-WinArg $effectiveKeysafe) + " -KeysafeAuthorized" } else { "" }
    $innerCommand = (Quote-WinArg $powershell) + " -WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
        (Quote-WinArg $PSCommandPath) + " -Profile production -RuntimeRoot " + (Quote-WinArg $root) +
        $keysafeArg + " -TaskChild -ParentPid $PID -ParentStartFileTime $parentStartFileTime"
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $innerCommand
        CurrentDirectory = $root
    }
    if ($null -eq $created -or [int]$created.ReturnValue -ne 0) {
        $code = if ($null -eq $created) { "null" } else { [string]$created.ReturnValue }
        throw "could not launch detached muxd wrapper outside the task job (Win32_Process.Create returned $code)"
    }
    $detachedPid = [int]$created.ProcessId
    if (-not ('MuxdDetachedWait' -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MuxdDetachedWait {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);
    public static uint WaitAndGetExitCode(int pid) {
        const uint SYNCHRONIZE = 0x00100000;
        const uint QUERY_LIMITED = 0x1000;
        IntPtr h = OpenProcess(SYNCHRONIZE | QUERY_LIMITED, false, pid);
        if (h == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed for pid " + pid);
        try {
            uint wait = WaitForSingleObject(h, 0xFFFFFFFF);
            if (wait != 0)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
            uint code;
            if (!GetExitCodeProcess(h, out code))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
            return code;
        } finally {
            CloseHandle(h);
        }
    }
}
"@
    }
    try {
        $detachedExitCode = [int][MuxdDetachedWait]::WaitAndGetExitCode($detachedPid)
    } catch {
        throw "detached muxd wrapper exited before its exit status could be adopted (pid $detachedPid): $($_.Exception.Message)"
    }
    exit $detachedExitCode
}
& $python $entry @profileArgs
exit $LASTEXITCODE
