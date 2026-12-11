using System.Diagnostics;
using CodexLocalRetrieval.Core.Agents;
using CodexLocalRetrieval.Core.Remote;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace CodexLocalRetrieval.Native.Tests;

// HAR-47: a phone upload lives in the relay container's 0600 state dir, which the ssh account cannot
// read by path. The PC now asks the relay's command-bridge route for the bytes (curl into a private
// remote temp over ssh), scp's that temp, and removes it. These tests pin the route, the shell fragment,
// the process shape and the failure detail, without a network.
[TestClass]
public sealed class RemoteUploadFetchRouteTests
{
    private const string UploadId = "umxigh2b1-1";

    private static string NewRoot() => Path.Combine(Path.GetTempPath(), "har47-" + Guid.NewGuid().ToString("N"));

    private static Task<string> Mux(object frame)
    {
        var json = System.Text.Json.JsonSerializer.Serialize(frame);
        return Task.FromResult(json.Contains("\"info\"", StringComparison.Ordinal)
            ? """{"t":"info","caps":["inputFence","inputDurable"]}"""
            : """{"t":"input-ok"}""");
    }

    private static ContainedProcessRunResult Result(int exit, string stdout = "", bool timedOut = false) =>
        new(exit, stdout, "", false, false, timedOut);

    [TestMethod]
    public void TryBuildUploadRoute_BuildsTheLoopbackBridgeRoute()
    {
        Assert.IsTrue(RemoteUploadTransfer.TryBuildUploadRoute(7682, UploadId, "soak-upload.txt", out var url));
        Assert.AreEqual("http://127.0.0.1:7682/api/app-commands/uploads/umxigh2b1-1/soak-upload.txt", url);
        Assert.IsTrue(RemoteUploadTransfer.TryBuildUploadRoute(9000, UploadId, "a.b_c-d.PNG", out url));
        Assert.AreEqual("http://127.0.0.1:9000/api/app-commands/uploads/umxigh2b1-1/a.b_c-d.PNG", url);
    }

    [TestMethod]
    [DataRow("..")]
    [DataRow(".")]
    [DataRow("")]
    [DataRow("a/b")]
    [DataRow(@"a\b")]
    [DataRow("../etc/passwd")]
    [DataRow("a b")]
    [DataRow("a;rm -rf ~")]
    [DataRow("a$(id)")]
    [DataRow("a'b")]
    [DataRow("a\"b")]
    [DataRow("a\u00E9b")]
    [DataRow("a%2Fb")]
    [DataRow("a?x=1")]
    [DataRow("a#frag")]
    public void TryBuildUploadRoute_RejectsAName_ThatIsNotOneSafeSegment(string name)
    {
        Assert.IsFalse(RemoteUploadTransfer.TryBuildUploadRoute(7682, UploadId, name, out var url), name);
        Assert.AreEqual("", url);
    }

    [TestMethod]
    public void TryBuildUploadRoute_RejectsAnOverlongName()
    {
        Assert.IsTrue(RemoteUploadTransfer.TryBuildUploadRoute(7682, UploadId, new string('a', 120), out _));
        Assert.IsFalse(RemoteUploadTransfer.TryBuildUploadRoute(7682, UploadId, new string('a', 121), out _));
    }

    [TestMethod]
    [DataRow("..")]
    [DataRow("u1/../x")]
    [DataRow("u1-1/extra")]
    [DataRow("not-an-id")]
    [DataRow("")]
    [DataRow("u1-1;id")]
    public void TryBuildUploadRoute_RejectsAnIdTheRelayCouldNotHaveMinted(string id)
    {
        Assert.IsFalse(RemoteUploadTransfer.TryBuildUploadRoute(7682, id, "a.txt", out _), id);
    }

    [TestMethod]
    [DataRow(0)]
    [DataRow(-1)]
    [DataRow(65536)]
    public void TryBuildUploadRoute_RejectsAnImpossiblePort(int port)
    {
        Assert.IsFalse(RemoteUploadTransfer.TryBuildUploadRoute(port, UploadId, "a.txt", out _));
    }

