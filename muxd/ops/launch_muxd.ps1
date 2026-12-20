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
    [int]$ParentPid = 0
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
    $effectiveKeysafe = if ($KeysafeOverride) { $KeysafeOverride } else { $keysafe }
    if ($TaskChild) {
        if ($ParentPid -gt 0) {
            $parentStart = 0L
            try {
                $parentStart = (Get-Process -Id $ParentPid -ErrorAction Stop).StartTime.ToFileTimeUtc()
            } catch {
                throw "parent task process $ParentPid is not running; refusing an orphan-prone launch"
            }
            # Stopping the scheduled task kills only the outer PowerShell. Watch it from inside the
            # detached wrapper and tear down this wrapper's process tree so pythonw/keysafe do not orphan.
            $watchBody = @'
param([int]$outerPid, [long]$outerStart, [int]$targetPid)
while ($true) {
    $outer = Get-Process -Id $outerPid -ErrorAction SilentlyContinue
    $target = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if (-not $target) { break }
    $same = $false
    if ($outer) {
        try { $same = ($outer.StartTime.ToFileTimeUtc() -eq $outerStart) } catch { $same = $false }
    }
    if (-not $same) {
        & taskkill.exe /PID $targetPid /T /F | Out-Null
        break
    }
    Start-Sleep -Milliseconds 500
}
'@
            Start-Job -ScriptBlock ([scriptblock]::Create($watchBody)) -ArgumentList $ParentPid, $parentStart, $PID | Out-Null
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
    $innerCommand = (Quote-WinArg $powershell) + " -WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
        (Quote-WinArg $PSCommandPath) + " -Profile production -RuntimeRoot " + (Quote-WinArg $root) +
        " -Keysafe " + (Quote-WinArg $effectiveKeysafe) + " -TaskChild -ParentPid $PID"
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $innerCommand
        CurrentDirectory = $root
    }
    if ($null -eq $created -or [int]$created.ReturnValue -ne 0) {
        $code = if ($null -eq $created) { "null" } else { [string]$created.ReturnValue }
        throw "could not launch detached muxd wrapper outside the task job (Win32_Process.Create returned $code)"
    }
    $detachedPid = [int]$created.ProcessId
    try {
        $detached = [System.Diagnostics.Process]::GetProcessById($detachedPid)
    } catch {
        throw "detached muxd wrapper exited before its exit status could be adopted (pid $detachedPid)"
    }
    $detached.WaitForExit()
    exit $detached.ExitCode
}
& $python $entry @profileArgs
exit $LASTEXITCODE
