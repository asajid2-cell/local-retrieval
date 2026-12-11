using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using CodexLocalRetrieval.Core.Agents;

namespace CodexLocalRetrieval.Core.Remote;

public sealed record RemoteUploadResult(bool Ok, string Detail, bool OnPc, bool Uncertain = false);

public static class RemoteUploadTransfer
{
    private static readonly TimeSpan TransferTimeout = TimeSpan.FromSeconds(30);

    // The upload id arrives over the relay, so the executing end treats it as untrusted input:
    // a strict token charset, the relay's own minting shape, and a resolved-path containment
    // check all have to agree before the id reaches Path.Combine or the scp remote path.
    private static readonly Regex UploadIdCharset =
        new(@"^[A-Za-z0-9._-]{1,64}$", RegexOptions.CultureInvariant);

    // Mirrors relay/server.js uploadIdPattern; ids are minted there as 'u' + base36 + '-' + base36.
    private static readonly Regex RelayUploadIdShape =
        new(@"^u[a-z0-9]+-[a-z0-9]+$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    /// <summary>
    /// Resolves the per-upload directory for <paramref name="uploadId"/> under
    /// <paramref name="destRoot"/> without touching the filesystem. Returns false with a
    /// user-facing <paramref name="detail"/> when the id is not a legal token or when it would
    /// resolve outside the upload root.
    /// </summary>
    public static bool TryResolveUploadDirectory(
        string destRoot,
        string? uploadId,
        out string destDir,
        out string detail)
    {
        destDir = "";
        if (string.IsNullOrWhiteSpace(uploadId))
        {
            detail = "file download refused: missing upload id";
            return false;
        }

        if (!UploadIdCharset.IsMatch(uploadId))
        {
            detail = "file download refused: upload id is not a valid token";
            return false;
        }

        // Containment runs on the broadest set that can reach it — before the narrower format
        // rules below — so the security-critical invariant is exercised rather than shadowed.
        string rootFull;
        string candidateFull;
        try
        {
            rootFull = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destRoot));
            candidateFull = Path.GetFullPath(Path.Combine(rootFull, uploadId));
        }
        catch
        {
            detail = "file download refused: upload id does not resolve to a usable folder";
            return false;
        }

        var prefix = rootFull + Path.DirectorySeparatorChar;
        if (candidateFull.Length <= prefix.Length
            || !candidateFull.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            detail = "file download refused: upload id resolves outside the upload folder";
            return false;
        }

        if (uploadId[0] == '.')
        {
            detail = "file download refused: upload id is not a valid token";
            return false;
        }

        if (!RelayUploadIdShape.IsMatch(uploadId))
        {
            detail = "file download refused: upload id does not match the expected upload id format";
            return false;
        }