    [TestMethod]
    public void RelayUploadName_MatchesTheRelaysOwnStoredName()
    {
        // relay/server.js: name.replace(/[^A-Za-z0-9._-]/g,'_').slice(0,120), falling back to 'file'.
        Assert.AreEqual("my_photo.png", RemoteUploadTransfer.RelayUploadName("my photo.png"));
        Assert.AreEqual("caf_.txt", RemoteUploadTransfer.RelayUploadName("caf\u00E9.txt"));
        Assert.AreEqual("input.png", RemoteUploadTransfer.RelayUploadName(@"C:\x\y\input.png"));
        Assert.AreEqual("file", RemoteUploadTransfer.RelayUploadName(""));
        Assert.AreEqual("file", RemoteUploadTransfer.RelayUploadName(".."));
        Assert.AreEqual(120, RemoteUploadTransfer.RelayUploadName(new string('x', 300)).Length);
    }

    [TestMethod]
    public void BuildRemoteFetchCommand_KeepsTheHeaderGuardAndUsesAPrivateTempAndFailingCurl()
    {
        const string route = "http://127.0.0.1:7682/api/app-commands/uploads/umxigh2b1-1/a.txt";
        var command = RemoteUploadTransfer.BuildRemoteFetchCommand(route);

        StringAssert.StartsWith(command, RemoteBridge.CommandBridgeHeaderGuard);
        StringAssert.Contains(command, "|| exit 77");
        StringAssert.Contains(command, "mktemp");
        StringAssert.Contains(command, "chmod 600");
        StringAssert.Contains(command, "curl --fail --silent --show-error");
        StringAssert.Contains(command, "--header \"@$h\"");
        StringAssert.Contains(command, "'" + route + "'");
        StringAssert.Contains(command, "exit $c");
        StringAssert.Contains(command, "rm -f \"$t\"");
        Assert.DoesNotContain("MUX_COMMAND_BRIDGE_TOKEN", command);
        Assert.DoesNotContain("X-Mux-Command-Bridge", command);
    }

    [TestMethod]
    public void TheSshAndScpProcessesAreHiddenAndNotShellExecuted()
    {
        var ssh = RemoteUploadTransfer.BuildSshStartInfo("neonizer", "echo hi", null);
        var scp = RemoteUploadTransfer.BuildScpStartInfo("neonizer", "/tmp/tmp.abc", @"C:\x\a.txt", null);

        foreach (var info in new[] { ssh, scp })
        {
            Assert.IsTrue(info.CreateNoWindow, info.FileName);
            Assert.IsFalse(info.UseShellExecute, info.FileName);
            Assert.IsTrue(info.RedirectStandardOutput && info.RedirectStandardError, info.FileName);
            StringAssert.Contains(info.FileName, "OpenSSH", "must name the system OpenSSH, not a PATH hit");
        }

        CollectionAssert.Contains(ssh.ArgumentList.ToList(), "BatchMode=yes");
        Assert.AreEqual("echo hi", ssh.ArgumentList[^1], "the remote command is exactly one argv element");
        Assert.AreEqual("neonizer", ssh.ArgumentList[^2]);
        Assert.AreEqual("neonizer:/tmp/tmp.abc", scp.ArgumentList[^2]);
        Assert.AreEqual(@"C:\x\a.txt", scp.ArgumentList[^1]);
    }

    [TestMethod]
    public async Task Fetch_RunsSshThenScpThenRemovesTheTemp_AndInsertsTheLocalPath()
    {
        var root = NewRoot();
        var calls = new List<ProcessStartInfo>();
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "soak upload.txt", false, "tab", "path", "intent-1", Mux, "chat", "gen",
                destinationRoot: root, relayPort: 7682,
                runProcess: (info, _) =>
                {
                    calls.Add(info);
                    if (calls.Count == 1) return Task.FromResult(Result(0, "/tmp/tmp.Ab12\n"));
                    if (calls.Count == 2)
                    {
                        File.WriteAllText(info.ArgumentList[^1], "x");
                        return Task.FromResult(Result(0));
                    }
                    return Task.FromResult(Result(0));
                });

