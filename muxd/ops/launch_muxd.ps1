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
[CmdletBinding(PositionalBinding=$false)]
param(
    [string]$Profile = $(if ($env:MUXD_PROFILE) { $env:MUXD_PROFILE } else { "production" }),
    [string]$RuntimeRoot = "",
    [Alias("Keysafe")][string]$KeysafeOverride = "",
    [switch]$TaskChild,
    [string]$KeysafeGrant = "",
    [string]$KeysafeGrantToken = "",
    [string]$StartupHandshake = "",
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
if ($StartupHandshake) {
    $handshakeClock = [System.Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path -LiteralPath $StartupHandshake)) {
        if ($handshakeClock.Elapsed.TotalSeconds -gt 15) {
            throw "startup handshake timed out before the launcher adopted this wrapper"
        }
        Start-Sleep -Milliseconds 20
    }
    try { Remove-Item -LiteralPath $StartupHandshake -Force -ErrorAction SilentlyContinue } catch {}
}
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
        $overrideAuthorized = $env:MUXD_ALLOW_KEYSAFE_OVERRIDE -eq "1"
        $canonicalOverride = [IO.Path]::GetFullPath($KeysafeOverride)
        if (-not $overrideAuthorized -and $TaskChild -and $KeysafeGrant -and $KeysafeGrantToken -and $ParentPid -gt 0 -and $ParentStartFileTime -gt 0) {
            try {
                $grantParent = Get-Process -Id $ParentPid -ErrorAction Stop
                $grantParentMatches = ($grantParent.StartTime.ToFileTimeUtc() -eq $ParentStartFileTime)
                $grantFull = [IO.Path]::GetFullPath($KeysafeGrant)
                $tempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
                $inTemp = $grantFull.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)
                $grantOwnerOk = $false
                if ($inTemp -and (Test-Path -LiteralPath $grantFull)) {
                    $grantItem = Get-Item -LiteralPath $grantFull -ErrorAction Stop
                    $recent = ($grantItem.LastWriteTimeUtc -gt [datetime]::UtcNow.AddMinutes(-2))
                    $acl = Get-Acl -LiteralPath $grantFull -ErrorAction Stop
                    $ownerMatches = ($acl.Owner -eq [System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
                    $grantOwnerOk = ($recent -and $ownerMatches)
                }
                if ($grantParentMatches -and $inTemp -and $grantOwnerOk) {
                    $grantStream = $null
                    $grantReader = $null
                    try {
                        $grantStream = [System.IO.File]::Open(
                            $grantFull,
                            [System.IO.FileMode]::Open,
                            [System.IO.FileAccess]::ReadWrite,
                            [System.IO.FileShare]::Delete
                        )
                        $grantReader = [System.IO.StreamReader]::new($grantStream)
                        $grantText = $grantReader.ReadToEnd()
                        $grantLines = @($grantText -split "\r?\n" | Where-Object { $_ -ne "" })
                        if ($grantLines.Count -ge 3 -and
                            $grantLines[0] -eq ("$ParentPid $ParentStartFileTime") -and
                            [string]::Equals([IO.Path]::GetFullPath($grantLines[1]), $canonicalOverride, [StringComparison]::OrdinalIgnoreCase) -and
                            [string]::Equals($grantLines[2], $KeysafeGrantToken, [StringComparison]::Ordinal)) {
                            # Consume exclusively before authorizing: the file is deleted while this
                            # handle denies read/write sharing, so a concurrent consumer cannot reuse it.
                            [System.IO.File]::Delete($grantFull)
                            $overrideAuthorized = $true
                        }
                    } finally {
                        if ($grantReader -ne $null) { try { $grantReader.Dispose() } catch {} }
                        if ($grantStream -ne $null) { try { $grantStream.Dispose() } catch {} }
                    }
                }
            } catch {
                $overrideAuthorized = $false
            }
        }
        if (-not $overrideAuthorized) {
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
function Get-ProcessSnapshot {
    try {
        $rows = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, CreationDate)
        return [pscustomobject]@{ Ok = $true; Rows = $rows; Error = '' }
    } catch {
        return [pscustomobject]@{ Ok = $false; Rows = @(); Error = $_.Exception.Message }
    }
}
function Get-TargetDescendants([int]$rootPid, $all) {
    $byPid = @{}
    $children = @{}
    foreach ($proc in $all) {
        $procPid = [int]$proc.ProcessId
        $byPid[$procPid] = $proc
        $parentPid = [int]$proc.ParentProcessId
        if (-not $children.ContainsKey($parentPid)) { $children[$parentPid] = New-Object System.Collections.Generic.List[object] }
        $children[$parentPid].Add($proc)
    }
    $result = New-Object System.Collections.Generic.List[object]
    $queue = New-Object System.Collections.Generic.Queue[object]
    $seen = @{}
    $rootRow = $byPid[$rootPid]
    $rootCreated = $null
    if ($rootRow) { $rootCreated = $rootRow.CreationDate }
    $queue.Enqueue([pscustomobject]@{ Pid=$rootPid; Created=$rootCreated })
    $seen[$rootPid] = $true
    while ($queue.Count -gt 0) {
        $parent = $queue.Dequeue()
        if (-not $children.ContainsKey([int]$parent.Pid)) { continue }
        foreach ($proc in $children[[int]$parent.Pid]) {
            $childPid = [int]$proc.ProcessId
            if ($childPid -eq $targetPid -or $childPid -eq $outerPid -or $seen.ContainsKey($childPid)) { continue }
            $childCreated = $proc.CreationDate
            if ($parent.Created -and $childCreated -and $childCreated -lt $parent.Created) { continue }
            $seen[$childPid] = $true
            $result.Add([pscustomobject]@{ Pid=$childPid; Created=$childCreated })
            $queue.Enqueue([pscustomobject]@{ Pid=$childPid; Created=$childCreated })
        }
    }
    return $result
}
function Get-AliveTracked($tracked, $all) {
    $alive = New-Object System.Collections.Generic.List[object]
    $byPid = @{}
    foreach ($proc in $all) { $byPid[[int]$proc.ProcessId] = $proc }
    foreach ($key in @($tracked.Keys)) {
        $entry = $tracked[$key]
        $proc = $byPid[[int]$entry.Pid]
        if ($proc -and $entry.Created -and $proc.CreationDate -eq $entry.Created) {
            $alive.Add($entry)
        } elseif ($proc -and -not $entry.Created) {
            $alive.Add($entry)
        } else {
            $tracked.Remove($key)
        }
    }
    return $alive
}
function Add-TrackedDescendants($tracked, [int]$rootPid, $all) {
    foreach ($d in @(Get-TargetDescendants $rootPid $all)) {
        $tracked["$($d.Pid)|$($d.Created)"] = $d
    }
}
function Update-TrackedDiscovery($tracked, $all) {
    Add-TrackedDescendants $tracked $targetPid $all
    foreach ($entry in @(Get-AliveTracked $tracked $all)) {
        Add-TrackedDescendants $tracked ([int]$entry.Pid) $all
    }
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
        $tracked = @{}
        $last = @()
        for ($attempt = 0; $attempt -lt 8; $attempt++) {
            $snapshot = Get-ProcessSnapshot
            if (-not $snapshot.Ok) {
                Start-Sleep -Milliseconds 150
                continue
            }
            Update-TrackedDiscovery $tracked $snapshot.Rows
            $alive = @(Get-AliveTracked $tracked $snapshot.Rows)
            if ($alive.Count -eq 0) { break }
            $last = @($alive | ForEach-Object { $_.Pid })
            $ordered = @($alive | Sort-Object { if ($_.Created) { $_.Created } else { [datetime]::MinValue } } -Descending)
            foreach ($entry in $ordered) {
                $childPid = [int]$entry.Pid
                if ($childPid -ne $targetPid -and $childPid -ne $outerPid) {
                    try { Stop-Process -Id $childPid -Force -ErrorAction Stop } catch {}
                }
            }
            Start-Sleep -Milliseconds 150
        }
        $remaining = @()
        $verified = $false
        for ($verify = 0; $verify -lt 3; $verify++) {
            $finalSnapshot = Get-ProcessSnapshot
            if (-not $finalSnapshot.Ok) {
                Start-Sleep -Milliseconds 100
                continue
            }
            Update-TrackedDiscovery $tracked $finalSnapshot.Rows
            $remaining = @(Get-AliveTracked $tracked $finalSnapshot.Rows | ForEach-Object { $_.Pid })
            $verified = $true
            break
        }
        if (-not $verified) {
            $remaining = @($tracked.Values | ForEach-Object { $_.Pid } | Select-Object -Unique)
            [Console]::Error.WriteLine("watchdog: outer task process $outerPid exited; process enumeration failed, verification unavailable; retained tracked processes: $($remaining -join ',')")
        } elseif ($remaining.Count -gt 0) {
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
    # Compile the adoption helper before launching so a fast child exit cannot beat OpenProcess.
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
    public static IntPtr OpenHandle(int pid) {
        const uint SYNCHRONIZE = 0x00100000;
        const uint QUERY_LIMITED = 0x1000;
        IntPtr h = OpenProcess(SYNCHRONIZE | QUERY_LIMITED, false, pid);
        if (h == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed for pid " + pid);
        return h;
    }
    public static int WaitAndGetExitCodeHandle(IntPtr h) {
        uint wait = WaitForSingleObject(h, 0xFFFFFFFF);
        if (wait != 0)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
        uint code;
        if (!GetExitCodeProcess(h, out code))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
        return unchecked((int)code);
    }
    public static int WaitAndGetExitCode(int pid) {
        IntPtr h = OpenHandle(pid);
        try {
            return WaitAndGetExitCodeHandle(h);
        } finally {
            CloseHandle(h);
        }
    }
    public static void CloseHandleForWait(IntPtr h) {
        if (h != IntPtr.Zero) CloseHandle(h);
    }
}
"@
    }
    $startupHandshake = Join-Path $env:TEMP ("muxd-startup-" + [guid]::NewGuid().ToString("N") + ".ready")
    $keysafeGrant = ""
    $keysafeGrantToken = ""
    if ($KeysafeOverride) {
        $keysafeGrant = Join-Path $env:TEMP ("muxd-keysafe-grant-" + [guid]::NewGuid().ToString("N") + ".txt")
        $keysafeGrantToken = [guid]::NewGuid().ToString("N")
        $canonicalKeysafe = [IO.Path]::GetFullPath($effectiveKeysafe)
        [System.IO.File]::WriteAllText(
            $keysafeGrant,
            (@("$PID $parentStartFileTime", $canonicalKeysafe, $keysafeGrantToken) -join "`r`n"),
            [System.Text.UTF8Encoding]::new($false)
        )
    }
    try {
        $keysafeArg = if ($KeysafeOverride) { " -Keysafe " + (Quote-WinArg $effectiveKeysafe) + " -KeysafeGrant " + (Quote-WinArg $keysafeGrant) + " -KeysafeGrantToken " + (Quote-WinArg $keysafeGrantToken) } else { "" }
        $innerCommand = (Quote-WinArg $powershell) + " -WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
            (Quote-WinArg $PSCommandPath) + " -Profile production -RuntimeRoot " + (Quote-WinArg $root) +
            $keysafeArg + " -TaskChild -ParentPid $PID -ParentStartFileTime $parentStartFileTime -StartupHandshake " + (Quote-WinArg $startupHandshake)
        $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $innerCommand
            CurrentDirectory = $root
        }
        if ($null -eq $created -or [int]$created.ReturnValue -ne 0) {
            $code = if ($null -eq $created) { "null" } else { [string]$created.ReturnValue }
            throw "could not launch detached muxd wrapper outside the task job (Win32_Process.Create returned $code)"
        }
        $detachedPid = [int]$created.ProcessId
        $detachedHandle = [IntPtr]::Zero
        try {
            $detachedHandle = [MuxdDetachedWait]::OpenHandle($detachedPid)
            Set-Content -LiteralPath $startupHandshake -Value "ready" -Encoding ASCII -ErrorAction Stop
            $detachedExitCode = [MuxdDetachedWait]::WaitAndGetExitCodeHandle($detachedHandle)
        } catch {
            throw "detached muxd wrapper exited before its exit status could be adopted (pid $detachedPid): $($_.Exception.Message)"
        } finally {
            if ($detachedHandle -ne [IntPtr]::Zero) {
                try { [MuxdDetachedWait]::CloseHandleForWait($detachedHandle) } catch {}
            }
        }
        exit $detachedExitCode
    } finally {
        Remove-Item -LiteralPath $startupHandshake -Force -ErrorAction SilentlyContinue
        if ($keysafeGrant) { Remove-Item -LiteralPath $keysafeGrant -Force -ErrorAction SilentlyContinue }
    }
}
& $python $entry @profileArgs
exit $LASTEXITCODE