        destDir = candidateFull;
        detail = "";
        return true;
    }

    public static async Task<RemoteUploadResult> FetchAndInsertAsync(
        string target,
        string uploadId,
        string filename,
        bool keep,
        string? muxName,
        string? insert,
        string intentId,
        Func<object, Task<string>> muxRequest,
        string? sessionId = null,
        string? generationId = null,
        Func<string, string, string, Task<bool>>? download = null,
        string? destinationRoot = null,
        string? sshConfigPath = null,
        int relayPort = DefaultRelayPort,
        Func<ProcessStartInfo, TimeSpan, Task<ContainedProcessRunResult>>? runProcess = null)
    {
        var safe = SanitizeFilename(filename);
        var destRoot = destinationRoot ?? (keep
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexMultiplexUploads")
            : Path.Combine(Path.GetTempPath(), "multiplex-uploads"));

        // Validate before any filesystem or scp side effect.
        if (!TryResolveUploadDirectory(destRoot, uploadId, out var destDir, out var refusal))
            return new RemoteUploadResult(false, refusal, false);

        try
        {
            Directory.CreateDirectory(destDir);
        }
        catch
        {
            return new RemoteUploadResult(false, "file download failed: local destination is unavailable", false);
        }

        var dest = Path.Combine(destDir, safe);

        if (download is not null)
        {
            try
            {
                if (!await download(uploadId, safe, dest))
                    return new RemoteUploadResult(false, "file download failed", false);
            }
            catch { return new RemoteUploadResult(false, "file download failed", false); }
            return await InsertDownloadedPathAsync(dest, filename, muxName, insert, intentId, muxRequest, sessionId, generationId);
        }

        // The relay's upload store is not reachable by path from the ssh account (the relay container owns
        // it 0600 under its own state dir), so the bytes come through the relay's command-bridge route:
        // ssh runs curl into a private remote temp, scp pulls that temp, and the temp is always removed.
        if (!TryBuildUploadRoute(relayPort, uploadId, RelayUploadName(filename), out var route))
            return new RemoteUploadResult(false, "file download refused: upload route is not a legal relay path", false);

        runProcess ??= RunContainedAsync;
        string? remoteTemp = null;
        try
        {
            ContainedProcessRunResult fetch;
            try
            {
                fetch = await runProcess(
                    BuildSshStartInfo(target, BuildRemoteFetchCommand(route), sshConfigPath), TransferTimeout);
            }
            catch (Exception ex)
            {
                return new RemoteUploadResult(false, $"file download failed: could not run ssh ({ex.GetType().Name})", false);
            }
            if (fetch.TimedOut)
                return new RemoteUploadResult(false, "file download timed out", false);
            if (fetch.ExitCode != 0)
                return new RemoteUploadResult(false, DescribeFetchFailure(fetch.ExitCode), false);
            if (!TryParseRemoteTemp(fetch.Stdout, out var parsedTemp))
                return new RemoteUploadResult(false, "file download failed: relay host did not report a temp file", false);
            remoteTemp = parsedTemp;

            ContainedProcessRunResult copy;
            try
            {
                copy = await runProcess(BuildScpStartInfo(target, remoteTemp, dest, sshConfigPath), TransferTimeout);
            }
            catch (Exception ex)
            {
                return new RemoteUploadResult(false, $"file download failed: could not run scp ({ex.GetType().Name})", false);
            }
            if (copy.TimedOut)
                return new RemoteUploadResult(false, "file download timed out", false);
            if (copy.ExitCode != 0 || !File.Exists(dest))
                return new RemoteUploadResult(false, $"file download failed (scp exit {copy.ExitCode})", false);
        }
        finally
        {
            if (remoteTemp is not null)
            {
                try { await runProcess(BuildSshStartInfo(target, $"rm -f -- '{remoteTemp}'", sshConfigPath), CleanupTimeout); }
                catch { /* a missed delete of a 0600 temp is not a failed download */ }
            }
        }

        return await InsertDownloadedPathAsync(dest, filename, muxName, insert, intentId, muxRequest, sessionId, generationId);
    }

    public const int DefaultRelayPort = 7682;
    private static readonly TimeSpan CleanupTimeout = TimeSpan.FromSeconds(10);

    // Mirrors relay/server.js isSafeUploadName: the stored name is a single [A-Za-z0-9._-] segment.
    private static readonly Regex RelayUploadNameShape =
        new(@"^[A-Za-z0-9._-]{1,120}$", RegexOptions.CultureInvariant);

    private static readonly Regex RemoteTempShape =
        new(@"^/[A-Za-z0-9._/-]{1,200}$", RegexOptions.CultureInvariant);

    /// <summary>The name the relay stored the upload under (its own sanitiser, not the PC's).</summary>
    internal static string RelayUploadName(string? filename)
    {
        var name = Path.GetFileName(filename ?? "file");
        var clean = Regex.Replace(name, "[^A-Za-z0-9._-]", "_");
        if (clean.Length > 120) clean = clean[..120];
        return RelayUploadNameShape.IsMatch(clean) && clean is not ("." or "..") ? clean : "file";
    }

    /// <summary>Builds the relay's loopback upload route; false when the id, name or port is not a legal segment.</summary>
    internal static bool TryBuildUploadRoute(int port, string? uploadId, string? name, out string url)
    {
        url = "";
        if (port is < 1 or > 65535) return false;
        if (string.IsNullOrEmpty(uploadId) || !UploadIdCharset.IsMatch(uploadId) || !RelayUploadIdShape.IsMatch(uploadId))
            return false;
        if (string.IsNullOrEmpty(name) || !RelayUploadNameShape.IsMatch(name) || name is "." or "..")
            return false;
        url = $"http://127.0.0.1:{port}/api/app-commands/uploads/{uploadId}/{name}";
        return true;
    }

    /// <summary>
    /// The remote shell fragment: the shared owner-only header guard (exit 77), a private 0600 temp
    /// (exit 78 when it cannot be made), then curl into it; curl's own exit code is the script's, and
    /// the temp is removed on any failure. On success stdout is the temp path. The command is one
    /// argv element, so no extra quoting layer is needed.
    /// </summary>
    internal static string BuildRemoteFetchCommand(string route) =>
        RemoteBridge.CommandBridgeHeaderGuard
        + "t=$(mktemp) || exit 78; chmod 600 \"$t\" || { rm -f \"$t\"; exit 78; }; "
        + $"curl --fail --silent --show-error --header \"@$h\" -o \"$t\" '{route}'; "
        + "c=$?; if [ $c -ne 0 ]; then rm -f \"$t\"; exit $c; fi; printf '%s\\n' \"$t\"";

    internal static string DescribeFetchFailure(int exitCode) => exitCode switch
    {
        77 => "file download failed: command-bridge credential unusable on the relay host (exit 77)",
        78 => "file download failed: could not create a private temp file on the relay host (exit 78)",
        255 => "file download failed: ssh could not reach the relay host (exit 255)",
        22 => "file download failed: relay refused the upload fetch (curl exit 22: HTTP error, e.g. 403 or 404)",
        _ => $"file download failed: relay fetch failed (curl exit {exitCode})",
    };

    internal static bool TryParseRemoteTemp(string? stdout, out string path)
    {
        path = "";
        var last = (stdout ?? "").Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).LastOrDefault();
        if (last is null || !RemoteTempShape.IsMatch(last) || last.Contains("..", StringComparison.Ordinal)) return false;
        path = last;
        return true;
    }

    internal static ProcessStartInfo BuildSshStartInfo(string target, string remoteCmd, string? sshConfigPath)
    {
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "ssh.exe"),
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        if (sshConfigPath is not null)
        {
            start.ArgumentList.Add("-F");
            start.ArgumentList.Add(sshConfigPath);
        }
        start.ArgumentList.Add("-n");
        start.ArgumentList.Add("-o");
        start.ArgumentList.Add("BatchMode=yes");
        start.ArgumentList.Add("-o");
        start.ArgumentList.Add("ConnectTimeout=10");
        start.ArgumentList.Add(target);
        start.ArgumentList.Add(remoteCmd);
        return start;
    }

    internal static ProcessStartInfo BuildScpStartInfo(string target, string remoteTemp, string localDest, string? sshConfigPath)
    {
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "scp.exe"),
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        if (sshConfigPath is not null)
        {
            start.ArgumentList.Add("-F");
            start.ArgumentList.Add(sshConfigPath);
        }
        start.ArgumentList.Add("-q");
        start.ArgumentList.Add("-o");
        start.ArgumentList.Add("BatchMode=yes");
        start.ArgumentList.Add("-o");
        start.ArgumentList.Add("ConnectTimeout=10");
        start.ArgumentList.Add($"{target}:{remoteTemp}");
        start.ArgumentList.Add(localDest);
        return start;
    }

    private static Task<ContainedProcessRunResult> RunContainedAsync(ProcessStartInfo start, TimeSpan timeout) =>
        ContainedProcessRunner.RunAsync(start, timeout, maxStdoutChars: 64 * 1024, maxStderrChars: 64 * 1024);

    public static async Task<RemoteUploadResult> InsertDownloadedPathAsync(
        string localPath,
        string filename,
        string? muxName,
        string? insert,
        string intentId,
        Func<object, Task<string>> muxRequest,
        string? sessionId = null,
        string? generationId = null)
    {
        var insertion = (insert ?? "").Trim().ToLowerInvariant();
        if (insertion.Length == 0)
            return new RemoteUploadResult(true, "downloaded to PC", true);
        if (insertion is not ("path" or "element"))
            return new RemoteUploadResult(false, "file downloaded but the requested insertion mode is invalid", true);
        if (string.IsNullOrWhiteSpace(muxName))
            return new RemoteUploadResult(false, "file downloaded but no mux tab was selected for insertion", true);

        // A teed local tab has no chat session id (empty by design); its epoch - the generation id - is the
        // whole identity it has, and muxd re-checks it against the live session before typing. A chat tab
        // still sends its own non-empty sessionId, which muxd requires to match.
        if (string.IsNullOrWhiteSpace(generationId))
            return new RemoteUploadResult(false, "file downloaded but the tab epoch is required for insertion", true);
        sessionId ??= "";

        var input = insertion == "element"
            ? BuildElement(filename, localPath)
            : localPath;
        var inputAttempted = false;
        try
        {
            using var info = JsonDocument.Parse(await muxRequest(new { t = "info" }));
            if (!info.RootElement.TryGetProperty("caps", out var caps) || caps.ValueKind != JsonValueKind.Array
                || !caps.EnumerateArray().Any(cap => cap.ValueKind == JsonValueKind.String && cap.GetString() == "inputFence")
                || !caps.EnumerateArray().Any(cap => cap.ValueKind == JsonValueKind.String && cap.GetString() == "inputDurable")
                || string.IsNullOrWhiteSpace(intentId))
                return new RemoteUploadResult(false, "file downloaded but mux daemon does not support identity-fenced insertion", true);
            inputAttempted = true;
            var response = await muxRequest(new
            {
                t = "input",
                s = muxName,
                sessionId,
                generationId,
                d = Convert.ToBase64String(Encoding.UTF8.GetBytes(input)),
                intentId
            });
            using var doc = JsonDocument.Parse(response);
            var root = doc.RootElement;
            if (root.TryGetProperty("t", out var type) && type.GetString() == "input-ok")
                return new RemoteUploadResult(true, "downloaded to PC and inserted into the mux prompt", true);
            if (!root.TryGetProperty("t", out var responseType) || responseType.GetString() != "err"
                || (root.TryGetProperty("m", out var message) && message.GetString()?.Contains("uncertain", StringComparison.OrdinalIgnoreCase) == true))
                return new RemoteUploadResult(false, "file downloaded; prompt insertion outcome is unconfirmed", true, true);
            return new RemoteUploadResult(false, "file downloaded but prompt insertion failed", true);
        }
        catch
        {
            return inputAttempted
                ? new RemoteUploadResult(false, "file downloaded; prompt insertion outcome is unconfirmed", true, true)
                : new RemoteUploadResult(false, "file downloaded but mux capability verification failed", true);
        }
    }

    private static string BuildElement(string filename, string path)
    {
        var label = Path.GetFileName(filename ?? "file")
            .Replace("[", "\\[", StringComparison.Ordinal)
            .Replace("]", "\\]", StringComparison.Ordinal);
        var prefix = IsImage(filename ?? "") ? "!" : "";
        return $"{prefix}[{label}]({path})";
    }

    private static bool IsImage(string filename)
    {
        var extension = Path.GetExtension(filename ?? "");
        return extension.Equals(".png", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".jpg", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".jpeg", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".gif", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".webp", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".bmp", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".svg", StringComparison.OrdinalIgnoreCase)
            || extension.Equals(".heic", StringComparison.OrdinalIgnoreCase);
    }

    private static string SanitizeFilename(string name)
    {
        name = Path.GetFileName(name ?? "file");
        var clean = new StringBuilder();
        foreach (var ch in name)
            clean.Append(char.IsLetterOrDigit(ch) || ch is '.' or '-' or '_' ? ch : '_');
        var value = clean.ToString();
        if (string.IsNullOrEmpty(value)) return "file";
        return value.Length > 120 ? value[..120] : value;
    }
}