            Assert.IsTrue(result.Ok, result.Detail);
            Assert.HasCount(3, calls);
            StringAssert.EndsWith(calls[0].FileName, "ssh.exe");
            StringAssert.Contains(calls[0].ArgumentList[^1], "/api/app-commands/uploads/umxigh2b1-1/soak_upload.txt");
            StringAssert.EndsWith(calls[1].FileName, "scp.exe");
            Assert.AreEqual("neonizer:/tmp/tmp.Ab12", calls[1].ArgumentList[^2]);
            StringAssert.EndsWith(calls[2].FileName, "ssh.exe");
            StringAssert.Contains(calls[2].ArgumentList[^1], "rm -f -- '/tmp/tmp.Ab12'");
            Assert.IsTrue(File.Exists(Path.Combine(root, UploadId, "soak_upload.txt")));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    [DataRow(22, "curl exit 22")]
    [DataRow(28, "curl exit 28")]
    [DataRow(7, "curl exit 7")]
    public async Task Fetch_CurlFailureCarriesTheCurlExitCode_NotTheFixedString(int code, string expected)
    {
        var root = NewRoot();
        var calls = 0;
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root,
                runProcess: (_, _) => { calls++; return Task.FromResult(Result(code)); });

            Assert.IsFalse(result.Ok);
            Assert.IsFalse(result.OnPc);
            StringAssert.Contains(result.Detail, expected);
            Assert.AreNotEqual("file download failed", result.Detail);
            Assert.AreEqual(1, calls, "no scp and no cleanup ssh when the remote script already removed its temp");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    [DataRow(77, "exit 77")]
    [DataRow(78, "exit 78")]
    [DataRow(255, "exit 255")]
    public async Task Fetch_GuardAndSshFailuresNameTheirExitCode(int code, string expected)
    {
        var root = NewRoot();
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root, runProcess: (_, _) => Task.FromResult(Result(code)));
            Assert.IsFalse(result.Ok);
            StringAssert.Contains(result.Detail, expected);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task Fetch_ScpFailureStillRemovesTheRemoteTemp_AndNamesTheScpExit()
    {
        var root = NewRoot();
        var calls = new List<ProcessStartInfo>();
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root,
                runProcess: (info, _) =>
                {
                    calls.Add(info);
                    return Task.FromResult(calls.Count == 1 ? Result(0, "/tmp/tmp.zz\n") : calls.Count == 2 ? Result(1) : Result(0));
                });

            Assert.IsFalse(result.Ok);
            StringAssert.Contains(result.Detail, "scp exit 1");
            Assert.HasCount(3, calls);
            StringAssert.Contains(calls[2].ArgumentList[^1], "rm -f -- '/tmp/tmp.zz'");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task Fetch_RefusesAnUnexpectedTempPathWithoutRunningScp()
    {
        var root = NewRoot();
        var calls = 0;
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root,
                runProcess: (_, _) => { calls++; return Task.FromResult(Result(0, "/tmp/x; rm -rf ~\n")); });
            Assert.IsFalse(result.Ok);
            StringAssert.Contains(result.Detail, "temp file");
            Assert.AreEqual(1, calls);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task Fetch_NamesTheExceptionTypeWhenAProcessCannotStart()
    {
        var root = NewRoot();
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", UploadId, "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root,
                runProcess: (_, _) => throw new System.ComponentModel.Win32Exception(2, "not found"));
            Assert.IsFalse(result.Ok);
            StringAssert.Contains(result.Detail, "Win32Exception");
            Assert.AreNotEqual("file download failed", result.Detail);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task Fetch_RefusesAHostileUploadIdBeforeAnyProcessRuns()
    {
        var root = NewRoot();
        var calls = 0;
        try
        {
            var result = await RemoteUploadTransfer.FetchAndInsertAsync(
                "neonizer", "../outside", "a.txt", false, "tab", "path", "i", Mux, "chat", "gen",
                destinationRoot: root, runProcess: (_, _) => { calls++; return Task.FromResult(Result(0)); });
            Assert.IsFalse(result.Ok);
            Assert.AreEqual(0, calls);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
