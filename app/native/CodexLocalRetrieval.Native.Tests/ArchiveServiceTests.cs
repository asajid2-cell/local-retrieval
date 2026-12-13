using System.Collections.ObjectModel;
using System.Globalization;
using System.Text;
using System.Text.Json;
using CodexLocalRetrieval.Core.Models;
using CodexLocalRetrieval.Core.Remote;
using CodexLocalRetrieval.Core.Services;
using Microsoft.Data.Sqlite;

namespace CodexLocalRetrieval.Native.Tests;

[TestClass]
public sealed class ArchiveServiceTests
{

    private static string WriteRollout(string dir, string fileName, string id, string isoTimestamp, string userText)
    {
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, fileName);
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"" + isoTimestamp + "\",\"type\":\"session_meta\",\"payload\":{\"id\":\"" + id + "\",\"type\":\"session_meta\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"" + isoTimestamp + "\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"" + userText + "\"}}",
            "{\"timestamp\":\"" + isoTimestamp + "\",\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"on it\"}}",
        });
        return path;
    }

    // Mirrors the live failure exactly: another process holds the store open but grants only read, so the
    // atomic replace's DELETE access is refused while our own read of the previous bytes still succeeds.
    private static FileStream HoldWithoutSharingDelete(string path) =>
        new(path, FileMode.Open, FileAccess.Read, FileShare.Read);

    [TestMethod]
    public async Task SaveAsync_RefusedStoreReplacementSkipsTheDoomedRollbackAndPrunesSnapshots()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-store-refused-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "app-store.json");
            var service = new ArchiveService(storePath: store);
            service.Store.Sessions["s1"] = new ArchiveSession { Id = "s1", Tool = "codex", Title = "first" };
            await service.SaveAsync();
            var bytesBefore = await File.ReadAllBytesAsync(store);

            var replaceAttempts = 0;
            var verificationReads = 0;
            service.StoreWriteFault = stage =>
            {
                if (stage == DurableWriteStage.BeforeReplace) replaceAttempts++;
                if (stage == DurableWriteStage.BeforeVerificationRead) verificationReads++;
            };

            using var holder = HoldWithoutSharingDelete(store);
            for (var attempt = 0; attempt < 12; attempt++)
            {
                service.Store.Sessions["s2"] = new ArchiveSession { Id = "s2", Tool = "claude", Title = "n" + attempt };
                var error = await Assert.ThrowsExactlyAsync<DurableWriteException>(() => service.SaveAsync());
                Assert.IsFalse(error.Committed, "a refused replacement never committed");
                Assert.IsTrue(error.Recovered, "the previous generation was never touched");
            }

            // One replace attempt per failed save, not two: a refused replace can only have happened before
            // the swap, so the previous generation is already in place and re-writing it over itself would
            // be a second whole-store rewrite inside a second retry budget. The verification read belongs to
            // that skipped rollback path.
            Assert.AreEqual(12, replaceAttempts, "each failed save attempted exactly one replacement");
            Assert.AreEqual(0, verificationReads, "no rollback verification read on a refused replacement");
            CollectionAssert.AreEqual(bytesBefore, await File.ReadAllBytesAsync(store), "the store is untouched");

            // Retention has nothing left to bound here: the previous generation is preserved by the rename
            // the swap itself would have performed, so a refused swap writes no snapshot at all. Repeated
            // failures leave the directory exactly as the last success left it - which is a stronger
            // guarantee than the bounded growth this used to assert (5.8 GB in under an hour live).
            Assert.AreEqual(0, Directory.GetFiles(service.StoreBackupsDir, "*.json").Length,
                "a refused swap writes no snapshot; nothing accumulates while the store cannot be committed");
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }

    [TestMethod]
    public async Task SaveAsync_SweepsAbandonedCommitTempsButNotALiveOne()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-store-temps-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(dir, "app-store.json"));
            service.Store.Sessions["s1"] = new ArchiveSession { Id = "s1", Tool = "codex", Title = "first" };
            await service.SaveAsync();
            Directory.CreateDirectory(service.StoreBackupsDir);

            var storeDir = Path.GetDirectoryName(Path.Combine(dir, "app-store.json"))!;
            var abandonedStore = Path.Combine(storeDir, "app-store.json.0000000000000000000000000000000.tmp");
            var abandonedSnapshot = Path.Combine(service.StoreBackupsDir, "app-store-x-previous.json.0000000000000000000000000000000.tmp");
            var inFlight = Path.Combine(service.StoreBackupsDir, "app-store-y-previous.json.1111111111111111111111111111111.tmp");
            foreach (var path in new[] { abandonedStore, abandonedSnapshot, inFlight })
                await File.WriteAllTextAsync(path, "candidate");
            var old = DateTime.UtcNow - TimeSpan.FromHours(3);
            File.SetLastWriteTimeUtc(abandonedStore, old);
            File.SetLastWriteTimeUtc(abandonedSnapshot, old);

            service.Store.Sessions["s2"] = new ArchiveSession { Id = "s2", Tool = "codex", Title = "second" };
            await service.SaveAsync();

            // A temp file is deleted in a `finally`, so anything this old is a process that died mid-write:
            // 162 MB of them were sitting in the live data directory and the snapshot directory.
            Assert.IsFalse(File.Exists(abandonedStore), "an abandoned primary temp is swept");
            Assert.IsFalse(File.Exists(abandonedSnapshot), "an abandoned snapshot temp is swept");
            Assert.IsTrue(File.Exists(inFlight), "a temp file young enough to be a write in flight is left alone");
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }

    [TestMethod]
    public async Task SaveAsync_RetainsOnlyTheNewestSnapshots()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-store-retention-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(dir, "app-store.json"));
            for (var save = 0; save < 12; save++)
            {
                service.Store.Sessions["s" + save] = new ArchiveSession { Id = "s" + save, Tool = "codex", Title = "t" };
                await service.SaveAsync();
            }

            // One snapshot per accepted save (the previous generation the swap displaced), so twelve saves
            // leave eleven files for an unbounded pruner; the count cap keeps the newest eight.
            Assert.AreEqual(8, Directory.GetFiles(service.StoreBackupsDir, "*.json").Length);
            var newest = Directory.GetFiles(service.StoreBackupsDir, "*.json").OrderByDescending(File.GetLastWriteTimeUtc).First();
            Assert.IsTrue(File.Exists(newest), "the newest snapshot - the recovery candidate - is always kept");
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }

    [TestMethod]
    public async Task SaveAsync_SupersededSnapshotsAreSweptNotAccumulated()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-store-superseded-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(dir, "app-store.json"));
            service.Store.Sessions["s1"] = new ArchiveSession { Id = "s1", Tool = "codex", Title = "first" };
            await service.SaveAsync();
            Directory.CreateDirectory(service.StoreBackupsDir);
            for (var index = 0; index < 12; index++)
                await File.WriteAllTextAsync(
                    Path.Combine(service.StoreBackupsDir, $"superseded-app-store-20260101-0000{index:00}-x.json"),
                    "{}");
            service.Store.Sessions["s2"] = new ArchiveSession { Id = "s2", Tool = "codex", Title = "second" };
            await service.SaveAsync();

            // Nothing enumerates these for recovery, so without an explicit sweep they live forever. They
            // also carry their own budget rather than competing with the recoverable generations.
            Assert.AreEqual(2, Directory.GetFiles(service.StoreBackupsDir, "superseded-*.json").Length);
            Assert.AreEqual(1, Directory.GetFiles(service.StoreBackupsDir, "app-store-*.json").Length,
                "the recoverable previous generation is untouched by the superseded sweep");
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }

    // A Codex session must be keyed by its THREAD id (session_meta), not a later rs_... response id.
    // This mis-keying is why CODEX_THREAD_ID self-add never matched the indexed chat.
    [TestMethod]
    public async Task Codex_SessionKeyedByThreadId_NotLaterResponseId()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-codexid-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        const string threadId = "019f0d3e-aaaa-bbbb-cccc-deadbeef0001";
        File.WriteAllLines(Path.Combine(dir, "rollout-2026-06-28T02-00-00-" + threadId + ".jsonl"), new[]
        {
            "{\"timestamp\":\"2026-06-28T02:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + threadId + "\",\"id\":\"" + threadId + "\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-06-28T02:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"hi\"}}",
            "{\"timestamp\":\"2026-06-28T02:00:02Z\",\"type\":\"response_item\",\"payload\":{\"id\":\"rs_deadbeefdeadbeef\",\"type\":\"message\",\"role\":\"assistant\",\"content\":\"done\"}}",
        });
        var svc = TempService(out var store);
        try
        {
            await svc.IndexRootAsync(dir);
            Assert.IsTrue(svc.Store.Sessions.ContainsKey(threadId), "keyed by the session_meta thread id");
            Assert.IsFalse(svc.Store.Sessions.ContainsKey("rs_deadbeefdeadbeef"), "NOT keyed by a later response id");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public async Task Codex_SessionMetaForkedFromId_IsStoredAsAlias()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-codexalias-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        const string runtimeId = "019f0d62-b2e5-70a1-8e81-4ff2722ca865";
        const string forkedFrom = "019f0d3e-1d12-7cc3-b892-94652a2f95ee";
        File.WriteAllLines(Path.Combine(dir, "rollout-2026-06-28T02-00-00-" + runtimeId + ".jsonl"), new[]
        {
            "{\"timestamp\":\"2026-06-28T02:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + runtimeId + "\",\"id\":\"" + runtimeId + "\",\"forked_from_id\":\"" + forkedFrom + "\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-06-28T02:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"hi\"}}"
        });
        var svc = TempService(out var store);
        try
        {
            await svc.IndexRootAsync(dir);

            Assert.IsTrue(svc.Store.Sessions.ContainsKey(runtimeId));
            Assert.IsTrue(svc.Store.Sessions[runtimeId].Aliases.Contains(forkedFrom), "forked_from_id should resolve as a strong alias");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public async Task Codex_ForkedRolloutKeepsFirstSessionMetaAsCanonicalResumeId()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-codexfork-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        const string childId = "019f340d-2e44-7cc0-9302-f18d331da72c";
        const string parentId = "019f26b2-f740-7aa2-b38f-2a15a659607f";
        var path = Path.Combine(dir, "rollout-2026-07-05T14-51-46-" + childId + ".jsonl");
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"2026-07-05T20:51:48Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + childId + "\",\"id\":\"" + childId + "\",\"forked_from_id\":\"" + parentId + "\",\"cwd\":\"z:/child\"}}",
            "{\"timestamp\":\"2026-07-05T20:51:48Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + parentId + "\",\"id\":\"" + parentId + "\",\"cwd\":\"z:/parent\"}}",
            "{\"timestamp\":\"2026-07-05T20:51:49Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"improving codesniff archive reader\"}}"
        });
        var svc = TempService(out var store);
        try
        {
            await svc.IndexRootAsync(dir);

            Assert.IsTrue(svc.Store.Sessions.ContainsKey(childId), "the fork/current id is the store key");
            Assert.IsFalse(svc.Store.Sessions.ContainsKey(parentId), "a later parent session_meta must not overwrite the fork id");
            var session = svc.Store.Sessions[childId];
            Assert.AreEqual("z:/child", session.Workspace, "workspace also comes from the current fork header");
            Assert.IsTrue(session.Aliases.Contains(parentId), "parent id remains a lookup alias");

            var launch = svc.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");
            StringAssert.Contains(launch.Arguments, childId);
            Assert.IsFalse(launch.Arguments.Contains(parentId), "resume must target the child/fork id, not the parent");
            var mux = svc.BuildMultiplexCommand(session);
            StringAssert.Contains(mux, childId);
            Assert.IsFalse(mux.Contains(parentId), "multiplex resume must target the child/fork id, not the parent");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public async Task Codex_SubagentRolloutUsesPayloadIdInsteadOfParentSessionId()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-codexsubagent-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        const string parentId = "019f26c0-f85d-78d2-a5e4-152073b9fbb3";
        const string childId = "019f26d4-0ecd-7e22-872b-050b89cc1f95";
        var path = Path.Combine(dir, "rollout-2026-07-03T01-14-19-" + childId + ".jsonl");
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"2026-07-03T07:14:20Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + parentId + "\",\"id\":\"" + childId + "\",\"parent_thread_id\":\"" + parentId + "\",\"cwd\":\"z:/child\"}}",
            "{\"timestamp\":\"2026-07-03T07:14:21Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"subagent task\"}}"
        });
        var svc = TempService(out var store);
        try
        {
            await svc.IndexRootAsync(dir);

            Assert.IsTrue(svc.Store.Sessions.ContainsKey(childId), "payload id / filename is the resumable child id");
            Assert.IsFalse(svc.Store.Sessions.ContainsKey(parentId), "parent session_id must not become the store key");
            var session = svc.Store.Sessions[childId];
            Assert.IsTrue(session.Aliases.Contains(parentId), "parent session_id remains a lookup alias");
            var launch = svc.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");
            StringAssert.Contains(launch.Arguments, childId);
            Assert.IsFalse(launch.Arguments.Contains(parentId), "resume must target the child id, not the parent");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public async Task Codex_EventMessageArray_DoesNotAbortContentLoad()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-codexarray-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        const string threadId = "019f0d62-array-message-test";
        var path = Path.Combine(dir, "rollout-2026-06-28T02-00-00-" + threadId + ".jsonl");
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"2026-06-28T02:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"session_id\":\"" + threadId + "\",\"id\":\"" + threadId + "\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-06-28T02:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":[{\"type\":\"text\",\"text\":\"array-backed user message\"}]}}",
            "{\"timestamp\":\"2026-06-28T02:00:02Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"array handled\"}}",
        });
        var svc = TempService(out var store);
        try
        {
            await svc.IndexRootAsync(dir);

            var session = svc.Store.Sessions[threadId];
            session.ContentLoaded = false;
            session.Messages.Clear();
            await svc.EnsureContentAsync(session);

            Assert.IsTrue(session.ContentLoaded);
            Assert.IsTrue(session.Messages.Any(m => m.Text.Contains("array-backed user message")));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public async Task LoadCachedAsync_ReadsDurableSnapshotWhileWriterLockIsHeld()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-cache-lock-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var storePath = Path.Combine(root, "store.json");
        var seed = new ArchiveService(storePath: storePath);
        seed.Store.Sessions["cached-1"] = new ArchiveSession
        {
            Id = "cached-1",
            Tool = "codex",
            CustomTitle = "Cached chat",
            UpdatedAt = DateTime.UtcNow.ToString("O"),
        };
        await seed.SaveAsync();
        var before = File.ReadAllBytes(storePath);
        var lockPath = storePath + ".lock";
        try
        {
            using var heldLock = new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            var service = new ArchiveService(storePath: storePath);
            var load = service.LoadCachedAsync();
            var completed = await Task.WhenAny(load, Task.Delay(TimeSpan.FromSeconds(2)));

            Assert.AreSame(load, completed, "cache load must not wait for the writer lock");
            await load;
            Assert.IsTrue(service.Store.Sessions.ContainsKey("cached-1"));
            CollectionAssert.AreEqual(before, File.ReadAllBytes(storePath), "cache load must not rewrite the primary snapshot");
        }
        finally
        {
            try { File.Delete(lockPath); } catch { }
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // L1: indexing the rollout store resurfaces every session on disk, old and new alike.
    [TestMethod]
    public async Task IndexRoot_ResurfacesOldAndNewRollouts()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-idx-" + Guid.NewGuid().ToString("N"));
        WriteRollout(root, "rollout-old.jsonl", "old-1", "2026-01-02T00:00:00Z", "old work from january");
        WriteRollout(root, "rollout-new.jsonl", "new-1", "2026-06-14T00:00:00Z", "recent work");
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(root, "store.json"));
            var indexed = await service.IndexRootAsync(root);

            Assert.AreEqual(2, indexed);
            Assert.IsTrue(service.Store.Sessions.ContainsKey("old-1"), "the months-old january session must resurface");
            Assert.IsTrue(service.Store.Sessions.ContainsKey("new-1"));
        }
        finally { Directory.Delete(root, true); }
    }

    // L1 opt-in machine proof: dotnet test --filter "TestCategory=RealStore"
    // The real ~/.codex store resurfaces, including chats older than 30 days.
    [TestMethod]
    [TestCategory("RealStore")]
    public async Task SyncFromDisk_ResurfacesRealStoreIncludingMonthsOld()
    {
        if (!Directory.Exists(ArchiveService.DefaultCodexSessionsRoot))
        {
            Assert.Inconclusive("No ~/.codex/sessions on this machine.");
            return;
        }
        var store = Path.Combine(Path.GetTempPath(), "clr-sync-" + Guid.NewGuid().ToString("N") + ".json");
        try
        {
            var service = new ArchiveService(storePath: store);
            var indexed = await service.SyncFromDiskAsync();

            Assert.IsTrue(indexed >= 400, $"expected >=400 on-disk sessions resurfaced, got {indexed}");

            // "Months ago" proof, robust to date drift: the OLDEST codex rollout file on disk must
            // resurface as a session. (We assert on the file, not UpdatedAt, because
            // EnrichTitlesFromLocalState legitimately overrides UpdatedAt with Codex's own index dates.)
            var oldestFile = Directory.EnumerateFiles(ArchiveService.DefaultCodexSessionsRoot, "*.jsonl", SearchOption.AllDirectories)
                .Select(f => new FileInfo(f))
                .OrderBy(f => f.LastWriteTimeUtc)
                .First();
            var oldestAgeDays = (DateTime.UtcNow - oldestFile.LastWriteTimeUtc).TotalDays;
            Assert.IsTrue(oldestAgeDays >= 30, $"sanity: oldest on-disk chat should be months old (got {oldestAgeDays:F0}d)");
            Assert.IsTrue(
                service.Store.Sessions.Values.Any(s => string.Equals(s.SourcePath, oldestFile.FullName, StringComparison.OrdinalIgnoreCase)),
                $"the oldest on-disk chat ({oldestAgeDays:F0} days old) should resurface");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // L2: a chat resumes via `codex resume <id> --include-non-interactive` at its workspace cwd.
    [TestMethod]
    public void BuildResumeLaunch_TargetsCodexResumeAtWorkspace()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "abc-123", Workspace = cwd, SourcePath = Path.Combine(cwd, "x.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");

        Assert.AreEqual("C:\\codex.exe", launch.Exe);
        // Options before the positional session id so codex's [SESSION_ID] [PROMPT] never mis-parses.
        Assert.AreEqual("resume --include-non-interactive abc-123", launch.Arguments);
        Assert.AreEqual(cwd, launch.WorkingDirectory);
        Assert.AreEqual("\"C:\\codex.exe\" resume --include-non-interactive abc-123", launch.DisplayCommand);
    }

    // Review #4: a crafted/unsafe session id (e.g. a malicious filename) is refused, never injected.
    [TestMethod]
    public void BuildResumeLaunch_RefusesUnsafeSessionId()
    {
        var service = new ArchiveService(useBundledStore: true);
        var bad = service.BuildResumeLaunch(new ArchiveSession { Id = "x & calc", Tool = "codex", Workspace = Path.GetTempPath() });

        Assert.AreEqual("", bad.Exe, "unsafe id must be refused (empty Exe)");
        Assert.IsFalse(ArchiveService.IsResumableId("x & calc.jsonl"));
        Assert.IsFalse(ArchiveService.IsResumableId("a\" & start calc \""));
        Assert.IsFalse(ArchiveService.IsResumableId("--dangerously-skip-permissions"));
        Assert.IsTrue(ArchiveService.IsResumableId("019eb8f6-0f43-7f31-a284-f9da9cd5b3fa"));
        Assert.IsTrue(ArchiveService.IsResumableId("rollout-2026-06-15T22-39-19-019eceba"));
    }

    // Editing a chat's phrases: the cleaner trims, drops blanks, and case-insensitively dedups while
    // keeping the first spelling and original order.
    [TestMethod]
    public void CleanSpecialPhrases_TrimsDropsBlanksAndDedupsCaseInsensitive()
    {
        var cleaned = ArchiveService.CleanSpecialPhrases(new[] { " mux ", "MUX", "", "  ", "brain", "Brain", "sol" });
        CollectionAssert.AreEqual(new[] { "mux", "brain", "sol" }, cleaned);
        CollectionAssert.AreEqual(new string[0], ArchiveService.CleanSpecialPhrases(null));
    }

    // The edit dialog's save path replaces the whole set, persists it, and reports whether it changed
    // (so a no-op edit doesn't churn the store).
    [TestMethod]
    public async Task SetSpecialPhrasesAsync_ReplacesPersistsAndDetectsNoOp()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-phrase-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var storePath = Path.Combine(root, "store.json");
            var svc = new ArchiveService(storePath: storePath);
            var s = new ArchiveSession { Id = "sess-1" };
            s.SpecialPhrases.Add("old");
            svc.Store.Sessions["sess-1"] = s;

            var changed = await svc.SetSpecialPhrasesAsync(s, new[] { "mux", " mux ", "Brain", "" });
            Assert.IsTrue(changed, "replacing the set must report a change");
            CollectionAssert.AreEqual(new[] { "mux", "Brain" }, s.SpecialPhrases.ToList());

            var again = await svc.SetSpecialPhrasesAsync(s, new[] { "mux", "Brain" });
            Assert.IsFalse(again, "re-applying the same cleaned set must be a no-op");

            var onDisk = await File.ReadAllTextAsync(storePath);
            StringAssert.Contains(onDisk, "mux", "phrase must be persisted to the store");
            StringAssert.Contains(onDisk, "Brain");
            Assert.IsFalse(onDisk.Contains("\"old\""), "the replaced phrase must be gone from the store");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    [TestMethod]
    public void TranscriptEnumeration_SkipsInaccessibleAndReparseBranches()
    {
        var options = ArchiveService.TranscriptEnumerationOptions();

        Assert.IsTrue(options.RecurseSubdirectories);
        Assert.IsTrue(options.IgnoreInaccessible);
        Assert.IsFalse(options.ReturnSpecialDirectories);
        Assert.AreNotEqual(
            FileAttributes.None,
            options.AttributesToSkip & FileAttributes.ReparsePoint);
    }

    // Review #2: a parser-version migration prunes an orphan whose file now parses to a new id.
    // ---- Per-account Codex homes (<accountsRoot>/<account>/sessions) ----
    // Account homes are discovered independently of the persisted source list, while explicit source
    // overrides remain an isolation boundary for fixture and test profiles.
    private static string MakeAccountsRoot(out string accountsRoot)
    {
        accountsRoot = Path.Combine(Path.GetTempPath(), "clr-accts-" + Guid.NewGuid().ToString("N"));
        var account = Path.Combine(accountsRoot, "acct-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(account, "sessions"));
        return account;
    }

    [TestMethod]
    public async Task SyncFromDisk_IndexesRolloutsInPerAccountHomes()
    {
        var account = MakeAccountsRoot(out var accountsRoot);
        try
        {
            WriteRollout(Path.Combine(account, "sessions"), "rollout-acct.jsonl", "acctsession1", "2026-08-20T00:00:00Z", "from an account home");
            var service = new ArchiveService(
                storePath: Path.Combine(accountsRoot, "store.json"),
                codexAccountsRoot: accountsRoot);
            service.Store.Settings.BundledHistoryAbsorbed = true;
            // A non-empty configured list suppresses the machine defaults, while account roots are still
            // appended dynamically by EffectiveSources().
            service.Store.Settings.Sources.Add(new SessionSource
            {
                Tool = "codex",
                Root = Path.Combine(accountsRoot, "configured-but-empty"),
            });

            var scan = await service.ScanDiskAsync();
            Assert.IsTrue(scan.Disk.Any(s => s.Id == "acctsession1"),
                "the dynamically discovered account source must be scanned");
            await service.MergeScanAsync(scan, refreshList: false);

            Assert.IsTrue(service.Store.Sessions.ContainsKey("acctsession1"));
            Assert.IsTrue(service.EffectiveSources().Any(s =>
                string.Equals(s.Root, Path.Combine(account, "sessions"), StringComparison.OrdinalIgnoreCase)));
        }
        finally { try { Directory.Delete(accountsRoot, true); } catch { } }
    }

    [TestMethod]
    public void EffectiveSources_AlwaysIncludesAccountHomes_EvenWithPersistedSettings()
    {
        var account = MakeAccountsRoot(out var accountsRoot);
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(accountsRoot, "store.json"),
                codexAccountsRoot: accountsRoot);
            service.Store.Settings.Sources.AddRange(ArchiveService.DefaultSources());
            service.Store.Settings.Sources.Add(new SessionSource { Tool = "claude", Root = "d:\\custom\\claude" });

            var sources = service.EffectiveSources();

            Assert.IsTrue(sources.Any(s => s.Tool == "codex"
                && string.Equals(s.Root, Path.Combine(account, "sessions"), StringComparison.OrdinalIgnoreCase)));
            Assert.AreEqual(1, sources.Count(s => string.Equals(
                s.Root, ArchiveService.DefaultCodexSessionsRoot, StringComparison.OrdinalIgnoreCase)));
        }
        finally { try { Directory.Delete(accountsRoot, true); } catch { } }
    }

    [TestMethod]
    public void EffectiveSources_SkipsAccountDirsWithoutSessionsSubdir()
    {
        var account = MakeAccountsRoot(out var accountsRoot);
        var bare = Path.Combine(accountsRoot, "bare-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(bare);
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(accountsRoot, "store.json"),
                codexAccountsRoot: accountsRoot);

            Assert.IsFalse(service.EffectiveSources().Any(s =>
                s.Root.StartsWith(bare, StringComparison.OrdinalIgnoreCase)));
        }
        finally { try { Directory.Delete(accountsRoot, true); } catch { } }
    }

    [TestMethod]
    public void BuildResumeLaunch_AccountHomeTranscript_SetsCodexHomeEnvironment()
    {
        var account = MakeAccountsRoot(out var accountsRoot);
        try
        {
            var transcript = WriteRollout(Path.Combine(account, "sessions"), "rollout-env.jsonl", "envsession1", "2026-08-20T00:00:00Z", "hi");
            var service = new ArchiveService(
                storePath: Path.Combine(accountsRoot, "store.json"),
                codexAccountsRoot: accountsRoot);
            var session = new ArchiveSession { Id = "envsession1", SourcePath = transcript, Tool = "codex" };

            var launch = service.BuildResumeLaunch(session, exeOverride: @"C:\\codex.exe");

            Assert.IsNotNull(launch.Environment);
            Assert.AreEqual(account, launch.Environment!["CODEX_HOME"]);
        }
        finally { try { Directory.Delete(accountsRoot, true); } catch { } }
    }

    [TestMethod]
    public void BuildResumeLaunch_DefaultHomeTranscript_InheritsAmbientEnv()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-envnone-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var transcript = WriteRollout(root, "rollout-none.jsonl", "defaultsession1", "2026-08-20T00:00:00Z", "hi");
            var service = new ArchiveService(
                storePath: Path.Combine(root, "store.json"),
                codexAccountsRoot: Path.Combine(root, "no-accounts"));
            var session = new ArchiveSession { Id = "defaultsession1", SourcePath = transcript, Tool = "codex" };

            var launch = service.BuildResumeLaunch(session, exeOverride: @"C:\\codex.exe");

            Assert.IsNull(launch.Environment);
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    [TestMethod]
    public async Task FullRescan_PrunesOrphanFromOldIdScheme()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-prune-" + Guid.NewGuid().ToString("N"));
        var path = WriteRollout(dir, "rollout-x.jsonl", "newid", "2026-06-14T00:00:00Z", "a chat");
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(dir, "store.json"));
            service.Store.Settings.BundledHistoryAbsorbed = true;
            service.Store.Settings.Sources.Add(new SessionSource { Tool = "codex", Root = dir });
            // seed an orphan: same file, but an old-scheme id that the new parse no longer produces
            service.Store.Sessions["oldid"] = new ArchiveSession { Id = "oldid", SourcePath = path, Tool = "codex" };
            service.Store.Settings.IndexVersion = 0; // force a full rescan

            await service.SyncFromDiskAsync(refreshList: false);

            Assert.IsTrue(service.Store.Sessions.ContainsKey("newid"), "the file's current id is present");
            Assert.IsFalse(service.Store.Sessions.ContainsKey("oldid"), "the old-scheme orphan is pruned");
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task MergeScan_RekeysSameSourcePathAndRewritesCollections()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-rekey-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "rollout-child.jsonl");
        File.WriteAllText(path, "{}\n");
        var service = new ArchiveService(storePath: Path.Combine(dir, "store.json"));
        service.Store.Settings.BundledHistoryAbsorbed = true;
        const string oldId = "019f26b2-f740-7aa2-b38f-2a15a659607f";
        const string newId = "019f340d-2e44-7cc0-9302-f18d331da72c";
        var existing = new ArchiveSession
        {
            Id = oldId,
            SourcePath = path,
            Tool = "codex",
            CustomTitle = "Codesniff work",
            Pinned = true,
            Archived = true,
            Reviewed = true,
            Starred = true
        };
        existing.Tags.Add("active");
        existing.SpecialPhrases.Add("petunia");
        service.Store.Sessions[oldId] = existing;
        service.Store.Collections["work"] = new ArchiveCollection { Id = "work", Name = "Work", SessionIds = new() { oldId } };
        service.Store.DeletedCollections.Add(new DeletedCollection
        {
            DeletedAt = "2026-07-05T00:00:00Z",
            Collection = new ArchiveCollection { Id = "deleted", Name = "Deleted", SessionIds = new() { oldId } }
        });

        try
        {
            var incoming = new ArchiveSession { Id = newId, SourcePath = path, Tool = "codex", Title = "fresh title" };
            await service.MergeScanAsync(new DiskScan(new List<ArchiveSession> { incoming }, new List<ArchiveSession>())
            {
                Stamps = new Dictionary<string, string> { [path] = "1:1" },
                FullRescan = true
            }, refreshList: false);

            Assert.IsTrue(service.Store.Sessions.ContainsKey(newId), "the corrected id is present");
            Assert.IsFalse(service.Store.Sessions.ContainsKey(oldId), "the stale key was removed");
            var repaired = service.Store.Sessions[newId];
            Assert.AreEqual("Codesniff work", repaired.CustomTitle, "local naming survives rekey");
            Assert.IsTrue(repaired.Pinned);
            Assert.IsTrue(repaired.Archived);
            Assert.IsTrue(repaired.Reviewed);
            Assert.IsTrue(repaired.Starred);
            Assert.IsTrue(repaired.Tags.Contains("active"));
            Assert.IsTrue(repaired.SpecialPhrases.Contains("petunia"), "codenames survive rekey");
            Assert.IsTrue(repaired.Aliases.Contains(oldId), "the stale id remains a direct alias");
            CollectionAssert.AreEqual(new[] { newId }, service.Store.Collections["work"].SessionIds);
            CollectionAssert.AreEqual(new[] { newId }, service.Store.DeletedCollections[0].Collection.SessionIds);
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task SaveAsync_AtomicallyReplacesStoreAndKeepsFullMetadataBackup()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-save-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var service = new ArchiveService(storePath: store);
            var first = new ArchiveSession { Id = "s1", Tool = "codex", Title = "first" };
            first.SpecialPhrases.Add("petunia");
            service.Store.Sessions[first.Id] = first;

            await service.SaveAsync();

            service.Store.Sessions["s2"] = new ArchiveSession { Id = "s2", Tool = "claude", Title = "second" };
            await service.SaveAsync();

            Assert.IsTrue(File.Exists(store), "current store exists after save");
            Assert.AreEqual(0, Directory.GetFiles(dir, "*.tmp").Length, "temp files are cleaned after commit");
            var backups = Directory.GetFiles(service.StoreBackupsDir, "*.json");
            Assert.AreEqual(1, backups.Length, "a save keeps exactly the previous generation the swap displaced");

            using var current = JsonDocument.Parse(File.ReadAllText(store));
            Assert.IsTrue(current.RootElement.GetProperty("sessions").TryGetProperty("s2", out _), "current store has the latest session");

            using var previous = JsonDocument.Parse(File.ReadAllText(backups.Single()));
            Assert.AreEqual(1, previous.RootElement.GetProperty("generation").GetInt64());
            var backupSessions = previous.RootElement.GetProperty("sessions");
            Assert.IsTrue(backupSessions.TryGetProperty("s1", out var backedUpFirst), "backup keeps the previous session");
            Assert.IsFalse(backupSessions.TryGetProperty("s2", out _), "previous-generation backup does not invent later state");
            Assert.AreEqual("petunia", backedUpFirst.GetProperty("specialPhrases")[0].GetString());
        }
        finally { Directory.Delete(dir, true); }
    }

    // W1 gate: a replacement save writes about ONE store size, not three. The store is padded so a
    // store-sized write is unambiguous against directory noise, then a save is measured by how much the
    // backups directory grows. Preserving the previous generation by a RENAME adds about one store; the
    // pre-W1 behaviour - a byte copy of the previous generation plus a redundant `-committed.json` copy of
    // the new one - added about two, on top of the primary write itself.
    [TestMethod]
    public async Task SaveAsync_GrowsTheBackupSetByAboutOneStoreSize()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-store-onewrite-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "app-store.json");
            var service = new ArchiveService(storePath: store);
            service.Store.Sessions["s1"] = new ArchiveSession
                { Id = "s1", Tool = "codex", Title = "first", Text = new string('t', 1_000_000) };
            await service.SaveAsync();   // first save: nothing to preserve, so no previous generation

            var storeBytes = new FileInfo(store).Length;
            Assert.IsTrue(storeBytes > 1_000_000, "the fixture must be store-sized, not noise-sized");
            long BackupsBytes() => Directory.GetFiles(service.StoreBackupsDir, "*.json")
                .Sum(path => new FileInfo(path).Length);

            var before = BackupsBytes();
            service.Store.Sessions["s2"] = new ArchiveSession
                { Id = "s2", Tool = "codex", Title = "second", Text = new string('u', 1_000_000) };
            await service.SaveAsync();
            var grown = BackupsBytes() - before;

            Assert.IsTrue(grown <= storeBytes * 3 / 2,
                $"one save must add about one store size to the backups (added {grown} for a {storeBytes} byte store)");
            var backups = Directory.GetFiles(service.StoreBackupsDir, "*.json");
            Assert.AreEqual(1, backups.Length, "the swap leaves exactly the previous generation behind");
            Assert.IsFalse(backups.Any(path => path.Contains("committed", StringComparison.OrdinalIgnoreCase)),
                "the newest generation is no longer duplicated on disk");
            // The displaced generation is the bytes the primary held, moved rather than copied.
            using var previous = JsonDocument.Parse(File.ReadAllText(backups.Single()));
            Assert.AreEqual(1, previous.RootElement.GetProperty("generation").GetInt64());
            Assert.IsTrue(previous.RootElement.GetProperty("sessions").TryGetProperty("s1", out _));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task DurableFileStore_PrecommitFailuresLeavePreviousBytesUntouched()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-durable-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var destination = Path.Combine(dir, "store.json");
            var backup = Path.Combine(dir, "store.bak.json");
            var original = Encoding.UTF8.GetBytes("{\"version\":1}");
            await File.WriteAllBytesAsync(destination, original);

            foreach (var failedStage in new[]
                     {
                         DurableWriteStage.BeforeWrite,
                         DurableWriteStage.BeforeFileFlush,
                         DurableWriteStage.BeforeReplace,
                     })
            {
                var ex = await Assert.ThrowsExactlyAsync<DurableWriteException>(() =>
                    DurableFileStore.WriteAtomicAsync(
                        destination,
                        Encoding.UTF8.GetBytes("{\"version\":2}"),
                        backup,
                        stage =>
                        {
                            if (stage == failedStage) throw new IOException("injected " + stage);
                        }));
                Assert.IsFalse(ex.Committed);
                Assert.IsTrue(ex.Recovered);
                CollectionAssert.AreEqual(original, await File.ReadAllBytesAsync(destination));
                Assert.AreEqual(0, Directory.GetFiles(dir, "*.tmp").Length);
            }
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task DurableFileStore_ReadbackMismatchThrowsAndPreservesBackup()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-durable-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var destination = Path.Combine(dir, "store.json");
            var backup = Path.Combine(dir, "store.bak.json");
            var original = Encoding.UTF8.GetBytes("{\"version\":1}");
            await File.WriteAllBytesAsync(destination, original);

            var ex = await Assert.ThrowsExactlyAsync<DurableWriteException>(() =>
                DurableFileStore.WriteAtomicAsync(
                    destination,
                    Encoding.UTF8.GetBytes("{\"version\":2}"),
                    backup,
                    stage =>
                    {
                        if (stage == DurableWriteStage.BeforeReadBack)
                            File.WriteAllText(destination, "{\"version\":999}");
                    }));

            Assert.IsFalse(ex.Committed);
            Assert.IsTrue(ex.Recovered);
            CollectionAssert.AreEqual(original, await File.ReadAllBytesAsync(backup));
            CollectionAssert.AreEqual(original, await File.ReadAllBytesAsync(destination));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task DurableFileStore_PostReplaceUncertaintyRetriesExactGeneration()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-durable-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var destination = Path.Combine(dir, "store.json");
            var backup = Path.Combine(dir, "store.bak.json");
            var replacement = Encoding.UTF8.GetBytes("{\"version\":2}");
            await File.WriteAllTextAsync(destination, "{\"version\":1}");

            await DurableFileStore.WriteAtomicAsync(
                destination,
                replacement,
                backup,
                stage =>
                {
                    if (stage == DurableWriteStage.BeforeDirectoryFlush)
                        throw new IOException("injected post-replace uncertainty");
                });

            CollectionAssert.AreEqual(replacement, await File.ReadAllBytesAsync(destination));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task DurableFileStore_UnknownVerificationNeverRollsPrimaryBackward()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-durable-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var destination = Path.Combine(dir, "store.json");
            var backup = Path.Combine(dir, "store.bak.json");
            var replacement = Encoding.UTF8.GetBytes("{\"version\":2}");
            await File.WriteAllTextAsync(destination, "{\"version\":1}");

            var ex = await Assert.ThrowsExactlyAsync<DurableWriteException>(() =>
                DurableFileStore.WriteAtomicAsync(
                    destination,
                    replacement,
                    backup,
                    stage =>
                    {
                        if (stage is DurableWriteStage.BeforeDirectoryFlush
                            or DurableWriteStage.BeforeVerificationRead)
                            throw new IOException("injected verification uncertainty");
                    }));

            Assert.IsFalse(ex.Committed);
            Assert.IsFalse(ex.Recovered);
            Assert.IsTrue(ex.VerificationUnknown);
            CollectionAssert.AreEqual(replacement, await File.ReadAllBytesAsync(destination));
            CollectionAssert.AreEqual(
                Encoding.UTF8.GetBytes("{\"version\":1}"),
                await File.ReadAllBytesAsync(backup));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task LoadAsync_RecoversCorruptPrimaryFromNewestValidStoreBackup()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var writer = new ArchiveService(storePath: store);
            writer.Store.Settings.MultiplexApiPort = 7999;
            writer.Store.Sessions["preserved"] = new ArchiveSession
                { Id = "preserved", Tool = "codex", Title = "preserved" };
            await writer.SaveAsync();
            writer.Store.Sessions["middle"] = new ArchiveSession
                { Id = "middle", Tool = "claude", Title = "middle" };
            await writer.SaveAsync();
            writer.Store.Sessions["latest"] = new ArchiveSession
                { Id = "latest", Tool = "claude", Title = "latest" };
            await writer.SaveAsync();

            // Two recoverable generations are on disk (the previous generations of saves two and three).
            // Give the OLDER one the newer timestamp: recovery must rank by persisted generation, not mtime.
            foreach (var backup in Directory.GetFiles(writer.StoreBackupsDir, "*.json"))
            {
                using var snapshot = JsonDocument.Parse(File.ReadAllText(backup));
                File.SetLastWriteTimeUtc(
                    backup,
                    snapshot.RootElement.GetProperty("generation").GetInt64() == 1
                        ? DateTime.UtcNow.AddHours(1)
                        : DateTime.UtcNow.AddHours(-1));
            }
            File.WriteAllText(store, "{\"broken\"");

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.IsTrue(reader.Store.Sessions.ContainsKey("preserved"));
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("middle"), "recovery chooses the highest valid generation, not the newest timestamp");
            Assert.IsFalse(reader.Store.Sessions.ContainsKey("latest"),
                "the newest generation lives only in the primary; a corrupt primary falls back to the previous generation");
            Assert.AreEqual(7999, reader.ReadSettingsOnly().MultiplexApiPort);
            using var restored = JsonDocument.Parse(File.ReadAllText(store));
            Assert.IsTrue(restored.RootElement.GetProperty("sessions").TryGetProperty("preserved", out _));
            Assert.IsTrue(restored.RootElement.GetProperty("sessions").TryGetProperty("middle", out _));
        }
        finally { Directory.Delete(dir, true); }
    }

    // A readable primary is authoritative: the backups are the fallback for a primary that cannot be read
    // at all, not a second opinion that can out-vote a valid one. The newest generation used to be
    // duplicated into a `-committed.json` snapshot, which is what made a stale primary recoverable to
    // generation two; that third whole-store write per save is gone, so the newest generation now lives
    // only in the primary and a backup can only ever hold an OLDER generation.
    [TestMethod]
    public async Task LoadAsync_KeepsValidPrimaryWhenNoBackupHoldsANewerGeneration()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var writer = new ArchiveService(storePath: store);
            writer.Store.Sessions["generation-one"] = new ArchiveSession
                { Id = "generation-one", Tool = "codex", Title = "generation one" };
            await writer.SaveAsync();
            writer.Store.Sessions["generation-two"] = new ArchiveSession
                { Id = "generation-two", Tool = "claude", Title = "generation two" };
            await writer.SaveAsync();

            var generationOne = Directory.GetFiles(writer.StoreBackupsDir, "*.json")
                .Select(File.ReadAllBytes)
                .First(bytes =>
                {
                    using var snapshot = JsonDocument.Parse(bytes);
                    return snapshot.RootElement.GetProperty("generation").GetInt64() == 1;
                });
            await File.WriteAllBytesAsync(store, generationOne);

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.AreEqual(1, reader.Store.Generation);
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("generation-one"));
            Assert.IsFalse(reader.Store.Sessions.ContainsKey("generation-two"),
                "no backup holds generation two, so the valid generation-one primary is what loads");
            using var restored = JsonDocument.Parse(File.ReadAllText(store));
            Assert.AreEqual(1, restored.RootElement.GetProperty("generation").GetInt64());
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task StoreBackups_AreNamespacedPerAuthoritativeStore()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var firstPath = Path.Combine(dir, "app-store.json");
            var secondPath = Path.Combine(dir, "second.json");
            var first = new ArchiveService(storePath: firstPath);
            first.Store.Sessions["first-only"] = new ArchiveSession
                { Id = "first-only", Tool = "codex", Title = "first" };
            await first.SaveAsync();
            // A second save so `first` has a recoverable previous generation of its own to be recovered
            // from; the point of the test is that it must not borrow `second`'s.
            first.Store.Sessions["first-again"] = new ArchiveSession
                { Id = "first-again", Tool = "codex", Title = "again" };
            await first.SaveAsync();

            var second = new ArchiveService(storePath: secondPath);
            for (var generation = 1; generation <= 3; generation++)
            {
                var id = "second-" + generation;
                second.Store.Sessions[id] = new ArchiveSession { Id = id, Tool = "claude", Title = id };
                await second.SaveAsync();
            }
            File.WriteAllText(firstPath, "{\"broken\"");

            var recovered = new ArchiveService(storePath: firstPath);
            await recovered.LoadAsync();

            Assert.AreEqual(1, recovered.Store.Generation);
            Assert.IsTrue(recovered.Store.Sessions.ContainsKey("first-only"));
            Assert.IsFalse(recovered.Store.Sessions.Keys.Any(id => id.StartsWith("second-", StringComparison.Ordinal)));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task LoadAsync_CorruptPrimaryWithoutBackupFailsClosed()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            File.WriteAllText(store, "{\"broken\"");
            var service = new ArchiveService(storePath: store);

            await Assert.ThrowsExactlyAsync<InvalidDataException>(() => service.LoadAsync());
            Assert.ThrowsExactly<InvalidDataException>(() => service.ReadSettingsOnly());
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task LoadAsync_EmptyObjectRestoresBackupInsteadOfDefaults()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var writer = new ArchiveService(storePath: store);
            writer.Store.Sessions["preserved"] = new ArchiveSession
                { Id = "preserved", Tool = "codex", Title = "preserved" };
            await writer.SaveAsync();
            writer.Store.Sessions["newest"] = new ArchiveSession
                { Id = "newest", Tool = "claude", Title = "newest" };
            await writer.SaveAsync();
            File.WriteAllText(store, "{}");

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.IsTrue(reader.Store.Sessions.ContainsKey("preserved"));
            Assert.IsFalse(reader.Store.Sessions.ContainsKey("newest"),
                "the backup holds the previous generation; the newest one lived only in the primary that was overwritten");
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task LoadAsync_MissingPrimaryRestoresNewestValidBackup()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var writer = new ArchiveService(storePath: store);
            writer.Store.Settings.MultiplexApiPort = 8123;
            writer.Store.Sessions["preserved"] = new ArchiveSession
                { Id = "preserved", Tool = "codex", Title = "preserved" };
            await writer.SaveAsync();
            writer.Store.Sessions["newest"] = new ArchiveSession
                { Id = "newest", Tool = "claude", Title = "newest" };
            await writer.SaveAsync();
            File.Delete(store);

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.IsTrue(reader.Store.Sessions.ContainsKey("preserved"));
            Assert.IsFalse(reader.Store.Sessions.ContainsKey("newest"),
                "the newest valid backup is the previous generation; the deleted primary held the newest one");
            Assert.AreEqual(8123, reader.ReadSettingsOnly().MultiplexApiPort);
            Assert.IsTrue(File.Exists(store));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task SaveAsync_TwoServiceInstancesRejectStaleOverwrite()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-generation-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var seed = new ArchiveService(storePath: store);
            seed.Store.Sessions["original"] = new ArchiveSession
                { Id = "original", Tool = "codex", Title = "original" };
            await seed.SaveAsync();

            var first = new ArchiveService(storePath: store);
            var stale = new ArchiveService(storePath: store);
            await first.LoadAsync();
            await stale.LoadAsync();
            first.Store.Sessions["first-save"] = new ArchiveSession
                { Id = "first-save", Tool = "claude", Title = "first-save" };
            await first.SaveAsync();
            stale.Store.Settings.MultiplexApiPort = 8999;

            var conflict = await Assert.ThrowsExactlyAsync<StoreGenerationConflictException>(
                () => stale.SaveAsync());

            Assert.IsGreaterThan(conflict.Expected, conflict.Actual);
            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("first-save"));
            Assert.AreNotEqual(8999, reader.Store.Settings.MultiplexApiPort);
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task SetFavoriteAsync_ReloadsAndMergesAfterGenerationConflict()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-generation-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var seed = new ArchiveService(storePath: store);
            seed.Store.Sessions["original"] = new ArchiveSession
                { Id = "original", Tool = "codex", Title = "original" };
            await seed.SaveAsync();

            var desktop = new ArchiveService(storePath: store);
            var server = new ArchiveService(storePath: store);
            await desktop.LoadAsync();
            await server.LoadAsync();
            desktop.Store.Sessions["original"].SpecialPhrases.Add("durable-phrase");
            desktop.Store.Sessions["desktop-change"] = new ArchiveSession
                { Id = "desktop-change", Tool = "claude", Title = "desktop-change" };
            await desktop.SaveAsync();

            Assert.IsTrue(await server.SetFavoriteAsync("original", true));

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.IsTrue(reader.Store.Sessions["original"].Pinned);
            CollectionAssert.AreEqual(
                new[] { "durable-phrase" },
                reader.Store.Sessions["original"].SpecialPhrases.ToArray(),
                "the server mutation must merge onto the latest generation without erasing desktop metadata");
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("desktop-change"));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task MergeScanAsync_ReloadsAndRemergesAfterGenerationConflict()
    {
        // The "Sync failed — see log" bug: the desktop's session sync merged onto a store the
        // always-on server had already advanced, and the save's generation conflict failed the
        // whole sync instead of re-merging. The scan is still valid against the fresher store.
        var dir = Path.Combine(Path.GetTempPath(), "clr-merge-generation-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var seed = new ArchiveService(storePath: store);
            seed.Store.Sessions["original"] = new ArchiveSession
                { Id = "original", Tool = "codex", Title = "original" };
            await seed.SaveAsync();

            var desktop = new ArchiveService(storePath: store);
            var server = new ArchiveService(storePath: store);
            await desktop.LoadAsync();
            await server.LoadAsync();

            // The server commits first: the desktop's loaded generation is now stale.
            server.Store.Sessions["server-change"] = new ArchiveSession
                { Id = "server-change", Tool = "claude", Title = "server-change" };
            await server.SaveAsync();

            var incoming = new ArchiveSession
                { Id = "scanned-session", Tool = "claude", Title = "scanned-session", SourcePath = Path.Combine(dir, "scanned.jsonl") };
            var merged = await desktop.MergeScanAsync(
                new DiskScan(new List<ArchiveSession> { incoming }, new List<ArchiveSession>()),
                refreshList: false);

            Assert.AreEqual(1, merged);
            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("scanned-session"), "the sync's own result must land");
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("server-change"), "the other writer's commit must survive the re-merge");
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("original"));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task AgentCommand_StashReloadsAndReplaysAfterGenerationConflict()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-agent-generation-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var store = Path.Combine(dir, "store.json");
            var seed = new ArchiveService(storePath: store);
            seed.Store.Sessions["target"] = new ArchiveSession
                { Id = "target", Tool = "codex", Title = "target" };
            await seed.SaveAsync();

            var desktop = new ArchiveService(storePath: store);
            var agentBridge = new ArchiveService(storePath: store);
            await desktop.LoadAsync();
            await agentBridge.LoadAsync();

            desktop.Store.Sessions["unrelated"] = new ArchiveSession
                { Id = "unrelated", Tool = "claude", Title = "unrelated" };
            await desktop.SaveAsync();

            var result = await agentBridge.ApplyAgentCommandAsync(new AgentCommand
            {
                op = "stash",
                id = "target",
                tool = "codex",
                phrase = "orchid"
            });

            Assert.IsTrue(result.Ok);
            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.IsTrue(reader.Store.Sessions.ContainsKey("unrelated"));
            CollectionAssert.AreEqual(
                new[] { "orchid" },
                reader.Store.Sessions["target"].SpecialPhrases.ToArray());
        }
        finally { Directory.Delete(dir, true); }
    }

    // N1: a Claude chat resumes with `claude --resume <id>`, not the codex form.
    [TestMethod]
    public void BuildResumeLaunch_RoutesClaudeSessionsToClaudeCli()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cl-9", Tool = "claude", Workspace = cwd, SourcePath = Path.Combine(cwd, "cl-9.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");

        Assert.AreEqual("C:\\claude.exe", launch.Exe);
        Assert.AreEqual("--resume cl-9", launch.Arguments);
        Assert.AreEqual(cwd, launch.WorkingDirectory);
    }

    // Mirror Claude Code's project-folder encoding the same way ArchiveService does, so the fixture can
    // plant a transcript under the folder name claude would have used for a given launch dir.
    private static string EncodeClaudeProjectFolderForTest(string path) =>
        System.Text.RegularExpressions.Regex.Replace(path.TrimEnd('\\', '/'), @"[\\/:.\s]", "-");

    // The recorded Workspace is a project/worktree field, NOT the dir the session was launched from.
    // A launch dir on a different drive than the workspace (C:\Users\Ahmed vs a Z:\ worktree) can never
    // be reached by climbing the workspace ancestry, so the resume command must take the origin from the
    // transcript's own cwd instead of falling back to the worktree - otherwise `--resume` searches the
    // wrong project namespace and cannot find the session.
    [TestMethod]
    public void BuildResumeLaunch_Claude_UsesTranscriptOriginWhenItIsOutsideWorkspace()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-origin-" + Guid.NewGuid().ToString("N"));
        var origin = Path.Combine(root, "origin dir");
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(origin);
        Directory.CreateDirectory(workspace);
        var folder = EncodeClaudeProjectFolderForTest(origin);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-origin-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        // Line 1 has no cwd (a summary line); the origin is on line 2, exactly like a real transcript.
        File.WriteAllLines(source, new[]
        {
            "{\"type\":\"summary\",\"summary\":\"work on the mux\"}",
            "{\"cwd\":" + JsonSerializer.Serialize(origin) + ",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(origin, launch.WorkingDirectory,
                "resume must cd to the transcript origin, not the recorded workspace");
            StringAssert.Contains(
                service.BuildMultiplexCommand(session, exeOverride: "C:\\claude.exe"),
                origin.Replace('\\', '/'),
                "mux resume command must cd to the transcript origin");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // The transcript cwd can drift into a subdir after launch (the harness records the origin, the tool
    // cwd moves). Resuming must climb from the transcript cwd to the dir claude filed the transcript under.
    [TestMethod]
    public void BuildResumeLaunch_Claude_ClimbsFromTranscriptCwdToTheEncodedOrigin()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-drift-" + Guid.NewGuid().ToString("N"));
        var origin = Path.Combine(root, "origin");
        var drifted = Path.Combine(origin, "sub", "deeper");
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(drifted);
        Directory.CreateDirectory(workspace);
        var folder = EncodeClaudeProjectFolderForTest(origin);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-drift-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        File.WriteAllLines(source, new[]
        {
            "{\"cwd\":" + JsonSerializer.Serialize(drifted) + ",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(origin, launch.WorkingDirectory,
                "resume must climb from the drifted transcript cwd to the encoded origin dir");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // A transcript cwd is not app-controlled. A malformed one (invalid path character) must be rejected
    // and resolution must still fall through to the recorded workspace, never throw out of the resume path.
    [TestMethod]
    public void BuildResumeLaunch_Claude_MalformedTranscriptCwdFallsBackToWorkspace()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-badcwd-" + Guid.NewGuid().ToString("N"));
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(workspace);
        // The transcript is filed under a folder encoding the WORKSPACE, so the fallback resolves to it.
        var folder = EncodeClaudeProjectFolderForTest(workspace);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-badcwd-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        // A NUL embedded in the recorded cwd is unusable as a path; it must be skipped, not thrown on.
        File.WriteAllLines(source, new[]
        {
            "{\"cwd\":" + JsonSerializer.Serialize(workspace + "\0invalid") + ",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(workspace, launch.WorkingDirectory,
                "a malformed transcript cwd must fall back to the recorded workspace, not throw or abort");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // An oversized leading record must be discarded in bounded chunks (BoundedTextLineReader), not
    // allocated whole, and the scan must continue to a valid cwd on a later line.
    [TestMethod]
    public void BuildResumeLaunch_Claude_SkipsOversizedTranscriptRecordThenFindsOrigin()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-oversize-" + Guid.NewGuid().ToString("N"));
        var origin = Path.Combine(root, "origin");
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(origin);
        Directory.CreateDirectory(workspace);
        var folder = EncodeClaudeProjectFolderForTest(origin);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-oversize-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        // > 512000 chars (MaxLineChars) on line 1, then the real cwd on line 2.
        File.WriteAllLines(source, new[]
        {
            new string('x', 600_000),
            "{\"cwd\":" + JsonSerializer.Serialize(origin) + ",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(origin, launch.WorkingDirectory,
                "an oversized leading record must be skipped and the origin found on a later line");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // On Windows, Path.IsPathRooted also accepts drive-relative ("C:relative") and current-drive-relative
    // ("\relative") paths. Those do not identify the launch directory, so a transcript recording one must
    // be rejected and resolution must fall through to the recorded workspace.
    [TestMethod]
    public void BuildResumeLaunch_Claude_RejectsDriveRelativeTranscriptCwd()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-relcwd-" + Guid.NewGuid().ToString("N"));
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(workspace);
        var folder = EncodeClaudeProjectFolderForTest(workspace);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-relcwd-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        // Drive-relative: rooted by the old test, but not fully qualified.
        File.WriteAllLines(source, new[]
        {
            "{\"cwd\":\"C:relative\\\\dir\",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(workspace, launch.WorkingDirectory,
                "a drive-relative transcript cwd is not a launch dir and must fall back to the workspace");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // A cwd recorded only after the 1 MiB scan prefix must not be read; the resolver falls back to the
    // workspace instead of scanning an arbitrarily large transcript.
    [TestMethod]
    public void BuildResumeLaunch_Claude_StopsAtTheOriginScanByteBudget()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-budget-" + Guid.NewGuid().ToString("N"));
        var origin = Path.Combine(root, "origin");
        var workspace = Path.Combine(root, "worktree");
        var projects = Path.Combine(root, "projects");
        Directory.CreateDirectory(origin);
        Directory.CreateDirectory(workspace);
        // Folder encodes the ORIGIN, so if the scanner read past the budget it would return origin.
        var folder = EncodeClaudeProjectFolderForTest(origin);
        var sourceDir = Path.Combine(projects, folder);
        Directory.CreateDirectory(sourceDir);
        var id = "cl-budget-1";
        var source = Path.Combine(sourceDir, id + ".jsonl");
        var filler = new string('y', 500_000);   // three lines = 1.5 MiB > the 1 MiB prefix
        File.WriteAllLines(source, new[]
        {
            filler, filler, filler,
            "{\"cwd\":" + JsonSerializer.Serialize(origin) + ",\"sessionId\":\"" + id + "\"}"
        });
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var session = new ArchiveSession { Id = id, Tool = "claude", Workspace = workspace, SourcePath = source };

            var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");
            Assert.AreEqual(workspace, launch.WorkingDirectory,
                "a cwd beyond the 1 MiB scan prefix must not be read; fall back to the workspace");
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // Gateway resume: `cmd.exe /c "C:\Users\<user>\.local\bin\cc.cmd" --resume <id>`.
    [TestMethod]
    public void BuildResumeLaunch_GatewayClaude_InvokesCcWrapperAndIgnoresNativeArgs()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.ClaudeLaunchArgs = "--mcp-debug";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cl-gw-9",
            Tool = "claude",
            LaunchMode = ArchiveService.GatewayLaunchMode,
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cl-gw-9.jsonl")
        };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\cmd.exe");

        Assert.AreEqual("C:\\cmd.exe", launch.Exe);
        StringAssert.Contains(launch.Arguments, "/c ");
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        StringAssert.Contains(launch.Arguments, "--resume cl-gw-9");
        Assert.IsFalse(launch.Arguments.Contains("--mcp-debug", StringComparison.Ordinal));
    }

    [TestMethod]
    public void BuildGatewayResume_ExposesStructuredInteractiveArgumentsWithOneResume()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "gateway resume workspace " + Guid.NewGuid().ToString("N"));
        var cc = Path.Combine(cwd, "Program Files", "Trusted Gateway", "cc.cmd");
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession
            {
                Id = "gateway-spaced-id",
                Tool = "claude",
                LaunchMode = ArchiveService.GatewayLaunchMode,
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "gateway-spaced-id.jsonl")
            };

            var launch = service.BuildResumeLaunch(
                session,
                exeOverride: @"C:\Windows\System32\cmd.exe",
                gatewayCliScriptOverride: cc);

            Assert.AreEqual(@"C:\Windows\System32\cmd.exe", launch.Exe);
            CollectionAssert.AreEqual(
                new[] { "/c", cc, "--resume", session.Id },
                launch.ArgumentList.ToArray());
            CollectionAssert.AreEqual(
                new[] { "/k", cc, "--resume", session.Id },
                ArchiveService.BuildGatewayTerminalArgumentList(launch).ToArray());
            Assert.AreEqual(
                1,
                launch.ArgumentList.Count(a => string.Equals(a, "--resume", StringComparison.OrdinalIgnoreCase)));
        }
        finally
        {
            try { Directory.Delete(cwd, recursive: true); } catch { }
        }
    }

    [TestMethod]
    public void BuildResumeLaunch_GatewayCodex_RefusesNativeCodexTranscript()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.CodexLaunchArgs = "--profile http_sse";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cx-gw-9",
            Tool = "codex",
            LaunchMode = ArchiveService.GatewayLaunchMode,
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cx-gw-9.jsonl")
        };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\cmd.exe");

        Assert.AreEqual("", launch.Exe);
        Assert.AreEqual("", launch.Arguments);
        StringAssert.Contains(launch.DisplayCommand, "Claude transcripts only");
    }

    [TestMethod]
    public void BuildResumeLaunch_GatewayOverride_LeavesNativeBranchMetadataUntouched()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cl-native-branch",
            Tool = "claude",
            LaunchMode = ArchiveService.NativeLaunchMode,
            BranchOfId = "parent-id",
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cl-native-branch.jsonl")
        };

        var launch = service.BuildResumeLaunch(
            session,
            exeOverride: "C:\\cmd.exe",
            launchModeOverride: ArchiveService.GatewayLaunchMode);

        Assert.AreEqual(ArchiveService.NativeLaunchMode, session.LaunchMode);
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        StringAssert.Contains(launch.Arguments, "--resume cl-native-branch");
        Assert.IsFalse(launch.Arguments.Contains("claude.exe", StringComparison.OrdinalIgnoreCase));
    }

    [TestMethod]
    public void BuildResumeLaunch_LegacyDeepSeek_RoutesThroughGateway()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cl-legacy-ds",
            Tool = "claude",
            LaunchMode = ArchiveService.DeepSeekLaunchMode,
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cl-legacy-ds.jsonl")
        };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\cmd.exe");

        Assert.AreEqual("C:\\cmd.exe", launch.Exe);
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        StringAssert.Contains(launch.Arguments, "--resume cl-legacy-ds");
        Assert.IsTrue(ArchiveService.IsGatewayLaunchMode(session.LaunchMode));
        Assert.AreEqual("Gateway", ArchiveService.LaunchModeLabel(session.LaunchMode));
    }

    [TestMethod]
    public void BuildResumeLaunch_LegacyLuna_RoutesThroughGateway()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cl-legacy-luna",
            Tool = "claude",
            LaunchMode = ArchiveService.LunaLaunchMode,
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cl-legacy-luna.jsonl")
        };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\cmd.exe");

        Assert.AreEqual("C:\\cmd.exe", launch.Exe);
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        StringAssert.Contains(launch.Arguments, "--resume cl-legacy-luna");
        Assert.IsTrue(ArchiveService.IsGatewayLaunchMode(session.LaunchMode));
        Assert.AreEqual("Gateway", ArchiveService.LaunchModeLabel(session.LaunchMode));
    }

    [TestMethod]
    public void BuildResumeLaunch_GatewayOverride_LeavesLegacyDeepSeekMetadataUntouched()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession
        {
            Id = "cl-ds-gw",
            Tool = "claude",
            LaunchMode = ArchiveService.DeepSeekLaunchMode,
            Workspace = cwd,
            SourcePath = Path.Combine(cwd, "cl-ds-gw.jsonl")
        };

        var launch = service.BuildResumeLaunch(
            session,
            exeOverride: "C:\\cmd.exe",
            launchModeOverride: ArchiveService.GatewayLaunchMode);

        Assert.AreEqual(ArchiveService.DeepSeekLaunchMode, session.LaunchMode);
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        StringAssert.Contains(launch.Arguments, "--resume cl-ds-gw");
    }

    [TestMethod]
    public void BuildMultiplexCommand_Gateway_UsesCcWrapper()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "gw-mux-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession
            {
                Id = "cx-gw-mux",
                Tool = "claude",
                LaunchMode = ArchiveService.GatewayLaunchMode,
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "cx-gw-mux.jsonl")
            };

            var command = service.BuildMultiplexCommand(
                session,
                exeOverride: "C:\\cmd.exe");

            StringAssert.Contains(command, "cc.cmd");
            StringAssert.Contains(command, "--resume cx-gw-mux");
        }
        finally
        {
            try { Directory.Delete(cwd, recursive: true); } catch { }
        }
    }

    [TestMethod]
    public void ResumeCommandText_GatewayOverride_UsesCcWithoutChangingStoredMode()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "gw-copy-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession
            {
                Id = "cl-copy-gateway",
                Tool = "claude",
                LaunchMode = ArchiveService.NativeLaunchMode,
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "cl-copy-gateway.jsonl")
            };

            var command = service.ResumeCommandText(
                session,
                ArchiveService.GatewayLaunchMode);

            StringAssert.Contains(command, "cc.cmd");
            StringAssert.Contains(command, "--resume cl-copy-gateway");
            Assert.AreEqual(ArchiveService.NativeLaunchMode, session.LaunchMode);
        }
        finally
        {
            try { Directory.Delete(cwd, recursive: true); } catch { }
        }
    }

    [TestMethod]
    public void GatewayResumePolicy_IsClaudeOnly()
    {
        Assert.IsTrue(ArchiveService.CanResumeThroughGateway("claude"));
        Assert.IsFalse(ArchiveService.CanResumeThroughGateway("codex"));
    }

    [TestMethod]
    public void BuildMultiplexCommand_LegacyLunaOverride_RoutesThroughGateway()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "luna-mux-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession
            {
                Id = "cl-luna-mux",
                Tool = "claude",
                LaunchMode = ArchiveService.NativeLaunchMode,
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "cl-luna-mux.jsonl")
            };

            var command = service.BuildMultiplexCommand(
                session,
                exeOverride: "C:\\cmd.exe",
                launchModeOverride: ArchiveService.LunaLaunchMode);

            StringAssert.Contains(command, "cc.cmd");
            StringAssert.Contains(command, "--resume cl-luna-mux");
            Assert.AreEqual(ArchiveService.NativeLaunchMode, session.LaunchMode);
        }
        finally
        {
            try { Directory.Delete(cwd, recursive: true); } catch { }
        }
    }

    [TestMethod]
    public void BuildStartLaunch_GatewayClaude_UsesCcWrapper()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.ClaudeLaunchArgs = "--mcp-debug";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');

        var launch = service.BuildStartLaunch(
            "claude",
            cwd,
            exeOverride: "C:\\cmd.exe",
            launchModeOverride: ArchiveService.GatewayLaunchMode);

        Assert.AreEqual("C:\\cmd.exe", launch.Exe);
        StringAssert.Contains(launch.Arguments, "cc.cmd");
        Assert.IsFalse(launch.Arguments.Contains("--resume", StringComparison.Ordinal));
        Assert.IsFalse(launch.Arguments.Contains("--mcp-debug", StringComparison.Ordinal));
    }

    [TestMethod]
    public void BuildStartLaunch_GatewayCodex_RefusesUnsupportedTool()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');

        var launch = service.BuildStartLaunch(
            "codex",
            cwd,
            exeOverride: "C:\\cmd.exe",
            launchModeOverride: ArchiveService.GatewayLaunchMode);

        Assert.AreEqual("", launch.Exe);
        Assert.AreEqual("", launch.Arguments);
        StringAssert.Contains(launch.DisplayCommand, "Claude sessions only");
    }

    [TestMethod]
    public void BuildGatewayHandoffLaunch_CodexStartsFreshClaudeGatewayWithoutResume()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "codex-gateway-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var source = new ArchiveSession
            {
                Id = "codex-source",
                Tool = "codex",
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "rollout.jsonl")
            };

            var launch = service.BuildGatewayHandoffLaunch(source, exeOverride: "C:\\cmd.exe");

            Assert.AreEqual("C:\\cmd.exe", launch.Exe);
            Assert.AreEqual(cwd, launch.WorkingDirectory);
            StringAssert.Contains(launch.Arguments, "cc.cmd");
            Assert.IsFalse(launch.Arguments.Contains("--resume", StringComparison.OrdinalIgnoreCase));
            Assert.IsFalse(launch.Arguments.Contains("codex", StringComparison.OrdinalIgnoreCase));
        }
        finally { try { Directory.Delete(cwd, true); } catch { } }
    }

    [TestMethod]
    public void GatewayContinuation_AllowsCodexButDirectGatewayResumeDoesNot()
    {
        Assert.IsTrue(ArchiveService.CanContinueInGateway("codex"));
        Assert.IsTrue(ArchiveService.CanContinueInGateway("claude"));
        Assert.IsFalse(ArchiveService.CanResumeThroughGateway("codex"));
        Assert.IsTrue(ArchiveService.CanResumeThroughGateway("claude"));
    }

    [TestMethod]
    public void BuildMultiplexStartCommand_GatewayClaude_UsesCcWrapper()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');

        var command = service.BuildMultiplexStartCommand(
            "claude",
            cwd,
            exeOverride: "C:\\cmd.exe",
            launchModeOverride: ArchiveService.GatewayLaunchMode);

        StringAssert.Contains(command, "cc.cmd");
        Assert.IsFalse(command.Contains("--resume", StringComparison.Ordinal));
    }

    // Optional per-tool launch args are inserted in the PREFIX position (after the exe, before the
    // subcommand) so global flags like Codex's --profile apply (codex --profile X resume ...). This is
    // how the app lets you force the stable HTTP/SSE transport without rebuilding the default command.
    [TestMethod]
    public void BuildResumeLaunch_Codex_PrefixesConfiguredLaunchArgs()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.CodexLaunchArgs = "--profile http_sse";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cx-7", Tool = "codex", Workspace = cwd, SourcePath = Path.Combine(cwd, "cx-7.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");

        Assert.AreEqual("--profile http_sse resume --include-non-interactive cx-7", launch.Arguments);
        StringAssert.Contains(launch.DisplayCommand, "--profile http_sse resume");
    }

    [TestMethod]
    public void BuildResumeLaunch_RefusesResumeInConfiguredLaunchArgs()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.CodexLaunchArgs = @"--profile http_sse resume ""smuggled-id""";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "real-id", Tool = "codex", Workspace = cwd, SourcePath = Path.Combine(cwd, "real-id.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");

        Assert.AreEqual("", launch.Exe);
        StringAssert.Contains(launch.DisplayCommand, "must not contain a resume");
    }

    // Default path must be untouched when no launch args are set.
    [TestMethod]
    public void BuildResumeLaunch_EmptyLaunchArgs_LeavesDefaultPathUntouched()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cx-8", Tool = "codex", Workspace = cwd, SourcePath = Path.Combine(cwd, "cx-8.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\codex.exe");

        Assert.AreEqual("resume --include-non-interactive cx-8", launch.Arguments);
    }

    [TestMethod]
    public void BuildResumeLaunch_Claude_PrefixesClaudeLaunchArgs()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.ClaudeLaunchArgs = "--mcp-debug";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cl-7", Tool = "claude", Workspace = cwd, SourcePath = Path.Combine(cwd, "cl-7.jsonl") };

        var launch = service.BuildResumeLaunch(session, exeOverride: "C:\\claude.exe");

        Assert.AreEqual("--mcp-debug --resume cl-7", launch.Arguments);
    }

    // The multiplex resume command runs inside the chat workspace, so it must not rely on cwd lookup
    // for `codex`/`claude`. Use a trusted CLI path and PowerShell invocation, with forward slashes so
    // the path survives JSON+shell nesting on the way to muxd.
    [TestMethod]
    public void BuildMultiplexCommand_Codex_UsesTrustedExeForwardSlashCd()
    {
        var service = new ArchiveService(useBundledStore: true);
        service.Store.Settings.CodexLaunchArgs = "--profile http_sse";
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cx-9", Tool = "codex", Workspace = cwd, SourcePath = Path.Combine(cwd, "cx-9.jsonl") };
        var exe = @"C:\Trusted Codex\codex.exe";

        var cmd = service.BuildMultiplexCommand(session, exeOverride: exe);

        Assert.AreEqual($"cd '{cwd.Replace('\\', '/')}'; & '{exe.Replace('\\', '/')}' --profile http_sse resume --include-non-interactive cx-9", cmd);
        Assert.IsFalse(cmd.Contains("; codex ", StringComparison.OrdinalIgnoreCase), "cwd-resolved bare codex must not be used");
        Assert.IsFalse(cmd.Contains("\\"), "the cd path must use forward slashes");
    }

    [TestMethod]
    public void BuildMultiplexCommand_EscapesSingleQuoteInCwd()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "mux quote's cwd " + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession { Id = "cx-quote", Tool = "codex", Workspace = cwd, SourcePath = Path.Combine(cwd, "cx-quote.jsonl") };

            var cmd = service.BuildMultiplexCommand(session, exeOverride: @"C:\Trusted Codex\codex.exe", extraArgsOverride: "");

            Assert.AreEqual($"cd '{cwd.Replace('\\', '/').Replace("'", "''")}'; & 'C:/Trusted Codex/codex.exe' resume --include-non-interactive cx-quote", cmd);
        }
        finally
        {
            try { Directory.Delete(cwd, recursive: true); } catch { }
        }
    }

    [TestMethod]
    public void BuildMultiplexCommand_Claude_UsesClaudeResume()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "cl-9", Tool = "claude", Workspace = cwd, SourcePath = Path.Combine(cwd, "cl-9.jsonl") };

        var cmd = service.BuildMultiplexCommand(session, exeOverride: @"C:\Tools\claude.exe");

        Assert.AreEqual($"cd '{cwd.Replace('\\', '/')}'; & 'C:/Tools/claude.exe' --resume cl-9", cmd);
    }

    [TestMethod]
    public void BuildMultiplexCommand_RefusesUnsafeSessionId()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cmd = service.BuildMultiplexCommand(new ArchiveSession { Id = "x & calc", Tool = "codex", Workspace = Path.GetTempPath() });
        Assert.AreEqual("", cmd);
    }

    // The tmux/tab name is a legible slug of the title plus a short id tail, so two same-titled chats
    // still get distinct sessions and the phone tab is readable.
    [TestMethod]
    public void MultiplexSessionName_SlugifiesTitleWithIdTail()
    {
        var session = new ArchiveSession { Id = "3b7b7fbc-c196", Tool = "claude", Title = "Cortex Engine AAA Push" };
        var name = ArchiveService.MultiplexSessionName(session);
        Assert.AreEqual("cortex-engine-aaa-push-3b7bc196", name);
    }

    [TestMethod]
    public void MultiplexSessionName_FallsBackToToolAndIdWhenNoTitle()
    {
        var session = new ArchiveSession { Id = "abcd1234", Tool = "codex", Title = "" };
        var name = ArchiveService.MultiplexSessionName(session);
        Assert.AreEqual("cx-abcd1234", name);
    }

    [TestMethod]
    public void MultiplexSessionName_UsesIdSuffixToAvoidUuidV7PrefixCollisions()
    {
        var a = new ArchiveSession
        {
            Id = "019f26ab-7133-7553-8e76-c09eb8ebfa6c",
            Tool = "codex",
            Title = "Continue this archived work from local context"
        };
        var b = new ArchiveSession
        {
            Id = "019f26b2-f740-7aa2-b38f-2a15a659607f",
            Tool = "codex",
            Title = "Continue this archived work from local context"
        };

        Assert.AreEqual("continue-this-archived-work-019ffa6c", ArchiveService.MultiplexSessionName(a));
        Assert.AreEqual("continue-this-archived-work-019f607f", ArchiveService.MultiplexSessionName(b));
        Assert.AreNotEqual(ArchiveService.MultiplexSessionName(a), ArchiveService.MultiplexSessionName(b));
    }

    // The projection the app pushes to the VPS so the web can list projects + request resumes remotely:
    // one entry per collection, each chat carrying a mux session name but no executable command.
    [TestMethod]
    public void BuildProjectsProjectionJson_EmitsCollectionsWithResumableChats()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var cwd = System.IO.Path.GetTempPath().TrimEnd('\\', '/');
        var s1 = new ArchiveSession { Id = "cl1", Tool = "claude", Title = "Cortex Push", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "cl1.jsonl") };
        var s2 = new ArchiveSession { Id = "cx2", Tool = "codex", Title = "GPU gen", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "cx2.jsonl") };
        svc.Store.Sessions[s1.Id] = s1; svc.Store.Sessions[s2.Id] = s2;
        svc.Store.Collections["col1"] = new ArchiveCollection { Id = "col1", Name = "Cortex Engine", SessionIds = new() { s1.Id, s2.Id } };

        var projection = svc.BuildProjectsProjectionJson();
        using var doc = System.Text.Json.JsonDocument.Parse(projection);
        var root = doc.RootElement;
        Assert.AreEqual(3, root.GetProperty("schemaVersion").GetInt32());
        Assert.IsFalse(projection.Contains("\"muxCommand\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"command\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"cwd\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"pcPath\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"workspace\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"sourcePath\"", StringComparison.Ordinal));
        Assert.IsFalse(projection.Contains("\"preview\"", StringComparison.Ordinal));
        Assert.IsTrue(root.GetProperty("host").GetString()!.Length > 0);
        var decks = root.GetProperty("decks");
        Assert.AreEqual(1, decks.GetArrayLength());
        Assert.AreEqual("main", decks[0].GetProperty("id").GetString());
        var cols = root.GetProperty("collections");
        Assert.AreEqual(1, cols.GetArrayLength());
        Assert.AreEqual("Cortex Engine", cols[0].GetProperty("name").GetString());
        Assert.AreEqual("main", cols[0].GetProperty("deckId").GetString());
        Assert.AreEqual("Main", cols[0].GetProperty("deckName").GetString());
        var chats = cols[0].GetProperty("chats");
        Assert.AreEqual(2, chats.GetArrayLength());
        foreach (var ch in chats.EnumerateArray())
        {
            Assert.IsTrue(ch.GetProperty("muxName").GetString()!.Length > 0);
            Assert.IsFalse(ch.TryGetProperty("muxCommand", out _), "remote projection must not expose executable launch commands");
            Assert.IsFalse(ch.GetProperty("running").GetBoolean());   // no running set passed
        }
        var all = root.GetProperty("allChats");
        Assert.AreEqual(2, all.GetArrayLength(), "the remote projection also exposes indexed chats outside the collection tree");
        Assert.IsTrue(all.EnumerateArray().All(ch => !ch.TryGetProperty("muxCommand", out _)));
        Assert.IsTrue(all.EnumerateArray().Any(ch => ch.GetProperty("collection").GetString() == "Cortex Engine"));
    }

    [TestMethod]
    public void BuildProjectsProjectionJson_EmitsUncollectedIndexedChats()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var cwd = System.IO.Path.GetTempPath().TrimEnd('\\', '/');
        var filed = new ArchiveSession { Id = "filed", Tool = "claude", Title = "Filed Chat", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "filed.jsonl") };
        var old = new ArchiveSession { Id = "old-chat", Tool = "codex", Title = "Old Unfiled Chat", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "old.jsonl") };
        svc.Store.Sessions[filed.Id] = filed;
        svc.Store.Sessions[old.Id] = old;
        svc.Store.Collections["col1"] = new ArchiveCollection { Id = "col1", Name = "Filed", SessionIds = new() { filed.Id } };

        using var doc = System.Text.Json.JsonDocument.Parse(svc.BuildProjectsProjectionJson());
        var all = doc.RootElement.GetProperty("allChats");
        var oldRow = all.EnumerateArray().First(ch => ch.GetProperty("id").GetString() == "old-chat");

        Assert.AreEqual("Old Unfiled Chat", oldRow.GetProperty("title").GetString());
        Assert.AreEqual(System.Text.Json.JsonValueKind.Null, oldRow.GetProperty("collection").ValueKind);
        Assert.IsTrue(oldRow.GetProperty("muxName").GetString()!.Length > 0);
        Assert.IsFalse(oldRow.TryGetProperty("muxCommand", out _), "remote projection must not expose executable launch commands");
    }

    [TestMethod]
    public void BuildProjectsProjectionJson_EmitsAliasesAndRunningFlagUsesAliases()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var cwd = System.IO.Path.GetTempPath().TrimEnd('\\', '/');
        var session = new ArchiveSession { Id = "parent-id", Tool = "codex", Title = "Alias Chat", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "alias.jsonl") };
        session.Aliases.Add("child-id");
        svc.Store.Sessions[session.Id] = session;
        svc.Store.Collections["col1"] = new ArchiveCollection { Id = "col1", Name = "Aliases", SessionIds = new() { session.Id } };

        using var doc = System.Text.Json.JsonDocument.Parse(svc.BuildProjectsProjectionJson(new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "child-id" }));
        var chat = doc.RootElement.GetProperty("collections")[0].GetProperty("chats")[0];
        var aliases = chat.GetProperty("aliases").EnumerateArray().Select(a => a.GetString()).ToList();

        CollectionAssert.Contains(aliases, "child-id");
        Assert.IsTrue(chat.GetProperty("running").GetBoolean());
    }

    // runningSessions in the projection: every live agent appears (for the web's "Running on PC" view),
    // enriched with the matched chat's title + collection when its session id OR an alias is known; an
    // uncollected/unknown session still appears with null title/collection. Ordered newest-first.
    [TestMethod]
    public void BuildProjectsProjectionJson_EnrichesRunningSessions()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var cwd = System.IO.Path.GetTempPath().TrimEnd('\\', '/');
        var s1 = new ArchiveSession { Id = "cl1", Tool = "claude", Title = "Cortex Push", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "cl1.jsonl") };
        s1.Aliases.Add("alias-1");
        svc.Store.Sessions[s1.Id] = s1;
        svc.Store.Collections["col1"] = new ArchiveCollection { Id = "col1", Name = "Cortex Engine", SessionIds = new() { s1.Id } };

        var sessions = new[]
        {
            new ArchiveService.RunningSessionInfo(100, "claude", "cl1", "VS Code", "2026-06-29T01:00:00Z", ""),         // matched by id
            new ArchiveService.RunningSessionInfo(200, "claude", "alias-1", "VS Code", "2026-06-29T03:00:00Z", ""),     // matched by alias
            new ArchiveService.RunningSessionInfo(300, "codex", "unknown-xyz", "Terminal", "2026-06-29T02:00:00Z", ""), // uncollected
        };
        using var doc = System.Text.Json.JsonDocument.Parse(svc.BuildProjectsProjectionJson(null, sessions));
        var rs = doc.RootElement.GetProperty("runningSessions");
        Assert.AreEqual(3, rs.GetArrayLength());
        // newest-first by startedAt: alias-1 (03:00) > unknown (02:00) > cl1 (01:00)
        Assert.AreEqual(200, rs[0].GetProperty("pid").GetInt32());
        Assert.AreEqual("Cortex Push", rs[0].GetProperty("title").GetString());
        Assert.AreEqual("Cortex Engine", rs[0].GetProperty("collection").GetString());
        Assert.AreEqual("main", rs[0].GetProperty("collectionDeckId").GetString());
        Assert.AreEqual("Main", rs[0].GetProperty("collectionDeck").GetString());
        Assert.AreEqual(300, rs[1].GetProperty("pid").GetInt32());
        Assert.AreEqual(System.Text.Json.JsonValueKind.Null, rs[1].GetProperty("title").ValueKind);   // uncollected -> null title
        Assert.AreEqual("Terminal", rs[1].GetProperty("parent").GetString());
        Assert.AreEqual(100, rs[2].GetProperty("pid").GetInt32());
        Assert.AreEqual("Cortex Push", rs[2].GetProperty("title").GetString());                       // matched by id
        Assert.IsTrue(rs.EnumerateArray().All(r => !r.TryGetProperty("cwd", out _)),
            "remote running projection must not expose local filesystem paths");
    }

    [TestMethod]
    public void BuildProjectsProjectionJson_NamesRunningUncollectedIndexedSession()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var cwd = System.IO.Path.GetTempPath().TrimEnd('\\', '/');
        svc.Store.Sessions["known-unfiled"] = new ArchiveSession { Id = "known-unfiled", Tool = "codex", Title = "Known But Unfiled", Workspace = cwd, SourcePath = System.IO.Path.Combine(cwd, "known.jsonl") };

        var sessions = new[]
        {
            new ArchiveService.RunningSessionInfo(300, "codex", "known-unfiled", "Terminal", "2026-06-29T02:00:00Z", ""),
        };
        using var doc = System.Text.Json.JsonDocument.Parse(svc.BuildProjectsProjectionJson(null, sessions));
        var rs = doc.RootElement.GetProperty("runningSessions");

        Assert.AreEqual("Known But Unfiled", rs[0].GetProperty("title").GetString());
        Assert.AreEqual(System.Text.Json.JsonValueKind.Null, rs[0].GetProperty("collection").ValueKind);
    }

    // The "is this chat already running?" guard reads the resumed session id off a claude/codex process
    // command line (local OR multiplex). Must match BuildMultiplexCommand's shapes and ignore non-resumes.
    [TestMethod]
    public void ParseResumedSessionId_ExtractsClaudeAndCodexIds()
    {
        Assert.AreEqual("3b7b7fbc", ArchiveService.ParseResumedSessionId(@"C:\x\claude.exe --resume 3b7b7fbc"));
        Assert.IsTrue(
            RunningSessions.IsLiveAgentProcess(
                "claude.exe",
                @"C:\Users\Ahmed\.local\bin\claude.exe --resume cc-child-session"));
        Assert.AreEqual(
            "cc-child-session",
            ArchiveService.ParseResumedSessionId(
                @"C:\Users\Ahmed\.local\bin\claude.exe --resume cc-child-session"));
        Assert.AreEqual("quoted-claude", ArchiveService.ParseResumedSessionId(@"C:\x\claude.exe --resume ""quoted-claude"""));
        Assert.AreEqual("9f2a", ArchiveService.ParseResumedSessionId(@"codex.exe --profile http_sse resume --include-non-interactive 9f2a"));
        Assert.AreEqual("quoted-codex", ArchiveService.ParseResumedSessionId(@"codex.exe --profile http_sse resume --include-non-interactive ""quoted-codex"""));
        Assert.AreEqual("ab12", ArchiveService.ParseResumedSessionId("codex resume ab12"));
        Assert.AreEqual("", ArchiveService.ParseResumedSessionId(@"C:\x\claude.exe"));   // fresh, not a resume
        Assert.AreEqual("", ArchiveService.ParseResumedSessionId("codex resume"));        // picker, no id
        Assert.AreEqual("", ArchiveService.ParseResumedSessionId(""));
    }

    [TestMethod]
    public void TryParseSingleResumedSessionId_RejectsAmbiguousOrShellChainedCommands()
    {
        Assert.IsFalse(ArchiveService.TryParseSingleResumedSessionId("codex resume idle-id && codex resume live-id", out _, out var chained));
        StringAssert.Contains(chained, "shell control");

        Assert.IsFalse(ArchiveService.TryParseSingleResumedSessionId("codex resume first-id codex resume second-id", out _, out var ambiguous));
        StringAssert.Contains(ambiguous, "multiple resume ids");

        Assert.IsTrue(ArchiveService.TryParseSingleResumedSessionId("cd 'C:/work'; & 'C:/Trusted/codex.exe' resume --include-non-interactive only-id", out var id, out var detail), detail);
        Assert.AreEqual("only-id", id);
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_UsesCanonicalArchiveSessionForAliasIntent()
    {
        var service = new ArchiveService(useBundledStore: true);
        var session = new ArchiveSession
        {
            Id = "canonical-id",
            Tool = "codex",
            LaunchMode = ArchiveService.GatewayLaunchMode,
            Title = "Canonical",
            Workspace = Path.GetTempPath(),
            SourcePath = Path.Combine(Path.GetTempPath(), "canonical-id.jsonl")
        };
        session.Aliases.Add("alias-id");
        service.Store.Sessions[session.Id] = session;

        var ok = service.TryBuildRemoteMuxLaunch(
            "alias-id",
            "codex",
            out var launch,
            out var detail,
            s => $"cd 'C:/work'; & 'C:/Trusted/codex.exe' resume --include-non-interactive {s.Id}");

        Assert.IsTrue(ok, detail);
        Assert.IsNotNull(launch);
        Assert.AreEqual("canonical-id", launch!.SessionId);
        Assert.AreEqual(ArchiveService.GatewayLaunchMode, launch.LaunchMode);
        StringAssert.Contains(launch.Command, "canonical-id");
        CollectionAssert.Contains(launch.Aliases.ToList(), "alias-id");
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_FreshGatewayClaude_UsesCcAndCarriesMode()
    {
        var service = new ArchiveService(useBundledStore: true);

        var ok = service.TryBuildRemoteMuxLaunch(
            "",
            "claude",
            out var launch,
            out var detail,
            launchMode: ArchiveService.GatewayLaunchMode,
            multiplexStartCommandFactory: (tool, mode) =>
                service.BuildMultiplexStartCommand(
                    tool,
                    exeOverride: @"C:\Windows\System32\cmd.exe",
                    launchModeOverride: mode));

        Assert.IsTrue(ok, detail);
        Assert.IsNotNull(launch);
        Assert.AreEqual(ArchiveService.GatewayLaunchMode, launch!.LaunchMode);
        StringAssert.Contains(launch.Command, "cc.cmd");
        Assert.IsFalse(launch.Command.Contains("--resume", StringComparison.Ordinal));
    }

    private static string WriteTempGatewayScript()
    {
        var script = Path.Combine(Path.GetTempPath(), $"cc-har46-{Guid.NewGuid():N}.cmd");
        File.WriteAllText(script, "@echo off" + Environment.NewLine);
        return script;
    }

    // HAR-46: a blank claude start with no launch mode must use the trusted gateway launcher.
    [TestMethod]
    public void TryBuildRemoteMuxLaunch_BlankClaudeNoMode_DefaultsToGatewayLauncher()
    {
        var service = new ArchiveService(useBundledStore: true);
        var script = WriteTempGatewayScript();
        try
        {
            var ok = service.TryBuildRemoteMuxLaunch(
                "", "claude", out var launch, out var detail, gatewayCliScriptOverride: script);

            Assert.IsTrue(ok, detail);
            Assert.AreEqual(ArchiveService.GatewayLaunchMode, launch!.LaunchMode);
            StringAssert.Contains(launch.Command, "cmd.exe");
            StringAssert.Contains(launch.Command, "/c");
            StringAssert.Contains(launch.Command, Path.GetFileName(script));
            Assert.IsFalse(launch.Command.Contains("claude.exe", StringComparison.OrdinalIgnoreCase));
        }
        finally { File.Delete(script); }
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_ExplicitNativeClaude_StaysNative()
    {
        var service = new ArchiveService(useBundledStore: true);
        var script = WriteTempGatewayScript();
        try
        {
            var ok = service.TryBuildRemoteMuxLaunch(
                "", "claude", out var launch, out var detail,
                launchMode: ArchiveService.NativeLaunchMode,
                multiplexStartCommandFactory: (tool, mode) => service.BuildMultiplexStartCommand(
                    tool, exeOverride: @"C:\Trusted\claude.exe", launchModeOverride: mode),
                gatewayCliScriptOverride: script);

            Assert.IsTrue(ok, detail);
            Assert.AreEqual(ArchiveService.NativeLaunchMode, launch!.LaunchMode);
            StringAssert.Contains(launch.Command, "claude.exe");
            Assert.IsFalse(launch.Command.Contains(Path.GetFileName(script), StringComparison.OrdinalIgnoreCase));
        }
        finally { File.Delete(script); }
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_BlankClaudeGatewayScriptMissing_FallsBackToNative()
    {
        var service = new ArchiveService(useBundledStore: true);
        var missing = Path.Combine(Path.GetTempPath(), $"no-such-cc-{Guid.NewGuid():N}.cmd");

        var ok = service.TryBuildRemoteMuxLaunch(
            "", "claude", out var launch, out var detail,
            multiplexStartCommandFactory: (tool, mode) => service.BuildMultiplexStartCommand(
                tool, exeOverride: @"C:\Trusted\claude.exe", launchModeOverride: mode),
            gatewayCliScriptOverride: missing);

        Assert.IsTrue(ok, detail);
        Assert.AreEqual(ArchiveService.NativeLaunchMode, launch!.LaunchMode);
        StringAssert.Contains(launch.Command, "claude.exe");
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_BlankCodexNoMode_StaysNativeEvenWithGatewayScript()
    {
        var service = new ArchiveService(useBundledStore: true);
        var script = WriteTempGatewayScript();
        try
        {
            var ok = service.TryBuildRemoteMuxLaunch(
                "", "codex", out var launch, out var detail,
                multiplexStartCommandFactory: (tool, mode) => service.BuildMultiplexStartCommand(
                    tool, exeOverride: @"C:\Trusted\codex.exe", launchModeOverride: mode),
                gatewayCliScriptOverride: script);

            Assert.IsTrue(ok, detail);
            Assert.AreEqual(ArchiveService.NativeLaunchMode, launch!.LaunchMode);
            StringAssert.Contains(launch.Command, "codex.exe");
        }
        finally { File.Delete(script); }
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_ResumeKeepsChatsOwnLaunchMode()
    {
        var service = new ArchiveService(useBundledStore: true);
        var script = WriteTempGatewayScript();
        try
        {
            foreach (var (id, mode) in new[] { ("resume-native", ArchiveService.NativeLaunchMode), ("resume-gateway", ArchiveService.GatewayLaunchMode) })
            {
                service.Store.Sessions[id] = new ArchiveSession
                {
                    Id = id, Tool = "claude", LaunchMode = mode,
                    Workspace = Path.GetTempPath(), SourcePath = Path.Combine(Path.GetTempPath(), id + ".jsonl")
                };
                var ok = service.TryBuildRemoteMuxLaunch(
                    id, "claude", out var launch, out var detail,
                    s => "# resume " + s.Id, gatewayCliScriptOverride: script);

                Assert.IsTrue(ok, detail);
                Assert.AreEqual(mode, launch!.LaunchMode, id);
            }
        }
        finally { File.Delete(script); }
    }

    [TestMethod]
    public void TryBuildRemoteMuxLaunch_RejectsUnknownOpaqueSessionId()
    {
        var service = new ArchiveService(useBundledStore: true);
        var session = new ArchiveSession { Id = "wanted-id", Tool = "codex", Workspace = Path.GetTempPath(), SourcePath = Path.Combine(Path.GetTempPath(), "wanted-id.jsonl") };
        service.Store.Sessions[session.Id] = session;

        var ok = service.TryBuildRemoteMuxLaunch(
            "other-id",
            "codex",
            out var launch,
            out var detail,
            _ => "should not be used");

        Assert.IsFalse(ok);
        Assert.IsNull(launch);
        StringAssert.Contains(detail, "not in this app's archive");
    }

    [TestMethod]
    public void RunningSessions_IgnoresCodexAppServerHelper()
    {
        Assert.IsFalse(CodexLocalRetrieval.Core.Remote.RunningSessions.IsLiveAgentProcess(
            "codex.exe",
            @"""C:\Users\Ahmed\AppData\Local\OpenAI\Codex\bin\msix-26.623.9142.0\codex.exe"" app-server --listen stdio://"));

        Assert.IsTrue(CodexLocalRetrieval.Core.Remote.RunningSessions.IsLiveAgentProcess(
            "codex.exe",
            @"""C:\Users\Ahmed\AppData\Local\OpenAI\Codex\bin\codex.exe"" resume --include-non-interactive 019f26ab-7133-7553-8e76-c09eb8ebfa6c"));

        Assert.IsTrue(CodexLocalRetrieval.Core.Remote.RunningSessions.IsLiveAgentProcess(
            "claude.exe",
            @"""C:\Users\Ahmed\.local\bin\claude.exe"" --resume f4413437-fb58-4002-8643-506f3b30cfde"));
    }

    // REGRESSION (real bug, session 3b7b7fbc "Cortex Engine AAA Push"): Claude files a transcript
    // under the DASH-ENCODED launch dir. This session was launched in …\301 (project folder
    // z--…-301) but its recorded workspace was the subdir …\301\graphics. Resuming from the workspace
    // made `claude --resume` look in z--…-301-graphics and fail "No conversation found with session
    // ID". The launch dir must be recovered from the transcript's project folder, not the workspace.
    [TestMethod]
    public void BuildResumeLaunch_Claude_RecoversLaunchDirFromProjectFolder_NotSubdirWorkspace()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resume-" + Guid.NewGuid().ToString("N"));
        var launchDir = Path.Combine(root, "301");
        var subDir = Path.Combine(launchDir, "graphics");   // the recorded (wrong-for-resume) workspace
        Directory.CreateDirectory(subDir);

        static string Encode(string p) =>
            p.TrimEnd('\\', '/').Replace('\\', '-').Replace('/', '-').Replace(':', '-').Replace('.', '-').Replace(' ', '-');
        var projDir = Path.Combine(root, "projects", Encode(launchDir));   // mirrors ~/.claude/projects/<encoded-launch-dir>
        Directory.CreateDirectory(projDir);
        var sourcePath = Path.Combine(projDir, "3b7b7fbc-c196-4129-a86a-8d68460b8ca5.jsonl");
        File.WriteAllText(sourcePath, "{}");

        var session = new ArchiveSession
        {
            Id = "3b7b7fbc-c196-4129-a86a-8d68460b8ca5",
            Tool = "claude",
            Workspace = subDir,
            SourcePath = sourcePath,
        };
        var svc = TempService(out var store);
        try
        {
            var launch = svc.BuildResumeLaunch(session, exeOverride: "claude");
            Assert.AreEqual(launchDir, launch.WorkingDirectory,
                "resume must run from the launch dir (whose encoding == project folder), not the subdir workspace");
            Assert.AreEqual("--resume 3b7b7fbc-c196-4129-a86a-8d68460b8ca5", launch.Arguments);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    private static string WriteClaudeSession(string dir, string fileName, string sessionId, string cwd, string isoTs, string userText)
    {
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, fileName);
        var esc = cwd.Replace("\\", "\\\\");
        File.WriteAllLines(path, new[]
        {
            "{\"type\":\"user\",\"sessionId\":\"" + sessionId + "\",\"cwd\":\"" + esc + "\",\"timestamp\":\"" + isoTs + "\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"" + userText + "\"}]}}",
            "{\"type\":\"assistant\",\"sessionId\":\"" + sessionId + "\",\"cwd\":\"" + esc + "\",\"timestamp\":\"" + isoTs + "\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"on it, here is the plan\"}]}}",
        });
        return path;
    }

    // N1/N2: a Claude source is parsed with the Claude shape and tagged tool=claude.
    [TestMethod]
    public async Task Sync_ParsesClaudeSource_AndTagsTool()
    {
        var claudeDir = Path.Combine(Path.GetTempPath(), "clr-claude-" + Guid.NewGuid().ToString("N"));
        WriteClaudeSession(claudeDir, "cl-1.jsonl", "cl-1", "z:\\proj", "2026-06-10T00:00:00Z", "help me ship the claude feature");
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(claudeDir, "store.json"));
            service.Store.Settings.BundledHistoryAbsorbed = true;
            service.Store.Settings.Sources.Add(new SessionSource { Tool = "claude", Root = claudeDir });

            await service.SyncFromDiskAsync(refreshList: false);

            var s = service.Store.Sessions["cl-1"];
            Assert.AreEqual("claude", s.Tool);
            Assert.AreEqual("z:\\proj", s.Workspace);
            StringAssert.Contains(s.Text, "ship the claude feature");
            Assert.IsFalse(s.ContentLoaded, "a sync must retain metadata, not every transcript payload");
            Assert.IsEmpty(s.Messages, "parsed messages must be released after metadata extraction");

            await service.EnsureContentAsync(s);

            Assert.IsTrue(s.ContentLoaded);
            Assert.IsTrue(s.Messages.Count >= 2, "opening the chat should lazy-load both Claude messages");
        }
        finally { Directory.Delete(claudeDir, true); }
    }

    [TestMethod]
    public async Task EnsureContentAsync_ConcurrentCallersShareOneParse()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-lazy-load-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var source = Path.Combine(dir, "session.jsonl");
        File.WriteAllText(source, "{}");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var parseCount = 0;
        var service = new ArchiveService(
            storePath: Path.Combine(dir, "store.json"),
            useBundledStore: false,
            parseSessionOverride: async (_, _) =>
            {
                Interlocked.Increment(ref parseCount);
                entered.TrySetResult();
                await release.Task;
                return new ArchiveSession
                {
                    MessageCount = 1,
                    Messages = new ObservableCollection<ArchiveMessage>
                    {
                        new() { Id = "one", Role = "assistant", Text = "loaded once" }
                    }
                };
            });
        var session = new ArchiveSession
        {
            Id = "concurrent-load",
            Tool = "codex",
            SourcePath = source,
        };

        try
        {
            var opens = Enumerable.Range(0, 24)
                .Select(_ => Task.Run(() => service.EnsureContentAsync(session)))
                .ToArray();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Task.Delay(100);
            Assert.AreEqual(1, Volatile.Read(ref parseCount), "concurrent opens must share one disk parse");

            release.TrySetResult();
            await Task.WhenAll(opens).WaitAsync(TimeSpan.FromSeconds(5));

            Assert.AreEqual(1, Volatile.Read(ref parseCount));
            Assert.IsTrue(session.ContentLoaded);
            Assert.AreEqual("loaded once", session.Messages.Single().Text);
        }
        finally
        {
            release.TrySetResult();
            Directory.Delete(dir, true);
        }
    }

    [TestMethod]
    public async Task Sync_ParsesLargeClaudeSource_FromTailForDisplay()
    {
        var claudeDir = Path.Combine(Path.GetTempPath(), "clr-claude-tail-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(claudeDir);
        var path = Path.Combine(claudeDir, "cl-tail.jsonl");
        using (var writer = new StreamWriter(path))
        {
            writer.WriteLine("{\"type\":\"user\",\"sessionId\":\"cl-tail\",\"cwd\":\"z:\\\\proj\",\"timestamp\":\"2026-06-16T00:00:00Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"old stale front content\"}]}}");
            for (var i = 0; i < 18020; i++)
            {
                writer.WriteLine("{\"type\":\"assistant\",\"sessionId\":\"cl-tail\",\"cwd\":\"z:\\\\proj\",\"timestamp\":\"2026-06-16T00:00:01Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"filler " + i + "\"}]}}");
            }
            writer.WriteLine("{\"type\":\"user\",\"sessionId\":\"cl-tail\",\"cwd\":\"z:\\\\proj\",\"timestamp\":\"2026-06-28T10:00:00Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"fresh donor-binding tail question\"}]}}");
            writer.WriteLine("{\"type\":\"assistant\",\"sessionId\":\"cl-tail\",\"cwd\":\"z:\\\\proj\",\"timestamp\":\"2026-06-28T10:01:00Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"fresh donor-binding tail answer\"}]}}");
        }

        try
        {
            var service = new ArchiveService(storePath: Path.Combine(claudeDir, "store.json"));
            service.Store.Settings.BundledHistoryAbsorbed = true;
            service.Store.Settings.Sources.Add(new SessionSource { Tool = "claude", Root = claudeDir });

            await service.SyncFromDiskAsync(refreshList: false);

            var s = service.Store.Sessions["cl-tail"];
            StringAssert.Contains(s.Text, "fresh donor-binding tail answer");
            Assert.IsFalse(s.Text.Contains("old stale front content"), "display/search text must come from the live tail, not the stale front cap");
            Assert.AreEqual("2026-06-28T10:01:00Z", s.UpdatedAt);
        }
        finally { Directory.Delete(claudeDir, true); }
    }

    // A compacted rollout opens with the compaction preamble, which is harness text and not a prompt: the
    // chat must be named after the first thing a person actually asked, not after "This session is being
    // continued from a previous conversation". Measured live: 7 codex chats titled exactly that.
    [TestMethod]
    public async Task Scan_CodexCompactionPreambleFirst_IsNotTheChatTitle()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-cx-title-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "rollout-cx-title.jsonl");
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"2026-05-22T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-title\",\"type\":\"session_meta\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-05-22T00:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"" + CompactionPreamble + "\"}}",
            "{\"timestamp\":\"2026-05-22T00:00:02Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Wire the retry budget into the fetch lane\"}}",
        });
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(dir, "store.json"),
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            service.Store.Settings.BundledHistoryAbsorbed = true;

            await service.SyncFromDiskAsync(refreshList: false);

            Assert.AreEqual("Wire the retry budget into the fetch lane", service.Store.Sessions["cx-title"].Title,
                "the preamble is not a title; the first real prompt is");
        }
        finally { Directory.Delete(dir, true); }
    }

    // Titles persist, and a chat nobody writes to again is never re-parsed - so a row that was named by
    // the earlier, unfiltered title rule would stay wrong forever. Loading the store must repair it from
    // the transcript, for either tool.
    [TestMethod]
    public async Task LoadState_RepairsAStoredTitleTakenFromTheCompactionPreamble()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-title-repair-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "rollout-cx-repair.jsonl");
        File.WriteAllLines(path, new[]
        {
            "{\"timestamp\":\"2026-05-22T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-repair\",\"type\":\"session_meta\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-05-22T00:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"" + CompactionPreamble + "\"}}",
            "{\"timestamp\":\"2026-05-22T00:00:02Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Wire the retry budget into the fetch lane\"}}",
        });
        var store = Path.Combine(dir, "store.json");
        try
        {
            var seeded = new ArchiveService(
                storePath: store,
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            seeded.Store.Settings.BundledHistoryAbsorbed = true;
            seeded.Store.Sessions["cx-repair"] = new ArchiveSession
            {
                Id = "cx-repair", Tool = "codex", SourcePath = path, Title = CompactionPreamble
            };
            await seeded.SaveAsync();

            var reloaded = new ArchiveService(
                storePath: store,
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            await reloaded.LoadStoreStateAsync();

            Assert.AreEqual("Wire the retry budget into the fetch lane", reloaded.Store.Sessions["cx-repair"].Title,
                "the stored machine title must be re-derived from the transcript");
        }
        finally { Directory.Delete(dir, true); }
    }

    // Codex records its own thread name in session_index.jsonl, and for a compacted rollout that recorded
    // name IS the compaction preamble. The thread-title merge runs AFTER the load-time title repair, so an
    // unfiltered apply puts the preamble back in the list on every sync (measured live: 7 codex chats, all
    // of them named exactly that, which is why the repair alone kept appearing to fail).
    [TestMethod]
    public async Task Merge_CodexThreadNameThatIsTheCompactionPreamble_DoesNotRenameTheChat()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-cx-threadname-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        File.WriteAllLines(Path.Combine(dir, "rollout-cx-threadname.jsonl"), new[]
        {
            "{\"timestamp\":\"2026-05-22T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-tn\",\"type\":\"session_meta\",\"cwd\":\"z:/proj\"}}",
            "{\"timestamp\":\"2026-05-22T00:00:01Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Wire the retry budget into the fetch lane\"}}",
        });
        File.WriteAllLines(Path.Combine(dir, "session_index.jsonl"), new[]
        {
            "{\"id\":\"cx-tn\",\"thread_name\":\"" + CompactionPreamble + "\",\"updated_at\":\"2026-05-22T00:00:02Z\"}",
        });
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(dir, "store.json"),
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                codexStateDbPath: Path.Combine(dir, "state_5.sqlite"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            service.Store.Settings.BundledHistoryAbsorbed = true;

            await service.SyncFromDiskAsync(refreshList: false);

            Assert.AreEqual("Wire the retry budget into the fetch lane", service.Store.Sessions["cx-tn"].Title,
                "a recorded thread name that is really the compaction preamble must not name the chat");
        }
        finally { Directory.Delete(dir, true); }
    }

    private const string CompactionPreamble =
        "This session is being continued from a previous conversation that ran out of context. "
        + "The summary below covers the earlier portion of the conversation.";

    // N3: a second scan with no file changes parses nothing (incremental skip).
    [TestMethod]
    public async Task Scan_IsIncremental_SkipsUnchangedFiles()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-incr-" + Guid.NewGuid().ToString("N"));
        WriteRollout(dir, "rollout-a.jsonl", "a-1", "2026-06-14T00:00:00Z", "first chat");
        WriteRollout(dir, "rollout-b.jsonl", "b-1", "2026-06-14T00:00:01Z", "second chat");
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(dir, "store.json"),
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            service.Store.Settings.BundledHistoryAbsorbed = true;

            var first = await service.ScanDiskAsync();
            Assert.AreEqual(2, first.Disk.Count, "first scan parses both files");
            await service.MergeScanAsync(first, refreshList: false);

            var second = await service.ScanDiskAsync();
            Assert.AreEqual(0, second.Disk.Count, "second scan must skip unchanged files");
        }
        finally { Directory.Delete(dir, true); }
    }

    // S2: the watcher names the files it saw change, so a refresh scans only those instead of walking
    // every source tree (~16k transcripts on the live box). This pins the narrow scan's correctness:
    // it finds the changed file, it does NOT stamp the files it never looked at, and the merge keeps the
    // file it skipped -- so the next full walk still skips both.
    [TestMethod]
    public async Task ScanPaths_ParsesOnlyTheNamedFiles_AndLeavesOtherStampsAlone()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-scanpaths-" + Guid.NewGuid().ToString("N"));
        var pathA = WriteRollout(dir, "rollout-a.jsonl", "a-1", "2026-06-14T00:00:00Z", "first chat");
        var pathB = WriteRollout(dir, "rollout-b.jsonl", "b-1", "2026-06-14T00:00:01Z", "second chat");
        try
        {
            var service = new ArchiveService(
                storePath: Path.Combine(dir, "store.json"),
                codexAccountsRoot: Path.Combine(dir, "no-accounts"),
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = dir } });
            service.Store.Settings.BundledHistoryAbsorbed = true;

            var first = await service.ScanDiskAsync();
            await service.MergeScanAsync(first, refreshList: false);
            Assert.AreEqual(2, service.Store.Sessions.Count, "both chats are indexed by the full walk");

            // Append to A only, then scan just A the way the watcher's dirty set does.
            File.AppendAllLines(pathA, new[]
            {
                "{\"timestamp\":\"2026-06-14T00:00:02Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"second question\"}}",
            });
            var narrow = await service.ScanPathsAsync(new[] { pathA });
            Assert.AreEqual(1, narrow.Disk.Count, "only the named file is parsed");
            Assert.AreEqual(pathA, narrow.Disk[0].SourcePath, "the named file's session is the one returned");
            Assert.IsTrue(narrow.Stamps.ContainsKey(pathA), "the changed file is stamped");
            Assert.IsFalse(narrow.Stamps.ContainsKey(pathB), "an unnamed file must not be stamped by a narrow scan");

            await service.MergeScanAsync(narrow, refreshList: false);
            Assert.AreEqual(2, service.Store.Sessions.Count, "the narrow scan must not drop the file it did not look at");

            // A path outside every configured root is not ours: skipped, not a crash.
            var outside = Path.Combine(Path.GetTempPath(), "clr-outside-" + Guid.NewGuid().ToString("N") + ".jsonl");
            var ignored = await service.ScanPathsAsync(new[] { outside });
            Assert.AreEqual(0, ignored.Disk.Count, "a path under no configured root is ignored");

            var full = await service.ScanDiskAsync();
            Assert.AreEqual(0, full.Disk.Count, "both files are unchanged after the narrow merge");
        }
        finally { Directory.Delete(dir, true); }
    }

    // L1 correctness (tandem review HIGH): a re-sync refreshes disk content but must NOT wipe the
    // user's organization (pin / archive / rename / review / tags).
    [TestMethod]
    public async Task MergeScan_RefreshesContentButPreservesOrganization()
    {
        var service = new ArchiveService(storePath: Path.Combine(Path.GetTempPath(), "clr-merge-" + Guid.NewGuid().ToString("N") + ".json"));
        var existing = new ArchiveSession { Id = "s1", Title = "old title", Pinned = true, Archived = true, Reviewed = true, CustomTitle = "My renamed chat" };
        existing.Tags.Add("squeezebox");
        service.Store.Sessions["s1"] = existing;

        var fromDisk = new ArchiveSession { Id = "s1", Title = "fresh title from disk" };
        await service.MergeScanAsync(new DiskScan(new List<ArchiveSession> { fromDisk }, new List<ArchiveSession>()), refreshList: false);

        var merged = service.Store.Sessions["s1"];
        Assert.AreEqual("fresh title from disk", merged.Title, "disk content should refresh");
        Assert.IsTrue(merged.Pinned, "pin must survive a re-sync");
        Assert.IsTrue(merged.Archived, "archive must survive a re-sync");
        Assert.IsTrue(merged.Reviewed, "review must survive a re-sync");
        Assert.AreEqual("My renamed chat", merged.CustomTitle, "rename must survive a re-sync");
        Assert.IsTrue(merged.Tags.Contains("squeezebox"), "user tags must survive a re-sync");
    }

    // L1 correctness (tandem review #5): a live rollout with a partial trailing line still indexes,
    // including the good lines above the partial one.
    [TestMethod]
    public async Task IndexRoot_ToleratesPartialTrailingLine()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-partial-" + Guid.NewGuid().ToString("N"));
        var path = WriteRollout(root, "rollout-live.jsonl", "live-1", "2026-06-15T00:00:00Z", "active session");
        File.AppendAllText(path, "\n{\"timestamp\":\"2026-06-15T00:00:05Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_m");
        try
        {
            var service = new ArchiveService(storePath: Path.Combine(root, "store.json"));
            var indexed = await service.IndexRootAsync(root);

            Assert.AreEqual(1, indexed, "the file must still index despite the partial tail line");
            Assert.IsTrue(service.Store.Sessions.ContainsKey("live-1"));
            var session = service.Store.Sessions["live-1"];
            StringAssert.Contains(session.Text, "active session", "metadata from good lines above the partial must survive");
            Assert.IsFalse(session.ContentLoaded);
            Assert.IsEmpty(session.Messages);

            await service.EnsureContentAsync(session);

            Assert.IsTrue(session.ContentLoaded);
            Assert.IsTrue(session.Messages.Count >= 1, "good lines above the partial must survive lazy loading");
        }
        finally { Directory.Delete(root, true); }
    }

    // L5: reading-mode cleanup strips machine-context noise and code, keeps the human text.
    [TestMethod]
    public void ForReading_StripsNoiseKeepsConversation()
    {
        var raw = "# Context from my IDE setup: stuff\n"
                + "<environment_context>os=win</environment_context>\n"
                + "<goal_context>do the thing</goal_context>\n"
                + "Please fix the parser bug.\n\n```cs\nvar x = 1;\n```";

        var cleaned = ArchiveService.ForReading(raw);

        Assert.AreEqual("Please fix the parser bug.", cleaned);
        Assert.IsFalse(cleaned.Contains("environment_context"));
        Assert.IsFalse(cleaned.Contains("var x = 1"));
        Assert.AreEqual("", ArchiveService.ForReading("<environment_context>only noise</environment_context>"));
        // Claude IDE-context tags are stripped too, so titles read like real prompts.
        Assert.AreEqual("Fix the null check in foo.",
            ArchiveService.ForReading("<ide_opened_file>opened foo.cs</ide_opened_file>\nFix the null check in foo."));
    }

    // L3: adding a chat to a project (collection) survives an app restart.
    [TestMethod]
    public async Task AddToCollection_PersistsAcrossReload()
    {
        var store = Path.Combine(Path.GetTempPath(), "clr-coll-" + Guid.NewGuid().ToString("N") + ".json");
        try
        {
            var session = new ArchiveSession { Id = "chat-42", Title = "Resume me later" };
            var writer = new ArchiveService(storePath: store);
            writer.Store.Sessions[session.Id] = session;
            await writer.AddToCollectionAsync(session, "Squeezebox");

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.IsTrue(
                reader.Store.Collections.Values.Any(c => c.Name == "Squeezebox" && c.SessionIds.Contains("chat-42")),
                "collection membership must survive a reload");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Bump (Codex): floats a chat to the top of `codex resume` by writing threads.updated_at_ms = now
    // in state_5.sqlite - no message sent. The picker sorts by updated_at_ms, so this is the lever.
    [TestMethod]
    public void Bump_CodexThread_SetsUpdatedAtMsToNow()
    {
        var dbPath = Path.Combine(Path.GetTempPath(), "clr-bumpdb-" + Guid.NewGuid().ToString("N") + ".sqlite");
        const string id = "019f0d3e-aaaa-bbbb-cccc-deadbeef0001";
        const string other = "019f0000-0000-0000-0000-000000000099";
        try
        {
            using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath }.ToString()))
            {
                conn.Open();
                using var create = conn.CreateCommand();
                create.CommandText = "create table threads (id text primary key, updated_at_ms integer, updated_at integer);" +
                                     "insert into threads values ('" + id + "', 1000, 1);" +
                                     "insert into threads values ('" + other + "', 2000, 2);";
                create.ExecuteNonQuery();
            }

            const long nowMs = 1782639989248;
            var changed = ArchiveService.BumpCodexThreadUpdatedAt(dbPath, new[] { id }, nowMs);
            Assert.AreEqual(1, changed, "exactly the one matching thread is bumped");

            using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly }.ToString()))
            {
                conn.Open();
                using var read = conn.CreateCommand();
                read.CommandText = "select updated_at_ms, updated_at from threads where id = $id";
                read.Parameters.AddWithValue("$id", id);
                using var r = read.ExecuteReader();
                Assert.IsTrue(r.Read());
                Assert.AreEqual(nowMs, r.GetInt64(0), "updated_at_ms is set to now (millis)");
                Assert.AreEqual(nowMs / 1000, r.GetInt64(1), "updated_at is set to now (seconds)");

                using var read2 = conn.CreateCommand();
                read2.CommandText = "select updated_at_ms from threads where id = '" + other + "'";
                Assert.AreEqual(2000L, (long)read2.ExecuteScalar()!, "the sibling thread is untouched");
            }
        }
        finally { SqliteConnection.ClearAllPools(); if (File.Exists(dbPath)) File.Delete(dbPath); }
    }

    // Bump (Codex): an unknown id changes nothing - never bumps a different chat.
    [TestMethod]
    public void Bump_CodexThread_UnknownId_ChangesNothing()
    {
        var dbPath = Path.Combine(Path.GetTempPath(), "clr-bumpdb-" + Guid.NewGuid().ToString("N") + ".sqlite");
        try
        {
            using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath }.ToString()))
            {
                conn.Open();
                using var create = conn.CreateCommand();
                create.CommandText = "create table threads (id text primary key, updated_at_ms integer, updated_at integer);" +
                                     "insert into threads values ('real', 1000, 1);";
                create.ExecuteNonQuery();
            }
            var changed = ArchiveService.BumpCodexThreadUpdatedAt(dbPath, new[] { "does-not-exist" }, 9999);
            Assert.AreEqual(0, changed, "no thread matched, nothing bumped");
        }
        finally { SqliteConnection.ClearAllPools(); if (File.Exists(dbPath)) File.Delete(dbPath); }
    }

    // Bump (Claude): floats a chat in Claude's recent list by touching the transcript file mtime
    // (the picker sorts transcripts by mtime), and floats it in this app's list too.
    [TestMethod]
    public async Task Bump_ClaudeSession_TouchesTranscriptMtimeAndOurOrder()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-bumpclaude-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "session.jsonl");
        File.WriteAllText(transcript, "{}");
        var oldStamp = DateTime.UtcNow.AddHours(-5);
        File.SetLastWriteTimeUtc(transcript, oldStamp);

        var svc = TempService(out var store);
        try
        {
            var session = new ArchiveSession { Id = "claude-1", Tool = "claude", SourcePath = transcript, UpdatedAt = "2020-01-01T00:00:00.0000000Z" };
            svc.Store.Sessions[session.Id] = session;

            var (native, recovered) = await svc.BumpSessionAsync(session);

            Assert.IsTrue(native, "the transcript file existed, so the native mtime was touched");
            Assert.IsFalse(recovered, "a plain transcript has no SDK entrypoint, so nothing was recovered");
            Assert.IsTrue(File.GetLastWriteTimeUtc(transcript) > oldStamp.AddHours(1), "transcript mtime moved to ~now");
            Assert.IsTrue(DateTime.Parse(session.UpdatedAt, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal) > DateTime.UtcNow.AddMinutes(-5), "our list order is bumped too");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    // ★ Recover (Claude): a chat created by the Agent SDK carries entrypoint "sdk-cli", which claude.exe
    // filters OUT of `claude --resume` (function BTs). Bumping mtime alone is invisible for such a chat.
    // The bump must REWRITE the entrypoint to "cli" so the fallen-away chat re-appears. Regression guard.
    [TestMethod]
    public async Task Bump_ClaudeSdkSession_RewritesEntrypointSoItResurfaces()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-recover-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "sdk-session.jsonl");
        // Line 1 is a summary/meta line with NO entrypoint (as real continued sessions start), so the
        // detector must scan past it into the head — not just check line 1. Lines 2-3 carry sdk-cli.
        File.WriteAllText(transcript,
            "{\"type\":\"summary\",\"summary\":\"prior\",\"leafUuid\":\"x\"}\n" +
            "{\"type\":\"user\",\"entrypoint\":\"sdk-cli\",\"message\":{\"content\":\"hi\"}}\n" +
            "{\"type\":\"assistant\",\"entrypoint\":\"sdk-cli\",\"aiTitle\":\"My chat\"}\n");

        var svc = TempService(out var store);
        try
        {
            Assert.IsTrue(ArchiveService.IsHiddenClaudeEntrypoint(transcript), "an sdk-cli transcript is hidden from the picker");

            var session = new ArchiveSession { Id = "claude-sdk-1", Tool = "claude", SourcePath = transcript, UpdatedAt = "2020-01-01T00:00:00.0000000Z" };
            svc.Store.Sessions[session.Id] = session;

            var (native, recovered) = await svc.BumpSessionAsync(session);

            Assert.IsTrue(native, "transcript existed → mtime bumped");
            Assert.IsTrue(recovered, "the sdk-cli entrypoint was rewritten so the chat resurfaces");
            var text = File.ReadAllText(transcript);
            Assert.IsFalse(text.Contains("sdk-cli"), "no sdk-cli entrypoint remains");
            Assert.IsTrue(text.Contains("\"entrypoint\":\"cli\""), "entrypoint rewritten to the interactive value");
            Assert.IsTrue(text.Contains("\"aiTitle\":\"My chat\""), "the rest of the transcript is preserved");
            Assert.IsFalse(ArchiveService.IsHiddenClaudeEntrypoint(transcript), "after recovery the chat is no longer hidden");

            // Idempotent: a second bump of an already-visible chat doesn't report another recovery.
            var (_, recovered2) = await svc.BumpSessionAsync(session);
            Assert.IsFalse(recovered2, "already-visible chat needs no further recovery");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    // ★ SAFETY: the app must NEVER rewrite the transcript of a LIVE agent — that is exactly what silently
    // destroyed whole conversations (delete+replace a file a running claude was still appending to).
    // Regression guard: with sessionMayBeLive=true, recovery is a strict no-op and the file is untouched.
    [TestMethod]
    public void RecoverClaudeEntrypoint_RefusesToRewriteALiveSession()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-live-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "live.jsonl");
        var original =
            "{\"type\":\"summary\",\"summary\":\"prior\"}\n" +
            "{\"type\":\"user\",\"entrypoint\":\"sdk-cli\",\"message\":{\"content\":\"hi\"}}\n";
        File.WriteAllText(transcript, original);
        try
        {
            var rewrote = ArchiveService.RecoverClaudeEntrypoint(transcript, sessionMayBeLive: true, backupDir: null);
            Assert.IsFalse(rewrote, "a live session's transcript must not be rewritten");
            Assert.AreEqual(original, File.ReadAllText(transcript), "the live transcript is byte-for-byte untouched");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    // ★ SAFETY: when we DO rewrite an idle session's transcript, keep a restorable backup of the original
    // first, so any rewrite is reversible. Regression guard for the "make a copy so it isn't destructive".
    [TestMethod]
    public void RecoverClaudeEntrypoint_KeepsRestorableBackupBeforeRewrite()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-bak-" + Guid.NewGuid().ToString("N"));
        var backupDir = Path.Combine(dir, "transcript-backups");
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "idle.jsonl");
        var original =
            "{\"type\":\"summary\",\"summary\":\"prior\"}\n" +
            "{\"type\":\"user\",\"entrypoint\":\"sdk-cli\",\"message\":{\"content\":\"hi\"}}\n";
        File.WriteAllText(transcript, original);
        try
        {
            var rewrote = ArchiveService.RecoverClaudeEntrypoint(transcript, sessionMayBeLive: false, backupDir: backupDir);
            Assert.IsTrue(rewrote, "an idle sdk-cli transcript is recovered");
            Assert.IsFalse(File.ReadAllText(transcript).Contains("sdk-cli"), "entrypoint rewritten to cli");

            var backups = Directory.GetFiles(backupDir, "*.bak.jsonl");
            Assert.AreEqual(1, backups.Length, "exactly one restorable backup was written");
            Assert.AreEqual(original, File.ReadAllText(backups[0]), "the backup holds the ORIGINAL (restorable) transcript");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [TestMethod]
    public void RecoverClaudeEntrypoint_StreamsOversizedLinesAndChunkBoundaryMatches()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-entrypoint-stream-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "oversized.jsonl");
        var prefix = new string('x', (64 * 1024) - 10);
        var suffix = new string('y', 600_000);
        var original = prefix + "\"entrypoint\":\"sdk-cli\"" + suffix;
        File.WriteAllText(transcript, original);

        try
        {
            var rewrote = ArchiveService.RecoverClaudeEntrypoint(transcript);
            var recovered = File.ReadAllText(transcript);

            Assert.IsTrue(rewrote);
            Assert.IsFalse(recovered.Contains("sdk-cli", StringComparison.Ordinal));
            Assert.IsTrue(recovered.Contains("\"entrypoint\":\"cli\"", StringComparison.Ordinal));
            Assert.IsTrue(recovered.StartsWith(prefix, StringComparison.Ordinal));
            Assert.IsTrue(recovered.EndsWith(suffix, StringComparison.Ordinal));
            Assert.IsFalse(recovered.EndsWith("\n", StringComparison.Ordinal), "streaming recovery must preserve EOF shape");
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    // ★ Tab↔chat binding must never confuse two tabs onto the same chat, even when several fresh agents
    // start near-simultaneously in the same folder. Greedy best-match: each tab and each chat used once,
    // explicit --resume ids (delta -1) win first, and a contested fresh chat goes to the closest start-time.
    [TestMethod]
    public void AssignTabChats_NeverBindsTwoTabsToTheSameChat()
    {
        // tab A and tab B both correlate to fresh chat "X" (B is a closer time match); tab A also has a
        // weaker match to "Y"; tab C resumed "Z" explicitly (certain).
        var proposals = new List<(string tab, string id, string tool, double delta)>
        {
            ("A", "X", "claude", 4.0),
            ("A", "Y", "claude", 30.0),
            ("B", "X", "claude", 1.0),   // closer to X than A
            ("C", "Z", "codex",  -1.0),  // explicit resume id → certain
        };
        var winners = ArchiveService.AssignTabChats(proposals).ToList();

        var byTab = winners.ToDictionary(w => w.tab, w => w.id);
        Assert.AreEqual("Z", byTab["C"], "explicit resume id binds with certainty");
        Assert.AreEqual("X", byTab["B"], "the closer start-time match wins the contested fresh chat X");
        Assert.AreEqual("Y", byTab["A"], "the loser falls back to its own next-best chat, not X");

        var ids = winners.Select(w => w.id).ToList();
        Assert.AreEqual(ids.Count, ids.Distinct().Count(), "no chat id is bound to two tabs");
        var tabs = winners.Select(w => w.tab).ToList();
        Assert.AreEqual(tabs.Count, tabs.Distinct().Count(), "no tab is bound to two chats");
    }

    // ★ Codex bump: `codex resume` orders the rollout FILES by mtime (NOT threads.updated_at_ms — verified
    // by driving the real picker), so the bump MUST touch the rollout file. Regression guard for the fix.
    [TestMethod]
    public async Task Bump_CodexSession_TouchesRolloutFileMtime()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-bumpcodex-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var rollout = Path.Combine(dir, "rollout-2026-01-01T00-00-00-codex-1.jsonl");
        File.WriteAllText(rollout, "{}");
        var oldStamp = DateTime.UtcNow.AddHours(-5);
        File.SetLastWriteTimeUtc(rollout, oldStamp);

        var svc = TempService(out var store);
        try
        {
            var session = new ArchiveSession { Id = "codex-1", Tool = "codex", SourcePath = rollout, UpdatedAt = "2020-01-01T00:00:00.0000000Z" };
            svc.Store.Sessions[session.Id] = session;

            var (native, _) = await svc.BumpSessionAsync(session);

            Assert.IsTrue(native, "the rollout file existed, so its mtime was touched");
            Assert.IsTrue(File.GetLastWriteTimeUtc(rollout) > oldStamp.AddHours(1), "rollout mtime moved to ~now — that's what codex resume actually sorts by");
            Assert.IsTrue(DateTime.Parse(session.UpdatedAt, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal) > DateTime.UtcNow.AddMinutes(-5), "our list order bumped too");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            if (File.Exists(store)) File.Delete(store);
        }
    }

    // Native rename (Claude): writes a `custom-title` record to the transcript (the first title Claude's
    // resume picker reads) and updates the in-app native Title. App-only CustomTitle is untouched.
    [TestMethod]
    public async Task RenameNative_ClaudeSession_AppendsCustomTitleAndUpdatesTitle()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-rn-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "session.jsonl");
        File.WriteAllText(transcript, "{\"type\":\"user\",\"entrypoint\":\"cli\",\"message\":{\"content\":\"hi\"}}\n");
        var svc = TempService(out var store);
        try
        {
            var session = new ArchiveSession { Id = "claude-rn-1", Tool = "claude", SourcePath = transcript, Title = "old native", CustomTitle = "app name" };
            svc.Store.Sessions[session.Id] = session;

            var previousSources = CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride;
            string? status;
            try
            {
                CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride = new(
                    Scan: () => (true, new List<ArchiveService.RunningSessionInfo>(), ""),
                    ClaudeRegistry: _ => (true, new Dictionary<string, int>(), new HashSet<int>(), ""),
                    OpenTranscripts: _ => (true, new Dictionary<string, int>(), new HashSet<int>(), ""));
                status = await svc.RenameNativeAsync(session, "Renamed In Claude");
            }
            finally
            {
                CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride = previousSources;
                CodexLocalRetrieval.Core.Remote.RunningSessions.InvalidateScanCache();
            }

            var text = File.ReadAllText(transcript);
            Assert.IsTrue(text.Contains("\"type\":\"custom-title\""), "a custom-title record was appended");
            Assert.IsTrue(text.Contains("\"customTitle\":\"Renamed In Claude\""), "the new title is in the record");
            Assert.AreEqual("Renamed In Claude", session.Title, "the in-app native Title is updated");
            Assert.AreEqual("app name", session.CustomTitle, "the app-only CustomTitle is NOT touched by a native rename");
            Assert.IsTrue((status ?? "").Contains("Claude", StringComparison.OrdinalIgnoreCase), "status mentions Claude");
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); if (File.Exists(store)) File.Delete(store); }
    }

    // A chat renamed while it was still running keeps that name even after the session writes far more
    // output. The name lives in a custom-title record, and only the file TAIL used to be searched for one,
    // so once a live session had appended past that window the next re-parse found no name at all and
    // reverted the row to the pre-rename title. Seen live: a vet landed with its phrase and its tier but
    // the list kept showing the chat's old name.
    [TestMethod]
    public async Task ParseClaude_KeepsANameBuriedFarFromTheTail()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-buried-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var transcript = Path.Combine(root, "buried-name.jsonl");
            var text = new StringBuilder();
            text.Append("{\"type\":\"user\",\"sessionId\":\"buried-name\",\"cwd\":\"C:/work\",\"timestamp\":\"2026-08-01T00:00:00Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"start the work\"}]}}\n");
            text.Append("{\"type\":\"custom-title\",\"sessionId\":\"buried-name\",\"customTitle\":\"A name of its own\"}\n");
            // The session runs on and buries its own rename well past the tail window.
            for (var i = 0; i < 400; i++)
                text.Append("{\"type\":\"assistant\",\"sessionId\":\"buried-name\",\"timestamp\":\"2026-08-01T00:00:01Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"" + new string('x', 600) + "\"}]}}\n");
            File.WriteAllText(transcript, text.ToString());
            Assert.IsTrue(new FileInfo(transcript).Length > 200_000,
                "the fixture must bury the rename further from the tail than the tail window reaches");

            var service = new ArchiveService(storePath: Path.Combine(root, "app-store.json"), enableTranscriptSearchIndex: false);
            await service.IndexRootAsync(root);

            Assert.AreEqual("A name of its own", service.Store.Sessions["buried-name"].Title,
                "the chat's own name outlives the output written after it");
        }
        finally { Directory.Delete(root, true); }
    }

    // RenameNativeById (the remote/web path): a running session not in the archive still renames by id —
    // here, an indexed session is found and renamed in place.
    [TestMethod]
    public async Task RenameNativeById_IndexedClaude_RenamesInPlace()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-rnid-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var transcript = Path.Combine(dir, "x.jsonl");
        File.WriteAllText(transcript, "{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}\n");
        var svc = TempService(out var store);
        try
        {
            var session = new ArchiveSession { Id = "rnid-1", Tool = "claude", SourcePath = transcript, Title = "before" };
            svc.Store.Sessions[session.Id] = session;

            var previousSources = CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride;
            string? status;
            try
            {
                CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride = new(
                    Scan: () => (true, new List<ArchiveService.RunningSessionInfo>(), ""),
                    ClaudeRegistry: _ => (true, new Dictionary<string, int>(), new HashSet<int>(), ""),
                    OpenTranscripts: _ => (true, new Dictionary<string, int>(), new HashSet<int>(), ""));
                status = await svc.RenameNativeByIdAsync("claude", "rnid-1", "After Remote");
            }
            finally
            {
                CodexLocalRetrieval.Core.Remote.RunningSessions.ScanSourceOverride = previousSources;
                CodexLocalRetrieval.Core.Remote.RunningSessions.InvalidateScanCache();
            }

            Assert.AreEqual("After Remote", session.Title);
            Assert.IsTrue(File.ReadAllText(transcript).Contains("\"customTitle\":\"After Remote\""));
            Assert.IsFalse((status ?? "failed").Contains("failed", StringComparison.OrdinalIgnoreCase));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task RenameNativeById_MissingArgs_ReturnsNeedsHint()
    {
        var svc = TempService(out var store);
        try
        {
            var s1 = await svc.RenameNativeByIdAsync("claude", "", "title");
            var s2 = await svc.RenameNativeByIdAsync("claude", "id", "");
            Assert.IsTrue((s1 ?? "").Contains("needs", StringComparison.OrdinalIgnoreCase));
            Assert.IsTrue((s2 ?? "").Contains("needs", StringComparison.OrdinalIgnoreCase));
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // ★ CLAUDE (the real path): the new chat is identified by the transcript that APPEARS in the cwd's
    // project folder after launch (folder-diff vs the KnownIds snapshot) — robust even when the cwd is the
    // shared 301 root and regardless of how Workspace parses. Uses the real ~/.claude/projects with a
    // unique temp cwd (no collision) and cleans up.
    [TestMethod]
    public async Task PendingNewChat_Claude_FilesNewTranscriptByFolderDiff()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clrpend" + Guid.NewGuid().ToString("N").Substring(0, 12));
        var encoded = System.Text.RegularExpressions.Regex.Replace(cwd.TrimEnd('\\', '/'), @"[\\/:.\s]", "-");
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects", encoded);
        var svc = TempService(out var store);
        try
        {
            Directory.CreateDirectory(folder);   // empty at queue time
            var col = await svc.CreateCollectionAsync("FolderDiff Proj");
            await svc.QueuePendingNewChatAsync("claude", cwd, col.Id);
            Assert.AreEqual(0, svc.Store.PendingNewChats[0].KnownIds.Count, "no transcripts existed at launch");

            var newId = Guid.NewGuid().ToString();   // a new chat appears in the folder
            File.WriteAllText(Path.Combine(folder, newId + ".jsonl"), "{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}\n");

            var filed = await svc.ReconcilePendingNewChatsAsync();
            Assert.IsTrue(filed, "reconcile filed the new transcript");
            Assert.IsTrue(svc.Store.Collections[col.Id].SessionIds.Contains(newId), "the NEW transcript id was filed into the collection");
            Assert.AreEqual(0, svc.Store.PendingNewChats.Count, "pending consumed");
        }
        finally { try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } catch { } if (File.Exists(store)) File.Delete(store); }
    }

    // A transcript that ALREADY existed at launch (in the snapshot) is NOT filed — only a genuinely new one.
    [TestMethod]
    public async Task PendingNewChat_Claude_IgnoresPreExistingTranscripts()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clrpend" + Guid.NewGuid().ToString("N").Substring(0, 12));
        var encoded = System.Text.RegularExpressions.Regex.Replace(cwd.TrimEnd('\\', '/'), @"[\\/:.\s]", "-");
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects", encoded);
        var svc = TempService(out var store);
        try
        {
            Directory.CreateDirectory(folder);
            var oldId = Guid.NewGuid().ToString();   // a transcript that exists BEFORE the start
            File.WriteAllText(Path.Combine(folder, oldId + ".jsonl"), "{}\n");
            var col = await svc.CreateCollectionAsync("Proj");
            await svc.QueuePendingNewChatAsync("claude", cwd, col.Id);
            Assert.AreEqual(1, svc.Store.PendingNewChats[0].KnownIds.Count, "the pre-existing transcript is in the snapshot");

            var filed = await svc.ReconcilePendingNewChatsAsync();
            Assert.IsFalse(filed, "nothing new appeared -> nothing filed");
            Assert.IsFalse(svc.Store.Collections[col.Id].SessionIds.Contains(oldId), "the pre-existing chat is NOT filed");
            Assert.AreEqual(1, svc.Store.PendingNewChats.Count, "pending keeps waiting");
        }
        finally { try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } catch { } if (File.Exists(store)) File.Delete(store); }
    }

    // CODEX path (no per-cwd folder): matched by tool + normalized workspace, created after launch.
    [TestMethod]
    public async Task PendingNewChat_Codex_FilesByCwdOnIndex()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clr-cwd-" + Guid.NewGuid().ToString("N"));
        var svc = TempService(out var store);
        try
        {
            var col = await svc.CreateCollectionAsync("Codex Proj");
            await svc.QueuePendingNewChatAsync("codex", cwd, col.Id, "Named before launch", "orchid");
            var fresh = new ArchiveSession { Id = "cx-1", Tool = "codex", Workspace = cwd, CreatedAt = DateTime.UtcNow.ToString("O") };
            await svc.MergeScanAsync(new DiskScan(new List<ArchiveSession> { fresh }, new List<ArchiveSession>()), refreshList: false);

            Assert.IsTrue(svc.Store.Collections[col.Id].SessionIds.Contains("cx-1"), "codex new chat filed by cwd");
            Assert.AreEqual("Named before launch", svc.Store.Sessions["cx-1"].CustomTitle);
            CollectionAssert.AreEqual(new[] { "orchid" }, svc.Store.Sessions["cx-1"].SpecialPhrases.ToArray());
            Assert.AreEqual(0, svc.Store.PendingNewChats.Count, "pending consumed");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // A codex pending must NOT grab a session in a different folder.
    [TestMethod]
    public async Task PendingNewChat_Codex_DoesNotFileOtherFolder()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clr-cwd-" + Guid.NewGuid().ToString("N"));
        var other = Path.Combine(Path.GetTempPath(), "clr-other-" + Guid.NewGuid().ToString("N"));
        var svc = TempService(out var store);
        try
        {
            var col = await svc.CreateCollectionAsync("Proj");
            await svc.QueuePendingNewChatAsync("codex", cwd, col.Id);
            var elsewhere = new ArchiveSession { Id = "else-1", Tool = "codex", Workspace = other, CreatedAt = DateTime.UtcNow.ToString("O") };
            await svc.MergeScanAsync(new DiskScan(new List<ArchiveSession> { elsewhere }, new List<ArchiveSession>()), refreshList: false);

            Assert.IsFalse(svc.Store.Collections[col.Id].SessionIds.Contains("else-1"), "a session in another folder is not filed");
            Assert.AreEqual(1, svc.Store.PendingNewChats.Count, "the pending intent keeps waiting");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_SaveReload_PreservesIntent()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clr-pending-" + Guid.NewGuid().ToString("N"));
        var svc = TempService(out var store);
        try
        {
            var col = await svc.CreateCollectionAsync("Persist Me");
            await svc.QueuePendingNewChatAsync("codex", cwd, col.Id);

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();

            Assert.AreEqual(1, reader.Store.PendingNewChats.Count, "pending start-chat intents must survive SaveAsync");
            Assert.AreEqual("codex", reader.Store.PendingNewChats[0].Tool);
            Assert.AreEqual(cwd, reader.Store.PendingNewChats[0].Cwd);
            Assert.AreEqual(col.Id, reader.Store.PendingNewChats[0].CollectionId);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_GatewayMode_PersistsAndAppliesToDiscoveredSession()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clr-gateway-pending-" + Guid.NewGuid().ToString("N"));
        var svc = TempService(out var store);
        try
        {
            await svc.QueuePendingNewChatAsync(
                "codex",
                cwd,
                launchMode: ArchiveService.GatewayLaunchMode);

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.AreEqual(ArchiveService.GatewayLaunchMode, reader.Store.PendingNewChats[0].LaunchMode);

            var fresh = new ArchiveSession
            {
                Id = "gateway-fresh",
                Tool = "codex",
                Workspace = cwd,
                CreatedAt = DateTime.UtcNow.ToString("O")
            };
            await reader.MergeScanAsync(
                new DiskScan(new List<ArchiveSession> { fresh }, new List<ArchiveSession>()),
                refreshList: false);

            Assert.AreEqual(
                ArchiveService.GatewayLaunchMode,
                reader.Store.Sessions["gateway-fresh"].LaunchMode);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_GatewayHandoff_LinksFreshClaudeSessionToCodexSource()
    {
        var cwd = Path.Combine(Path.GetTempPath(), "clr-handoff-" + Guid.NewGuid().ToString("N").Substring(0, 12));
        var encoded = System.Text.RegularExpressions.Regex.Replace(cwd.TrimEnd('\\', '/'), @"[\\/:.\s]", "-");
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects", encoded);
        var svc = TempService(out var store);
        try
        {
            Directory.CreateDirectory(folder);
            const string sourceId = "codex-source";
            await svc.QueuePendingNewChatAsync(
                "claude",
                cwd,
                customTitle: "Gateway handoff: Original Codex",
                launchMode: ArchiveService.GatewayLaunchMode,
                handoffFromId: sourceId);

            var newId = Guid.NewGuid().ToString();
            File.WriteAllText(Path.Combine(folder, newId + ".jsonl"), "{}\n");
            var fresh = new ArchiveSession
            {
                Id = newId,
                Tool = "claude",
                Workspace = cwd,
                CreatedAt = DateTime.UtcNow.ToString("O")
            };

            await svc.MergeScanAsync(
                new DiskScan(new List<ArchiveSession> { fresh }, new List<ArchiveSession>()),
                refreshList: false);

            var linked = svc.Store.Sessions[newId];
            Assert.AreEqual("Gateway handoff: Original Codex", linked.CustomTitle);
            Assert.AreEqual(sourceId, linked.HandoffFromId);
            Assert.AreEqual(ArchiveService.GatewayLaunchMode, linked.LaunchMode);
            Assert.AreEqual(0, svc.Store.PendingNewChats.Count);
        }
        finally
        {
            try { if (Directory.Exists(folder)) Directory.Delete(folder, true); } catch { }
            if (File.Exists(store)) File.Delete(store);
        }
    }

    [TestMethod]
    public void BuildStartLaunch_Shell_OpensPlainTerminalInCwd()
    {
        var svc = TempService(out var store);
        try
        {
            var cwd = Path.GetTempPath();
            var launch = svc.BuildStartLaunch("shell", cwd);
            Assert.AreEqual("cmd.exe", launch.Exe);
            Assert.AreEqual("", launch.DisplayCommand, "a shell has no agent command");
            Assert.AreEqual(cwd.TrimEnd('\\'), launch.WorkingDirectory.TrimEnd('\\'));
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_SaveReload_PreservesNameAndPhraseWithoutCollection()
    {
        var svc = TempService(out var store);
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "metadata-" + Guid.NewGuid().ToString("N"));
            await svc.QueuePendingNewChatAsync("codex", cwd, customTitle: "  Deliberate chat  ", specialPhrase: "orchid");

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.AreEqual(1, reader.Store.PendingNewChats.Count);
            Assert.AreEqual("", reader.Store.PendingNewChats[0].CollectionId);
            Assert.AreEqual("Deliberate chat", reader.Store.PendingNewChats[0].CustomTitle);
            Assert.AreEqual("orchid", reader.Store.PendingNewChats[0].SpecialPhrase);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_SecondIntentSupersedesUnresolvedIntent()
    {
        var svc = TempService(out var store);
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "one-at-a-time-" + Guid.NewGuid().ToString("N"));
            await svc.QueuePendingNewChatAsync("codex", cwd, customTitle: "First");

            var secondId = await svc.QueuePendingNewChatAsync("codex", cwd.ToUpperInvariant(), customTitle: "Second");
            Assert.AreEqual(1, svc.Store.PendingNewChats.Count);
            Assert.AreEqual(secondId, svc.Store.PendingNewChats[0].IntentId);
            Assert.AreEqual("Second", svc.Store.PendingNewChats[0].CustomTitle);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_CancelByIntentLeavesOtherToolIntent()
    {
        var svc = TempService(out var store);
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "intent-cancel-" + Guid.NewGuid().ToString("N"));
            var codexIntent = await svc.QueuePendingNewChatAsync("codex", cwd, customTitle: "Codex");
            var claudeIntent = await svc.QueuePendingNewChatAsync("claude", cwd, customTitle: "Claude");

            await svc.CancelPendingNewChatAsync(codexIntent);

            Assert.AreEqual(1, svc.Store.PendingNewChats.Count);
            Assert.AreEqual(claudeIntent, svc.Store.PendingNewChats[0].IntentId);
            Assert.AreEqual("claude", svc.Store.PendingNewChats[0].Tool);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public async Task PendingNewChat_MalformedTimestampDoesNotBindOrThrow()
    {
        var svc = TempService(out var store);
        try
        {
            var cwd = Path.Combine(Path.GetTempPath(), "bad-time-" + Guid.NewGuid().ToString("N"));
            await svc.QueuePendingNewChatAsync("codex", cwd, customTitle: "Must not apply");
            svc.Store.PendingNewChats[0].CreatedAt = "not-a-time";
            var fresh = new ArchiveSession { Id = "candidate", Tool = "codex", Workspace = cwd, CreatedAt = DateTime.UtcNow.ToString("O") };

            await svc.MergeScanAsync(new DiskScan(new List<ArchiveSession> { fresh }, new List<ArchiveSession>()), refreshList: false);

            Assert.AreEqual(1, svc.Store.PendingNewChats.Count);
            Assert.AreEqual("", svc.Store.Sessions["candidate"].CustomTitle);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public void BuildStartLaunch_RefusesResumeInConfiguredLaunchArgs()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Settings.CodexLaunchArgs = @"resume ""smuggled-id""";

            var launch = svc.BuildStartLaunch("codex", Path.GetTempPath());

            Assert.AreEqual("", launch.Exe);
            StringAssert.Contains(launch.DisplayCommand, "must not contain a resume");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    private static ArchiveService TempService(out string store)
    {
        store = Path.Combine(Path.GetTempPath(), "clr-agent-" + Guid.NewGuid().ToString("N") + ".json");
        return new ArchiveService(storePath: store);
    }

    // The control panel can create an empty collection (no chat needed); creating the same name
    // twice (by slug) returns the existing one so a later agent self-file lands in the same place.
    [TestMethod]
    public async Task CreateCollection_MakesEmptyAndDedupesBySlug()
    {
        var svc = TempService(out var store);
        try
        {
            var a = await svc.CreateCollectionAsync("Renderer Work");
            Assert.IsTrue(svc.Store.Collections.ContainsKey(a.Id), "the empty collection exists");
            Assert.AreEqual(0, a.SessionIds.Count, "it starts with no chats");

            // Same display name (same slug) -> same collection, not a duplicate.
            var b = await svc.CreateCollectionAsync("renderer work");
            Assert.AreEqual(a.Id, b.Id, "same slug returns the same collection");
            Assert.AreEqual(1, svc.Store.Collections.Count, "no duplicate collection is created");

            // An agent self-filing into the same name lands in that collection.
            svc.Store.Sessions["s1"] = new ArchiveSession { Id = "s1" };
            await svc.AddToCollectionAsync(svc.Store.Sessions["s1"], "Renderer Work");
            Assert.AreEqual(1, svc.Store.Collections.Count, "still one collection");
            Assert.IsTrue(svc.Store.Collections[a.Id].SessionIds.Contains("s1"), "the chat joins the existing collection");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // "self" must resolve to the chat that's LIVE (its transcript was just written), not the chat
    // with the newest in-transcript timestamp - that mismatch filed a random sibling before.
    [TestMethod]
    public void ResolveSelf_PicksMostRecentlyWrittenTranscript_NotNewestTimestamp()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-resolve-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var live = Path.Combine(root, "live.jsonl");
        var old = Path.Combine(root, "old.jsonl");
        File.WriteAllText(live, "{}");
        File.WriteAllText(old, "{}");
        File.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddHours(-3));   // sibling's file is old on disk...
        File.SetLastWriteTimeUtc(live, DateTime.UtcNow);              // ...the live chat is being written now

        var svc = TempService(out var store);
        try
        {
            const string ws = @"C:\proj\app";
            // The live chat has a STALE parsed timestamp; the sibling has a NEWER one. Old code picked the sibling.
            svc.Store.Sessions["live"] = new ArchiveSession { Id = "live", Workspace = ws, SourcePath = live, Tool = "claude", UpdatedAt = "2026-01-01T00:00:00Z" };
            svc.Store.Sessions["old"] = new ArchiveSession { Id = "old", Workspace = ws, SourcePath = old, Tool = "claude", UpdatedAt = "2026-06-27T00:00:00Z" };

            var target = svc.ResolveTargetSession(new AgentCommand { op = "addToCollection", project = "X", target = "self", tool = "claude", cwd = ws });

            Assert.IsNotNull(target);
            Assert.AreEqual("live", target!.Id, "resolves to the freshly-written transcript, not the newest timestamp");
        }
        finally
        {
            if (File.Exists(store)) File.Delete(store);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    // Deleting a project removes only the grouping; the chats stay in the archive.
    [TestMethod]
    public async Task RemoveCollection_DropsGroupingKeepsChats()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s1"] = new ArchiveSession { Id = "s1" };
            await svc.AddToCollectionAsync(svc.Store.Sessions["s1"], "Temp");
            var id = svc.Store.Collections.Keys.First();

            await svc.RemoveCollectionAsync(id);

            Assert.IsFalse(svc.Store.Collections.ContainsKey(id), "the collection is removed");
            Assert.IsTrue(svc.Store.Sessions.ContainsKey("s1"), "the chat itself is kept");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // A deleted collection lands in Recently Deleted and can be restored exactly as it was.
    [TestMethod]
    public async Task DeleteCollection_GoesToRecentlyDeleted_AndRestores()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s1"] = new ArchiveSession { Id = "s1" };
            await svc.AddToCollectionAsync(svc.Store.Sessions["s1"], "Renderer");
            var id = svc.Store.Collections.Keys.First();

            await svc.RemoveCollectionAsync(id);
            Assert.IsFalse(svc.Store.Collections.ContainsKey(id), "removed from active");
            Assert.AreEqual(1, svc.Store.DeletedCollections.Count, "moved to recently deleted");

            await svc.RestoreDeletedCollectionAsync(id);
            Assert.IsTrue(svc.Store.Collections.ContainsKey(id), "restored to active");
            Assert.AreEqual(0, svc.Store.DeletedCollections.Count, "no longer in recently deleted");
            Assert.IsTrue(svc.Store.Collections[id].SessionIds.Contains("s1"), "its chats came back");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Export then import rebuilds collections from a lightweight backup; re-import is non-destructive.
    [TestMethod]
    public async Task ExportImport_RoundTripsCollections()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s1"] = new ArchiveSession { Id = "s1" };
            svc.Store.Sessions["s2"] = new ArchiveSession { Id = "s2" };
            await svc.AddToCollectionAsync(svc.Store.Sessions["s1"], "Alpha");
            await svc.AddToCollectionAsync(svc.Store.Sessions["s2"], "Beta");
            var json = svc.ExportCollectionsJson();

            svc.Store.Collections.Clear();   // simulate accidental loss / a fresh machine

            var added = await svc.ImportCollectionsJsonAsync(json);
            Assert.AreEqual(2, added, "both collections restored from backup");
            Assert.IsTrue(svc.Store.Collections.Values.Any(c => c.Name == "Alpha" && c.SessionIds.Contains("s1")));
            Assert.IsTrue(svc.Store.Collections.Values.Any(c => c.Name == "Beta" && c.SessionIds.Contains("s2")));

            var again = await svc.ImportCollectionsJsonAsync(json);
            Assert.AreEqual(0, again, "re-importing an existing backup adds nothing");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // A malformed backup file is rejected, never partially applied.
    [TestMethod]
    public async Task ImportCollections_RejectsInvalidJson()
    {
        var svc = TempService(out var store);
        try
        {
            Assert.AreEqual(-1, await svc.ImportCollectionsJsonAsync("this is not json"));
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // ---- Tagging & filtering -----------------------------------------------------------------

    // Chat tags add/remove, normalize (trim + collapse whitespace), dedupe case-insensitively, and
    // refuse the reserved auto-tags so user tags stay clean.
    [TestMethod]
    public async Task ChatTags_AddRemoveNormalizeDedupeAndReserved()
    {
        var svc = TempService(out var store);
        try
        {
            var s = new ArchiveSession { Id = "s" };
            svc.Store.Sessions["s"] = s;

            Assert.IsTrue(await svc.AddChatTagAsync(s, "  Job   Search "), "normalized + added");
            Assert.IsFalse(await svc.AddChatTagAsync(s, "job search"), "case/space-insensitive duplicate rejected");
            Assert.IsFalse(await svc.AddChatTagAsync(s, "archive"), "reserved tag rejected");
            Assert.IsFalse(await svc.AddChatTagAsync(s, "   "), "blank rejected");

            CollectionAssert.AreEqual(new[] { "Job Search" }, ArchiveService.UserTags(s).ToArray());

            Assert.IsTrue(await svc.RemoveChatTagAsync(s, "JOB SEARCH"), "removed case-insensitively");
            Assert.AreEqual(0, ArchiveService.UserTags(s).Count);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // UserTags hides the reserved auto-tags (archive/code) that the indexer attaches.
    [TestMethod]
    public void UserTags_HidesReservedAutoTags()
    {
        var s = new ArchiveSession { Id = "s" };
        s.Tags.Add("archive"); s.Tags.Add("code"); s.Tags.Add("renderer");
        CollectionAssert.AreEqual(new[] { "renderer" }, ArchiveService.UserTags(s).ToArray());
    }

    // Filtering by tag returns only visible chats carrying a selected tag (ANY-match), archived excluded.
    [TestMethod]
    public void Filter_ByTag_ReturnsOnlyMatchingVisibleChats()
    {
        var svc = TempService(out var store);
        try
        {
            var a = new ArchiveSession { Id = "a", UpdatedAt = "2026-06-01T00:00:00Z" };
            a.Tags.Add("bug");
            var b = new ArchiveSession { Id = "b", UpdatedAt = "2026-06-02T00:00:00Z" };
            b.Tags.Add("idea");
            var c = new ArchiveSession { Id = "c", UpdatedAt = "2026-06-03T00:00:00Z", Archived = true };
            c.Tags.Add("bug");
            svc.Store.Sessions["a"] = a; svc.Store.Sessions["b"] = b; svc.Store.Sessions["c"] = c;

            var bugs = svc.Filter("", new[] { "bug" });
            Assert.AreEqual(1, bugs.Count, "only the visible bug chat (archived excluded)");
            Assert.AreEqual("a", bugs[0].Id);

            var either = svc.Filter("", new[] { "bug", "idea" });
            Assert.AreEqual(2, either.Count, "ANY-match returns both visible tagged chats");

            Assert.AreEqual(2, svc.Filter("", System.Array.Empty<string>()).Count, "no tags -> all visible");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public void FilterChats_HidesAutomationWorkersKeepsApexAndSupportsReveal()
    {
        var svc = TempService(out var store);
        try
        {
            ArchiveSession Worker(string id, string title, string firstUser)
            {
                var session = new ArchiveSession
                {
                    Id = id,
                    Title = title,
                    FirstUserMessage = firstUser,
                    UpdatedAt = "2026-06-01T00:00:00Z",
                    UserMessageCount = 3,
                    MessageCount = 12,
                };
                svc.Store.Sessions[id] = session;
                return session;
            }

            Worker("orch-worker", "Worker result", "[ORCH-WORKER campaign=demo node=r.1 role=build] # Worker brief");
            Worker("tandem-worker", "[TANDEM junior label=demo] worker task", "[TANDEM junior] sealed lane");
            Worker("engine", "Document session state", "[ENGINE] refresh the campaign context");
            Worker("apex", "Execute FLEET-APEX charter", "[TANDEM apex label=demo-apex] You are the apex.");
            Worker("ordinary", "Discuss orchestration engine", "We need an orchestration engine for the product.");
            var curated = Worker("curated", "Curated worker result", "[ORCH-WORKER campaign=demo node=kept]");
            curated.Tags.Add("keep");

            Assert.IsTrue(ArchiveService.IsAutomationWorker(svc.Store.Sessions["orch-worker"]));
            Assert.IsFalse(ArchiveService.IsAutomationWorker(svc.Store.Sessions["apex"]));
            Assert.IsTrue(ArchiveService.IsOrchestrationApex(svc.Store.Sessions["apex"]));
            Assert.IsFalse(ArchiveService.IsAutomationWorker(svc.Store.Sessions["ordinary"]));
            Assert.AreEqual(3, svc.AutomationWorkerCount(), "curated and Apex sessions are not in the hidden count");

            var defaultIds = svc.FilterChats(new ChatFilter()).Select(s => s.Id).ToArray();
            CollectionAssert.AreEquivalent(new[] { "apex", "ordinary", "curated" }, defaultIds);

            var revealedIds = svc.FilterChats(new ChatFilter { ShowAutomationWorkers = true }).Select(s => s.Id).ToArray();
            CollectionAssert.AreEquivalent(
                new[] { "orch-worker", "tandem-worker", "engine", "apex", "ordinary", "curated" },
                revealedIds);
            Assert.IsTrue(new ChatFilter { ShowAutomationWorkers = true }.IsEmpty);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The worker classifier reads Title/CustomTitle/first/last user message, but the hidden COUNT is cached
    // against ArchiveSession.AggregateEpoch. If a rename (e.g. a re-parse relabels a chat) did not bump the
    // epoch, the cached count would stay stale until some unrelated mutation. This pins that the epoch
    // covers titles so the toggle label can never disagree with what the toggle reveals.
    [TestMethod]
    public void AutomationWorkerCount_RefreshesWhenATitleBecomesAWorkerMarker()
    {
        var svc = TempService(out var store);
        try
        {
            var session = new ArchiveSession
            {
                Id = "renamed",
                Title = "Ordinary notes",
                UpdatedAt = "2026-06-01T00:00:00Z",
                UserMessageCount = 3,
                MessageCount = 12,
            };
            svc.Store.Sessions[session.Id] = session;

            Assert.AreEqual(0, svc.AutomationWorkerCount(), "a plain title is not a worker");

            session.Title = "[TANDEM junior label=demo] worker task";

            Assert.AreEqual(1, svc.AutomationWorkerCount(), "a rename into a worker marker must invalidate the cached count");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The compound filter: include + exclude + match-all. The user's case: "active chats that aren't cpp".
    [TestMethod]
    public void FilterChats_IncludeExcludeAndMatchAll()
    {
        var svc = TempService(out var store);
        try
        {
            ArchiveSession Mk(string id, params string[] tags) { var s = new ArchiveSession { Id = id, UpdatedAt = "2026-06-01T00:00:00Z" }; foreach (var t in tags) s.Tags.Add(t); svc.Store.Sessions[id] = s; return s; }
            Mk("x", "active", "cpp");           // active but cpp -> excluded
            Mk("y", "active", "rust");          // active, not cpp -> kept
            Mk("z", "idea");                    // not active
            Mk("w", "active", "rust", "urgent");// active, not cpp, also urgent

            // "active chats that aren't cpp"
            var r = svc.FilterChats(new ChatFilter { IncludeTags = { "active" }, ExcludeTags = { "cpp" } });
            CollectionAssert.AreEquivalent(new[] { "y", "w" }, r.Select(s => s.Id).ToArray());

            // match-ANY include: active OR idea
            var any = svc.FilterChats(new ChatFilter { IncludeTags = { "active", "idea" } });
            Assert.AreEqual(4, any.Count);

            // match-ALL include: active AND urgent
            var all = svc.FilterChats(new ChatFilter { IncludeTags = { "active", "urgent" }, MatchAllIncludes = true });
            CollectionAssert.AreEquivalent(new[] { "w" }, all.Select(s => s.Id).ToArray());

            // exclude-only
            var notCpp = svc.FilterChats(new ChatFilter { ExcludeTags = { "cpp" } });
            CollectionAssert.AreEquivalent(new[] { "y", "z", "w" }, notCpp.Select(s => s.Id).ToArray());
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Collections filter by their own tags, compound: "active + graphics, not web-dev".
    [TestMethod]
    public async Task FilterCollections_IncludeExcludeMatchAll()
    {
        var svc = TempService(out var store);
        try
        {
            async Task<ArchiveCollection> Mk(string name, params string[] tags)
            {
                var s = new ArchiveSession { Id = name + "-s" }; svc.Store.Sessions[s.Id] = s;
                await svc.AddToCollectionAsync(s, name);
                var c = svc.Store.Collections.Values.First(x => x.Name == name);
                foreach (var t in tags) await svc.AddCollectionTagAsync(c.Id, t);
                return c;
            }
            await Mk("Cortex", "active", "graphics");
            await Mk("WebApp", "active", "graphics", "web-dev");
            await Mk("Idle", "graphics");

            // active AND graphics, NOT web-dev
            var r = svc.FilterCollections(new[] { "active", "graphics" }, new[] { "web-dev" }, matchAll: true);
            CollectionAssert.AreEquivalent(new[] { "Cortex" }, r.Select(c => c.Name).ToArray());

            // ANY active or graphics, minus web-dev
            var any = svc.FilterCollections(new[] { "active", "graphics" }, new[] { "web-dev" }, matchAll: false);
            CollectionAssert.AreEquivalent(new[] { "Cortex", "Idle" }, any.Select(c => c.Name).ToArray());
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Decks: a Main deck is ensured; create scopes collections per deck; delete reparents to Main.
    [TestMethod]
    public async Task Decks_CreateScopeAndDelete()
    {
        var svc = TempService(out var store);
        try
        {
            svc.EnsureDecks();
            Assert.IsTrue(svc.Decks.Any(d => d.Id == "main"), "a Main deck is ensured");
            Assert.AreEqual("main", svc.ActiveDeckId);

            var ctx = await svc.CreateDeckAsync("Context Archive");
            Assert.AreNotEqual("main", ctx.Id);

            // Same collection NAME on two different decks = two distinct collections.
            var s1 = new ArchiveSession { Id = "s1" }; var s2 = new ArchiveSession { Id = "s2" };
            svc.Store.Sessions["s1"] = s1; svc.Store.Sessions["s2"] = s2;
            await svc.AddToCollectionAsync(s1, "Active", "main");
            await svc.AddToCollectionAsync(s2, "Active", ctx.Id);
            Assert.AreEqual(2, svc.Store.Collections.Values.Count(c => c.Name == "Active"), "same name on two decks => two collections");
            Assert.AreEqual(1, svc.CollectionsInDeck("main").Count(c => c.Name == "Active"));
            Assert.AreEqual(1, svc.CollectionsInDeck(ctx.Id).Count(c => c.Name == "Active"));

            // Delete the deck -> its collections move to Main; Main can't be deleted.
            await svc.DeleteDeckAsync(ctx.Id);
            Assert.IsFalse(svc.Decks.Any(d => d.Id == ctx.Id), "deck removed");
            Assert.AreEqual(2, svc.CollectionsInDeck("main").Count(c => c.Name == "Active"), "orphaned collection reparented to Main");
            await svc.DeleteDeckAsync("main");
            Assert.IsTrue(svc.Decks.Any(d => d.Id == "main"), "Main is never deleted");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The agent files itself into a project on the deck named in the command; persists across reload.
    [TestMethod]
    public async Task Decks_AgentFilesIntoNamedDeck()
    {
        var svc = TempService(out var store);
        try
        {
            svc.EnsureDecks();
            var ctx = await svc.CreateDeckAsync("Context");
            svc.Store.Sessions["mine"] = new ArchiveSession { Id = "mine", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSelfToProject", project = "Archive", deck = "Context", id = "mine", tool = "codex" });
            Assert.IsTrue(r.Ok, r.Message);
            var col = svc.CollectionsInDeck(ctx.Id).FirstOrDefault(c => c.Name == "Archive");
            Assert.IsNotNull(col, "project created on the named deck");
            Assert.IsTrue(col!.SessionIds.Contains("mine"));
            Assert.IsFalse(svc.CollectionsInDeck("main").Any(c => c.Name == "Archive"), "not on Main");

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.IsTrue(reader.CollectionsInDeck(ctx.Id).Any(c => c.Name == "Archive"), "deck membership persists");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Layer rules group a collection's chats (active up, context down) over the manual order; persists.
    [TestMethod]
    public async Task TagLayers_GroupChatsAndPersist()
    {
        var svc = TempService(out var store);
        try
        {
            var a = new ArchiveSession { Id = "a", UpdatedAt = "2026-06-01T00:00:00Z" }; a.Tags.Add("active");
            var b = new ArchiveSession { Id = "b", UpdatedAt = "2026-06-05T00:00:00Z" }; b.Tags.Add("context"); // newest but context
            var c = new ArchiveSession { Id = "c", UpdatedAt = "2026-06-03T00:00:00Z" };                       // plain
            svc.Store.Sessions["a"] = a; svc.Store.Sessions["b"] = b; svc.Store.Sessions["c"] = c;
            await svc.AddToCollectionAsync(a, "P"); await svc.AddToCollectionAsync(b, "P"); await svc.AddToCollectionAsync(c, "P");
            var col = svc.Store.Collections.Values.First(x => x.Name == "P");

            // No layers: manual order (a, b, c, the add order).
            CollectionAssert.AreEqual(new[] { "a", "b", "c" }, svc.OrderCollectionChats(col, new[] { a, b, c }).Select(s => s.Id).ToArray());

            await svc.SetTagLayerAsync("active", 1);     // active -> top
            await svc.SetTagLayerAsync("context", 900);  // context -> bottom
            Assert.AreEqual(1, svc.TagLayer("ACTIVE"), "layer lookup is case-insensitive");
            Assert.AreEqual(900, svc.SessionLayer(b), "a context chat sinks even though context's layer is above default");
            // active(a) floats up, context(b) sinks, c default in the middle: a, c, b.
            CollectionAssert.AreEqual(new[] { "a", "c", "b" }, svc.OrderCollectionChats(col, new[] { a, b, c }).Select(s => s.Id).ToArray());

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.AreEqual(900, reader.TagLayer("context"), "layers persist across reload");

            await svc.SetTagLayerAsync("active", null);
            Assert.AreEqual(ArchiveService.DefaultLayer, svc.TagLayer("active"), "clearing returns to default");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Manual reorder moves a chat within a collection's order and persists.
    [TestMethod]
    public async Task ReorderInCollection_MovesAndPersists()
    {
        var svc = TempService(out var store);
        try
        {
            var a = new ArchiveSession { Id = "a" }; var b = new ArchiveSession { Id = "b" }; var c = new ArchiveSession { Id = "c" };
            svc.Store.Sessions["a"] = a; svc.Store.Sessions["b"] = b; svc.Store.Sessions["c"] = c;
            await svc.AddToCollectionAsync(a, "P"); await svc.AddToCollectionAsync(b, "P"); await svc.AddToCollectionAsync(c, "P");
            var col = svc.Store.Collections.Values.First(x => x.Name == "P");
            CollectionAssert.AreEqual(new[] { "a", "b", "c" }, col.SessionIds.ToArray());

            await svc.ReorderInCollectionAsync(col.Id, "c", -1);          // c up one -> a, c, b
            CollectionAssert.AreEqual(new[] { "a", "c", "b" }, col.SessionIds.ToArray());

            await svc.ReorderInCollectionAsync(col.Id, "a", +1, toEnd: true); // a to bottom -> c, b, a
            CollectionAssert.AreEqual(new[] { "c", "b", "a" }, col.SessionIds.ToArray());

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            CollectionAssert.AreEqual(new[] { "c", "b", "a" }, reader.Store.Collections[col.Id].SessionIds.ToArray());
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The compound filter can also restrict to a collection's members (filter-by-project).
    [TestMethod]
    public async Task FilterChats_RestrictsToCollection()
    {
        var svc = TempService(out var store);
        try
        {
            var a = new ArchiveSession { Id = "a" }; a.Tags.Add("active");
            var b = new ArchiveSession { Id = "b" }; b.Tags.Add("active");
            svc.Store.Sessions["a"] = a; svc.Store.Sessions["b"] = b;
            await svc.AddToCollectionAsync(a, "Renderer");
            var col = svc.Store.Collections.Values.First(c => c.Name == "Renderer");

            var r = svc.FilterChats(new ChatFilter { IncludeTags = { "active" }, CollectionId = col.Id });
            CollectionAssert.AreEquivalent(new[] { "a" }, r.Select(s => s.Id).ToArray());
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Collection tags add/remove and ride along in the export/import backup.
    [TestMethod]
    public async Task CollectionTags_AddRemoveAndSurviveBackup()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s1"] = new ArchiveSession { Id = "s1" };
            await svc.AddToCollectionAsync(svc.Store.Sessions["s1"], "Renderer");
            var col = svc.Store.Collections.Values.First(c => c.Name == "Renderer");

            Assert.IsTrue(await svc.AddCollectionTagAsync(col.Id, "graphics"));
            Assert.IsFalse(await svc.AddCollectionTagAsync(col.Id, "GRAPHICS"), "dupe rejected");
            CollectionAssert.Contains(col.Tags, "graphics");

            var json = svc.ExportCollectionsJson();
            svc.Store.Collections.Clear();
            await svc.ImportCollectionsJsonAsync(json);

            var restored = svc.Store.Collections.Values.First(c => c.Name == "Renderer");
            CollectionAssert.Contains(restored.Tags, "graphics", "collection tags survive a backup round-trip");

            Assert.IsTrue(await svc.RemoveCollectionTagAsync(restored.Id, "graphics"));
            Assert.AreEqual(0, restored.Tags.Count);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // An agent can tag itself by runtime id (app-only), and untag removes.
    [TestMethod]
    public async Task AgentCommand_Tag_AddsAndUntagRemoves_AppLocal()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["mine"] = new ArchiveSession { Id = "mine", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "tag", tags = new List<string> { "bug", "urgent" }, id = "mine", tool = "codex" });
            Assert.IsTrue(r.Ok, r.Message);
            var tags = ArchiveService.UserTags(svc.Store.Sessions["mine"]);
            CollectionAssert.Contains(tags.ToArray(), "bug");
            CollectionAssert.Contains(tags.ToArray(), "urgent");

            var u = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "untag", tags = new List<string> { "urgent" }, id = "mine", tool = "codex" });
            Assert.IsTrue(u.Ok, u.Message);
            CollectionAssert.DoesNotContain(ArchiveService.UserTags(svc.Store.Sessions["mine"]).ToArray(), "urgent");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Tag colors: auto-color is deterministic (same name -> same palette color, case-insensitive) and
    // a user override wins until cleared, persisting in the store.
    [TestMethod]
    public async Task TagColors_AutoDeterministicAndOverridable()
    {
        var svc = TempService(out var store);
        try
        {
            var auto1 = ArchiveService.AutoTagColor("bug");
            var auto2 = ArchiveService.AutoTagColor("BUG");
            Assert.AreEqual(auto1, auto2, "auto-color is case-insensitive + deterministic");
            CollectionAssert.Contains(ArchiveService.TagPalette.ToArray(), auto1, "auto-color comes from the palette");
            Assert.AreEqual(auto1, svc.TagColor("bug"), "no override -> auto-color");
            Assert.IsFalse(svc.HasCustomTagColor("bug"));

            await svc.SetTagColorAsync("bug", "#123456");
            Assert.AreEqual("#123456", svc.TagColor("BUG"), "override wins, case-insensitive");
            Assert.IsTrue(svc.HasCustomTagColor("bug"));

            var reader = new ArchiveService(storePath: store);
            await reader.LoadAsync();
            Assert.AreEqual("#123456", reader.TagColor("bug"), "override persists across reload");

            await svc.SetTagColorAsync("bug", null);
            Assert.AreEqual(auto1, svc.TagColor("bug"), "clearing returns to auto");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The agent resume prompt must point a fresh agent at the transcript as the source of truth and
    // frame the snippets as a preview only - so it reconstructs the real task instead of acting on an excerpt.
    [TestMethod]
    public void ResumePrompt_TreatsTranscriptAsAuthoritative()
    {
        var svc = TempService(out var store);
        try
        {
            var s = new ArchiveSession
            {
                Id = "x",
                Title = "Check current date",
                SourcePath = @"C:\Users\Ahmed\.claude\projects\p\abc.jsonl",
                Workspace = @"z:\proj",
                ContentLoaded = true   // skip the file load; we set the preview messages directly
            };
            s.Messages.Add(new ArchiveMessage { Role = "user", Text = "do the actual thing" });
            s.Messages.Add(new ArchiveMessage { Role = "assistant", Text = "finished step one" });
            svc.Store.Sessions["x"] = s;

            var prompt = svc.CopyPayload(s, "resume");

            Assert.IsTrue(prompt.Contains(s.SourcePath), "includes the source transcript path");
            Assert.IsTrue(prompt.Contains("Read the archived transcript"), "tells the agent to read the file first");
            Assert.IsTrue(prompt.Contains("authoritative"), "marks the transcript as authoritative");
            Assert.IsTrue(prompt.Contains("preview"), "labels the snippets as only a preview");
            Assert.IsTrue(prompt.Contains("do the actual thing"), "includes a recent message preview");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    [TestMethod]
    public void CopyPayload_ResumePromptIncludesAuthoritativeCodexSource()
    {
        var svc = new ArchiveService(useBundledStore: true);
        var source = new ArchiveSession
        {
            Id = "codex-source",
            Tool = "codex",
            Title = "Original Codex chat",
            SourcePath = @"C:\Users\Ahmed\.codex\sessions\2026\08\14\rollout.jsonl",
            Workspace = @"C:\Users\Ahmed",
            ContentLoaded = true
        };
        source.Messages.Add(new ArchiveMessage { Role = "user", Text = "Continue the implementation from here." });

        var prompt = svc.CopyPayload(source, "resume");

        StringAssert.Contains(prompt, source.SourcePath);
        StringAssert.Contains(prompt, source.Workspace);
        StringAssert.Contains(prompt, "read it first");
        StringAssert.Contains(prompt, "Continue the implementation from here.");
    }

    // N4: an agent favorites "self" — resolved as the newest session in its workspace.
    [TestMethod]
    public async Task AgentCommand_FavoriteSelf_ResolvesNewestByCwd()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["old"] = new ArchiveSession { Id = "old", Workspace = "z:\\proj", UpdatedAt = "2026-06-01T00:00:00Z", Tool = "claude" };
            svc.Store.Sessions["new"] = new ArchiveSession { Id = "new", Workspace = "z:\\proj", UpdatedAt = "2026-06-15T00:00:00Z", Tool = "claude" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "favorite", target = "self", tool = "claude", cwd = "z:/proj/" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.IsTrue(svc.Store.Sessions["new"].Pinned, "newest session in the cwd is 'self'");
            Assert.IsFalse(svc.Store.Sessions["old"].Pinned);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // N4: an agent files itself into a project by cwd.
    [TestMethod]
    public async Task AgentCommand_AddToProject_FilesSelfByCwd()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s"] = new ArchiveSession { Id = "s", Workspace = "z:\\proj", UpdatedAt = "2026-06-15T00:00:00Z", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToProject", project = "VENPOD", target = "self", tool = "codex", cwd = "z:\\proj" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.IsTrue(svc.Store.Collections.Values.Any(c => c.Name == "VENPOD" && c.SessionIds.Contains("s")));
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // N4/N2: an agent registers a non-default source root; defaults are kept.
    [TestMethod]
    public async Task AgentCommand_AddSource_RegistersCustomRootKeepsDefaults()
    {
        var svc = TempService(out var store);
        try
        {
            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSource", tool = "claude", root = "d:\\custom\\claude" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.IsTrue(svc.EffectiveSources().Any(s => s.Tool == "claude" && s.Root == "d:\\custom\\claude"));
            Assert.IsTrue(svc.EffectiveSources().Any(s => s.Tool == "codex"), "default codex source kept");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // N4/N7: an agent renames itself (app title), canonical write-back is attempted.
    [TestMethod]
    public async Task AgentCommand_Rename_SetsLocalTitle()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["s"] = new ArchiveSession { Id = "s", Title = "orig", Workspace = "z:\\proj", UpdatedAt = "2026-06-15T00:00:00Z", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "rename", target = "self", tool = "codex", cwd = "z:\\proj", localName = "My cool chat" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual("My cool chat", svc.Store.Sessions["s"].DisplayTitle);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // An exact id (from CODEX_THREAD_ID / CLAUDE_CODE_SESSION_ID) files THAT chat, ignoring a
    // newer-looking decoy in the same folder.
    [TestMethod]
    public async Task AgentCommand_AddToProject_ByExactId_AddsThatChat()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["decoy"] = new ArchiveSession { Id = "decoy", Tool = "codex", Workspace = "z:\\proj", UpdatedAt = "2026-06-28T00:00:00Z" };
            svc.Store.Sessions["mine"]  = new ArchiveSession { Id = "mine",  Tool = "codex", Workspace = "z:\\proj", UpdatedAt = "2026-01-01T00:00:00Z" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToProject", project = "Venpod", id = "mine", tool = "codex" });

            Assert.IsTrue(r.Ok, r.Message);
            var col = svc.Store.Collections.Values.First(c => c.Name == "Venpod");
            Assert.IsTrue(col.SessionIds.Contains("mine"), "the exact id was filed");
            Assert.IsFalse(col.SessionIds.Contains("decoy"), "the decoy was NOT filed");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Filing into a project can carry an optional in-app name in the same command - the chat lands
    // in the project AND gets that app-only title (the agent's global title is untouched).
    [TestMethod]
    public async Task AgentCommand_AddSelfToProject_WithName_FilesAndNamesAppLocal()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["mine"] = new ArchiveSession { Id = "mine", Title = "raw auto title", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand
            {
                op = "addSelfToProject", project = "Local Retrieval", name = "codex-claude-local", id = "mine", tool = "codex"
            });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual("codex-claude-local", svc.Store.Sessions["mine"].DisplayTitle, "the in-app name is set");
            Assert.AreEqual("raw auto title", svc.Store.Sessions["mine"].Title, "the raw/global title is untouched");
            var col = svc.Store.Collections.Values.First(c => c.Name == "Local Retrieval");
            Assert.IsTrue(col.SessionIds.Contains("mine"), "and it's filed into the project");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Omitting name keeps the chat's existing (auto) title - name is strictly optional.
    [TestMethod]
    public async Task AgentCommand_AddSelfToProject_WithoutName_KeepsAutoTitle()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["mine"] = new ArchiveSession { Id = "mine", Title = "auto title", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSelfToProject", project = "P", id = "mine", tool = "codex" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual("auto title", svc.Store.Sessions["mine"].DisplayTitle, "no name given -> auto title kept");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // setName (alias of rename) sets the app-only name with no project, reading the friendly 'name' field.
    [TestMethod]
    public async Task AgentCommand_SetName_RenamesAppLocalOnly()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["mine"] = new ArchiveSession { Id = "mine", Title = "auto", Tool = "codex" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "setName", name = "codex-claude-local", id = "mine", tool = "codex" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual("codex-claude-local", svc.Store.Sessions["mine"].DisplayTitle);
            Assert.AreEqual(0, svc.Store.Collections.Count, "setName files into no project");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // Codex resume/fork sessions can expose the current thread id in the rollout path/header while
    // the app has a stale parent key. Exact-id filing should refresh and rekey that row.
    [TestMethod]
    public async Task AgentCommand_AddSelfToProject_RuntimeIdInSourcePath_RekeysStoredChat()
    {
        var svc = TempService(out var store);
        var dir = Path.Combine(Path.GetTempPath(), "clr-runtime-rekey-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            const string runtimeId = "019f0d62-b2e5-70a1-8e81-4ff2722ca865";
            const string storedId = "019f0d3e-1d12-7cc3-b892-94652a2f95ee";
            var path = WriteRollout(dir, "rollout-2026-06-28T02-39-59-" + runtimeId + ".jsonl", runtimeId, "2026-06-28T02:39:59Z", "runtime-keyed chat");
            svc.Store.Sessions[storedId] = new ArchiveSession
            {
                Id = storedId,
                Title = "Review VENPOD history",
                Tool = "codex",
                Workspace = "z:\\proj",
                SourcePath = path,
                UpdatedAt = "2026-06-28T00:00:00Z"
            };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand
            {
                op = "addSelfToProject",
                project = "Venpod",
                id = runtimeId,
                tool = "codex",
                requestId = "req-1"
            });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual(runtimeId, r.InputId);
            Assert.AreEqual(runtimeId, r.ResolvedSessionId);
            Assert.AreEqual(true, r.Persisted);
            Assert.IsTrue(svc.Store.Sessions.ContainsKey(runtimeId), "the stored row was rekeyed to the current runtime id");
            Assert.IsFalse(svc.Store.Sessions.ContainsKey(storedId), "the stale key was removed");
            Assert.IsTrue(svc.Store.Collections.Values.First(c => c.Name == "Venpod").SessionIds.Contains(runtimeId));
        }
        finally
        {
            if (File.Exists(store)) File.Delete(store);
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    [TestMethod]
    public async Task AgentCommand_AddSelfToProject_ForkAlias_ResolvesWithoutGuessing()
    {
        var svc = TempService(out var store);
        try
        {
            const string runtimeId = "runtime-session";
            const string forkedFrom = "parent-session";
            svc.Store.Sessions[runtimeId] = new ArchiveSession
            {
                Id = runtimeId,
                Tool = "codex",
                Workspace = "z:\\proj",
                UpdatedAt = "2026-06-28T00:00:00Z",
                Aliases = new System.Collections.ObjectModel.ObservableCollection<string> { forkedFrom }
            };
            svc.Store.Sessions["decoy"] = new ArchiveSession { Id = "decoy", Tool = "codex", Workspace = "z:\\proj", UpdatedAt = "2026-06-29T00:00:00Z" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSelfToProject", project = "Venpod", id = forkedFrom, tool = "codex" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.AreEqual(runtimeId, r.ResolvedSessionId);
            var col = svc.Store.Collections.Values.First(c => c.Name == "Venpod");
            Assert.IsTrue(col.SessionIds.Contains(runtimeId));
            Assert.IsFalse(col.SessionIds.Contains("decoy"), "alias resolution must not choose latest/cwd decoys");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // The bug that started this: self + a cwd that matches nothing must FAIL, never grab another chat.
    [TestMethod]
    public async Task AgentCommand_SelfWithUnmatchedCwd_FailsClosed()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["unrelated"] = new ArchiveSession { Id = "unrelated", Tool = "claude", Workspace = "z:\\elsewhere", UpdatedAt = "2026-06-28T00:00:00Z" };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToCollection", project = "Venpod", target = "self", tool = "codex", cwd = "z:/nowhere/that/matches" });

            Assert.IsFalse(r.Ok, "must not add a chat when nothing matches");
            Assert.AreEqual(0, svc.Store.Collections.Count, "nothing was filed");
            Assert.IsFalse(svc.Store.Sessions["unrelated"].Pinned);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // self without a tool can't disambiguate codex vs claude -> fail closed.
    [TestMethod]
    public async Task AgentCommand_SelfWithoutTool_FailsClosed()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["a"] = new ArchiveSession { Id = "a", Tool = "codex", Workspace = "z:\\proj" };
            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToCollection", project = "P", target = "self", cwd = "z:\\proj" });
            Assert.IsFalse(r.Ok, "self requires a tool");
            Assert.AreEqual(0, svc.Store.Collections.Count);
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // An unknown exact id fails closed - it never falls through to some other indexed chat.
    [TestMethod]
    public async Task AgentCommand_UnknownId_FailsClosed_AddsNoOtherChat()
    {
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions["other"] = new ArchiveSession { Id = "other", Tool = "codex", Workspace = "z:\\proj", UpdatedAt = "2026-06-28T00:00:00Z" };
            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToCollection", project = "P", id = "does-not-exist-anywhere", tool = "codex" });
            Assert.IsFalse(r.Ok, "unknown id must error");
            Assert.AreEqual(0, svc.Store.Collections.Count, "no other chat was filed");
        }
        finally { if (File.Exists(store)) File.Delete(store); }
    }

    // A brand-new session that isn't indexed yet is found + indexed on demand by its exact id, then filed.
    [TestMethod]
    public async Task AgentCommand_AddToProject_IndexesFreshSessionByExactId()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-fresh-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var id = "fresh" + Guid.NewGuid().ToString("N").Substring(0, 8);
        File.WriteAllText(Path.Combine(root, id + ".jsonl"),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"a brand new chat\"}]},\"timestamp\":\"2026-06-28T02:00:00Z\"}\n");
        var svc = TempService(out var store);
        try
        {
            await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSource", tool = "claude", root = root });
            Assert.IsFalse(svc.Store.Sessions.ContainsKey(id), "not indexed before the command");

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addToProject", project = "Fresh", id = id, tool = "claude" });

            Assert.IsTrue(r.Ok, r.Message);
            Assert.IsTrue(svc.Store.Sessions.ContainsKey(id), "indexed on demand from disk");
            Assert.IsTrue(svc.Store.Collections.Values.First(c => c.Name == "Fresh").SessionIds.Contains(id));
        }
        finally
        {
            if (File.Exists(store)) File.Delete(store);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task AgentCommand_AddToProject_RefreshesExistingStaleClaudeSession()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-refresh-existing-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var id = "claude" + Guid.NewGuid().ToString("N").Substring(0, 8);
        var path = WriteClaudeSession(root, id + ".jsonl", id, "z:\\proj", "2026-06-28T10:13:30Z", "fresh donor-binding status answer");
        var svc = TempService(out var store);
        try
        {
            svc.Store.Sessions[id] = new ArchiveSession
            {
                Id = id,
                Tool = "claude",
                SourcePath = path,
                Workspace = "z:\\proj",
                UpdatedAt = "2026-06-16T00:00:00Z",
                Text = "old stale front content",
                CustomTitle = "kept local title"
            };

            var r = await svc.ApplyAgentCommandAsync(new AgentCommand { op = "addSelfToProject", project = "T6 Modding", id = id, tool = "claude" });

            Assert.IsTrue(r.Ok, r.Message);
            var refreshed = svc.Store.Sessions[id];
            StringAssert.Contains(refreshed.Text, "fresh donor-binding status answer");
            Assert.IsFalse(refreshed.Text.Contains("old stale front content"), "exact-id filing must refresh stale display/search text first");
            Assert.AreEqual("2026-06-28T10:13:30Z", refreshed.UpdatedAt);
            Assert.AreEqual("kept local title", refreshed.CustomTitle, "app-local naming is still user metadata");
            Assert.IsTrue(svc.Store.Collections.Values.First(c => c.Name == "T6 Modding").SessionIds.Contains(id));
            Assert.IsTrue(svc.Store.FileStamps.ContainsKey(path), "the refreshed file stamp is recorded");
        }
        finally
        {
            if (File.Exists(store)) File.Delete(store);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    // L4: the Source inspector reads the real rollout event timeline, not a placeholder.
    [TestMethod]
    public void ReadEvents_ReturnsRealTimelineFromRollout()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-evt-" + Guid.NewGuid().ToString("N"));
        var file = WriteRollout(dir, "rollout-evt.jsonl", "sess-1", "2026-03-01T00:00:00Z", "hello old chat");
        try
        {
            var service = new ArchiveService(useBundledStore: true);
            var events = service.ReadEvents(new ArchiveSession { Id = "sess-1", SourcePath = file });

            Assert.IsTrue(events.Count >= 3, $"expected >=3 events, got {events.Count}");
            Assert.IsTrue(events.Any(e => e.Kind == "user_message" && e.Preview.Contains("hello old chat")));
            Assert.IsTrue(events.Any(e => e.Kind == "agent_message"));
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public async Task LoadAsync_UsesRoseAsNativeDefault()
    {
        var service = new ArchiveService(useBundledStore: true);

        await service.LoadAsync();

        Assert.AreNotEqual("codex-blue", service.Store.Settings.Accent);
        Assert.StartsWith("#", service.Store.Settings.AccentHex);
        Assert.AreEqual("compact", service.Store.Settings.Radius);
        Assert.IsTrue(service.Store.Settings.ReadOnlySourceMode);
        Assert.AreNotEqual(0, service.Sessions.Count);
    }

    [TestMethod]
    public async Task Search_FindsFixtureBySessionId()
    {
        var service = new ArchiveService(useBundledStore: true);
        await service.LoadAsync();

        var results = service.Search("fixture-b");

        Assert.IsTrue(results.Any(session => session.Id == "fixture-b"));
    }

    [TestMethod]
    public async Task DeepSearchContent_StreamsTranscriptBeyondLegacyWholeFileLimit()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-deep-stream-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "large.jsonl");
        try
        {
            await using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
            await using (var writer = new StreamWriter(stream))
            {
                const string filler = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"bounded streaming search filler payload\"}}";
                while (stream.Length <= 49L * 1024 * 1024)
                    await writer.WriteLineAsync(filler);
                await writer.WriteLineAsync(
                    "{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"needle-orbit reliability sentinel\"}}");
            }

            var service = TempService(out var store);
            service.Store.Sessions["large-search"] = new ArchiveSession
            {
                Id = "large-search",
                Title = "large transcript",
                SourcePath = path,
                UpdatedAt = "2026-07-10T12:00:00Z",
            };

            var hits = await service.DeepSearchContentAsync("needle orbit");

            Assert.IsTrue(
                hits.Any(hit => hit.Session.Id == "large-search"),
                "Deep search must stream large transcripts instead of skipping or materializing them.");
            if (File.Exists(store)) File.Delete(store);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    [TestMethod]
    public async Task EnsureContent_SynchronousCallerDoesNotDeadlockBehindDispatcherBoundLoad()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-lazy-load-dispatcher-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var source = Path.Combine(dir, "session.jsonl");
        File.WriteAllText(source, "{}");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var service = new ArchiveService(
            storePath: Path.Combine(dir, "store.json"),
            useBundledStore: false,
            parseSessionOverride: async (_, _) =>
            {
                entered.TrySetResult();
                await release.Task;
                return new ArchiveSession
                {
                    MessageCount = 1,
                    Messages = new ObservableCollection<ArchiveMessage>
                    {
                        new() { Id = "one", Role = "assistant", Text = "loaded" }
                    }
                };
            });
        var session = new ArchiveSession
        {
            Id = "dispatcher-load",
            Tool = "codex",
            SourcePath = source,
        };
        var thread = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(new NonPumpingSynchronizationContext());
            var pending = service.EnsureContentAsync(session);
            service.EnsureContent(session);
            GC.KeepAlive(pending);
            completed.TrySetResult();
        })
        {
            IsBackground = true,
        };

        try
        {
            thread.Start();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            release.TrySetResult();
            await completed.Task.WaitAsync(TimeSpan.FromSeconds(5));

            Assert.IsTrue(session.ContentLoaded);
            Assert.AreEqual("loaded", session.Messages.Single().Text);
        }
        finally
        {
            release.TrySetResult();
            if (thread.IsAlive) thread.Join(TimeSpan.FromSeconds(1));
            Directory.Delete(dir, true);
        }
    }

    [TestMethod]
    public async Task DeepSearchContent_SamplesTailOfTranscriptBeyondSearchBudget()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-deep-sample-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "giant.jsonl");
        try
        {
            await using (var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
            {
                stream.SetLength(129L * 1024 * 1024);
                stream.Position = stream.Length;
                var tail = Encoding.UTF8.GetBytes(
                    "\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"tailonly sentinelphrase\"}}\n");
                await stream.WriteAsync(tail);
            }

            var service = TempService(out var store);
            service.Store.Sessions["giant-search"] = new ArchiveSession
            {
                Id = "giant-search",
                Title = "giant transcript",
                SourcePath = path,
                UpdatedAt = "2026-07-10T12:00:00Z",
            };

            var hits = await service.DeepSearchContentAsync("tailonly sentinelphrase");

            Assert.IsTrue(
                hits.Any(hit => hit.Session.Id == "giant-search"),
                "Oversized transcripts must remain searchable through bounded head/tail sampling.");
            if (File.Exists(store)) File.Delete(store);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    [TestMethod]
    public async Task CopyPayload_BuildsRestorePacketAndCodePayload()
    {
        var service = new ArchiveService(useBundledStore: true);
        await service.LoadAsync();
        var fixture = service.Search("fixture-b").First();

        var restore = service.CopyPayload(fixture, "restore");
        var code = service.CopyPayload(fixture, "code");

        StringAssert.Contains(restore, "Restore Packet");
        StringAssert.Contains(code, "export function score");
    }

    // "command" is the web's most-used copy option ("Copy resume command", and "Copy Gateway command"
    // maps onto it), and it is assembled from metadata alone - tool, id, workspace, launch mode - the
    // same facts "path" needs. It used to pay the full lazy transcript parse anyway: the measured
    // 2085ms and 3419ms cold-chat copies against 103ms on a chat whose content happened to be resident.
    // The parse counter is the assertion - a command payload must parse the transcript ZERO times.
    [TestMethod]
    public void CopyPayload_CommandMode_DoesNotParseTranscript()
    {
        var dir = Path.Combine(Path.GetTempPath(), "clr-copy-command-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var source = Path.Combine(dir, "session.jsonl");
        File.WriteAllText(source, "{}");
        var parseCount = 0;
        var service = new ArchiveService(
            storePath: Path.Combine(dir, "store.json"),
            useBundledStore: false,
            parseSessionOverride: async (_, _) =>
            {
                Interlocked.Increment(ref parseCount);
                return new ArchiveSession
                {
                    MessageCount = 1,
                    Messages = new ObservableCollection<ArchiveMessage>
                    {
                        new() { Id = "one", Role = "assistant", Text = "loaded" }
                    }
                };
            });
        var session = new ArchiveSession
        {
            Id = "copy-command-fast-path",
            Tool = "codex",
            Workspace = dir,
            SourcePath = source,
        };

        try
        {
            var command = service.CopyPayload(session, "command");

            Assert.AreEqual(0, Volatile.Read(ref parseCount), "a command payload must not parse the transcript");
            Assert.IsFalse(session.ContentLoaded, "a command payload must not mark content loaded");
            Assert.IsFalse(string.IsNullOrWhiteSpace(command), "a command payload must still emit the resume command");

            var code = service.CopyPayload(session, "code");

            Assert.AreEqual(1, Volatile.Read(ref parseCount), "a code payload does need the transcript");
            Assert.IsTrue(session.ContentLoaded);
            StringAssert.Contains(code, "No code blocks found.");
        }
        finally { Directory.Delete(dir, true); }
    }

    [TestMethod]
    public void GatewayCopyPayload_ContainsCwdResolvedLauncherAndResumeId()
    {
        var service = new ArchiveService(useBundledStore: true);
        var cwd = Path.Combine(Path.GetTempPath(), "gateway-copy-payload-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(cwd);
        try
        {
            var session = new ArchiveSession
            {
                Id = "gateway-copy-payload-id",
                Tool = "claude",
                Workspace = cwd,
                SourcePath = Path.Combine(cwd, "gateway-copy-payload-id.jsonl")
            };

            var payload = service.CopyPayload(session, "command", ArchiveService.GatewayLaunchMode);

            StringAssert.Contains(payload, "cd ");
            StringAssert.Contains(payload, cwd.Replace('\\', '/'));
            StringAssert.Contains(payload, ArchiveService.ResolveGatewayCliScript());
            StringAssert.Contains(payload, "--resume gateway-copy-payload-id");
            StringAssert.Contains(payload, ArchiveService.ResolveCmdExe().Replace('\\', '/'));
        }
        finally { try { Directory.Delete(cwd, recursive: true); } catch { } }
    }

    [TestMethod]
    public async Task DeepSearch_ReturnsContentSnippetsAndPathPayload()
    {
        var service = new ArchiveService(useBundledStore: true);
        await service.LoadAsync();

        // DeepSearch now matches the capped, in-memory Text (full transcripts lazy-load on open), so
        // search terms that live in the stored text.
        var hits = service.DeepSearch("restore packet");
        var fixture = service.Search("fixture-b").First();
        var path = service.CopyPayload(fixture, "path");

        Assert.IsTrue(hits.Any(hit => hit.Session.Id == "fixture-b" && hit.Snippet.Contains("restore", StringComparison.OrdinalIgnoreCase)));
        Assert.AreEqual(fixture.SourcePath, path);
    }

    private sealed class NonPumpingSynchronizationContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state)
        {
        }
    }

    // ---- restricted/isolated transcript sources ------------------------------------------------------

    private static ArchiveService RestrictedArchive(string root) => new(
        storePath: Path.Combine(root, "app-store.json"),
        enableTranscriptSearchIndex: false,
        codexSessionsRoot: Path.Combine(root, "codex"),
        claudeSessionsRoot: Path.Combine(root, "claude"),
        codexStateDbPath: Path.Combine(root, "state_5.sqlite"),
        restrictTranscriptSources: true);

    [TestMethod]
    public void RestrictedMode_RequiresExplicitAbsoluteTranscriptRoots()
    {
        Assert.ThrowsExactly<ArgumentException>(() => new ArchiveService(
            storePath: Path.Combine(Path.GetTempPath(), "restricted-" + Guid.NewGuid().ToString("N") + ".json"),
            enableTranscriptSearchIndex: false,
            restrictTranscriptSources: true));
        Assert.ThrowsExactly<ArgumentException>(() => new ArchiveService(
            storePath: Path.Combine(Path.GetTempPath(), "restricted-" + Guid.NewGuid().ToString("N") + ".json"),
            enableTranscriptSearchIndex: false,
            codexSessionsRoot: "relative/codex",
            claudeSessionsRoot: Path.Combine(Path.GetTempPath(), "claude"),
            codexStateDbPath: Path.Combine(Path.GetTempPath(), "state.sqlite"),
            restrictTranscriptSources: true));
    }

    // ---- frozen backup index files -------------------------------------------------------------------

    private static string IndexLine(string id, string name) =>
        "{\"id\":\"" + id + "\",\"thread_name\":\"" + name + "\",\"updated_at\":\"2026-05-21T00:00:00Z\"}";

    private static (ArchiveService Service, string Root, string BackupOne, string BackupTwo) BackupIndexArchive()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-titles-" + Guid.NewGuid().ToString("N"));
        var backupOne = Path.Combine(root, "repair-backups", "old-1", "session_index.jsonl");
        var backupTwo = Path.Combine(root, "repair-backups", "old-2", "session_index.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(backupOne)!);
        Directory.CreateDirectory(Path.GetDirectoryName(backupTwo)!);
        File.WriteAllText(Path.Combine(root, "session_index.jsonl"), IndexLine("live-id", "Live Title"));
        File.WriteAllText(backupOne, IndexLine("backup-one", "Backup One"));
        File.WriteAllText(backupTwo, IndexLine("backup-two", "Backup Two"));
        var service = new ArchiveService(
            storePath: Path.Combine(root, "app-store.json"),
            enableTranscriptSearchIndex: false,
            codexStateDbPath: Path.Combine(root, "state_5.sqlite"));
        return (service, root, backupOne, backupTwo);
    }

    // A merge cycle that imports ids re-reads the title sources every cycle. The repair-backup index
    // files are frozen history, so each must be parsed once per process, not once per cycle.
    [TestMethod]
    public void MergeTitleLoad_ParsesEachBackupIndexOnce()
    {
        var (service, root, _, _) = BackupIndexArchive();
        try
        {
            for (var cycle = 0; cycle < 5; cycle++)
            {
                Assert.AreEqual("Live Title", service.TitleForTesting("live-id"));
                Assert.AreEqual("Backup One", service.TitleForTesting("backup-one"));
                Assert.AreEqual("Backup Two", service.TitleForTesting("backup-two"));
            }

            Assert.AreEqual(
                2,
                service.BackupIndexFilesRead,
                "each frozen backup index is parsed once per process, not once per merge cycle");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public void MergeTitleLoad_ReReadsABackupIndexThatChanged()
    {
        var (service, root, backupOne, backupTwo) = BackupIndexArchive();
        try
        {
            Assert.AreEqual("Backup One", service.TitleForTesting("backup-one"));
            Assert.AreEqual(2, service.BackupIndexFilesRead);

            // A size change: the file is re-parsed and both its old and new ids resolve.
            File.WriteAllText(
                backupOne,
                IndexLine("backup-one", "Backup One Renamed") + "\n" + IndexLine("backup-three", "Backup Three"));
            File.SetLastWriteTimeUtc(backupOne, DateTime.UtcNow.AddSeconds(5));
            Assert.AreEqual("Backup One Renamed", service.TitleForTesting("backup-one"));
            Assert.AreEqual("Backup Three", service.TitleForTesting("backup-three"));
            Assert.AreEqual(3, service.BackupIndexFilesRead, "only the changed backup is re-parsed");

            // An mtime-only change (same bytes) must still be re-read rather than served stale.
            var before = service.BackupIndexFilesRead;
            File.SetLastWriteTimeUtc(backupTwo, DateTime.UtcNow.AddSeconds(9));
            Assert.AreEqual("Backup Two", service.TitleForTesting("backup-two"));
            Assert.AreEqual(before + 1, service.BackupIndexFilesRead, "an mtime-only change is re-read");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [TestMethod]
    public async Task RestrictedMode_IgnoresPersistedSourcesAndNeverAbsorbsBundledHistory()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-restricted-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var codex = Path.Combine(root, "codex");
            var claude = Path.Combine(root, "claude");
            Directory.CreateDirectory(codex);
            Directory.CreateDirectory(claude);
            var service = RestrictedArchive(root);
            service.Store.Settings.Sources.Add(new SessionSource { Tool = "claude", Root = Path.Combine(root, "foreign") });

            var sources = service.EffectiveSources();
            CollectionAssert.AreEquivalent(
                new[] { codex, claude },
                sources.Select(source => source.Root).ToList());
            Assert.IsFalse(sources.Any(source => source.Root.Contains("foreign", StringComparison.OrdinalIgnoreCase)));

            // Restricted mode is not allowed to absorb the bundled demo history either.
            var scan = await service.ScanDiskAsync();
            Assert.AreEqual(0, scan.Bundled.Count);
        }
        finally { try { Directory.Delete(root, recursive: true); } catch { } }
    }

    [TestMethod]
    public async Task RestrictedMode_RejectsAStoredSessionPathOutsideTheConfiguredRoots()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-restricted-path-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "codex"));
            Directory.CreateDirectory(Path.Combine(root, "claude"));
            var storePath = Path.Combine(root, "app-store.json");
            var data = new AppStoreData();
            data.Sessions["escapee"] = new ArchiveSession
            {
                Id = "escapee",
                Tool = "codex",
                SourcePath = Path.Combine(Path.GetTempPath(), "outside-" + Guid.NewGuid().ToString("N") + ".jsonl"),
            };
            await File.WriteAllTextAsync(storePath, JsonSerializer.Serialize(data));

            var service = new ArchiveService(
                storePath: storePath,
                enableTranscriptSearchIndex: false,
                codexSessionsRoot: Path.Combine(root, "codex"),
                claudeSessionsRoot: Path.Combine(root, "claude"),
                codexStateDbPath: Path.Combine(root, "state_5.sqlite"),
                restrictTranscriptSources: true);
            await Assert.ThrowsExactlyAsync<InvalidDataException>(() => service.LoadStoreStateAsync());
        }
        finally { try { Directory.Delete(root, recursive: true); } catch { } }
    }

    // S1 drift guard: an already-capped transcript that only grows must produce EXACTLY what a cold,
    // full parse of the same file produces - and it must actually take the incremental path (cache
    // hit), not silently fall back. Compares the two parses field-by-field.
    [TestMethod]
    public async Task CappedTranscript_TailAppend_ReusesFrozenForwardResultIdentically()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-s1-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "capped.jsonl");
        var source = new SessionSource { Tool = "claude", Root = root };
        try
        {
            // More than MaxLinesPerSession (6000) lines, so the forward pass caps and its result freezes.
            var head = new StringBuilder();
            for (var i = 0; i < 6500; i++)
            {
                var role = i % 2 == 0 ? "user" : "assistant";
                head.Append("{\"type\":\"").Append(role).Append("\",\"cwd\":\"/work/").Append(i % 5)
                    .Append("\",\"timestamp\":\"2026-01-01T00:").Append((i / 60 % 60).ToString("D2")).Append(':')
                    .Append((i % 60).ToString("D2")).Append("Z\",\"message\":{\"role\":\"").Append(role)
                    .Append("\",\"content\":[{\"type\":\"text\",\"text\":\"message ").Append(i).Append("\"}]}}\n");
            }
            File.WriteAllText(path, head.ToString());

            var warm = new ArchiveService(storePath: Path.Combine(root, "warm.json"), sourceOverride: new[] { source });
            var first = await warm.ScanDiskAsync();          // full parse; caches the frozen forward result
            Assert.AreEqual(1, first.Disk.Count);
            Assert.AreEqual(1, warm.ClaudeForwardCacheStores, "a capped transcript must populate the forward cache");

            // Grow the file the way a live gateway session does - new tail lines only.
            var tail = new StringBuilder();
            for (var i = 6500; i < 6525; i++)
            {
                var role = i % 2 == 0 ? "user" : "assistant";
                tail.Append("{\"type\":\"").Append(role).Append("\",\"customTitle\":\"Renamed at ").Append(i)
                    .Append("\",\"timestamp\":\"2026-01-02T00:00:").Append((i % 60).ToString("D2"))
                    .Append("Z\",\"message\":{\"role\":\"").Append(role)
                    .Append("\",\"content\":[{\"type\":\"text\",\"text\":\"appended ").Append(i).Append("\"}]}}\n");
            }
            File.AppendAllText(path, tail.ToString());

            var incremental = (await warm.ScanDiskAsync()).Disk.Single();
            Assert.IsTrue(warm.ClaudeForwardCacheHits >= 1, "the second scan must take the incremental path");

            // Cold reference: a fresh service re-parses the same (appended) file from scratch.
            var cold = new ArchiveService(storePath: Path.Combine(root, "cold.json"), sourceOverride: new[] { source });
            var reference = (await cold.ScanDiskAsync()).Disk.Single();
            Assert.AreEqual(0, cold.ClaudeForwardCacheHits);

            Assert.AreEqual(reference.Id, incremental.Id);
            Assert.AreEqual(reference.Title, incremental.Title);
            Assert.AreEqual(reference.CreatedAt, incremental.CreatedAt);
            Assert.AreEqual(reference.UpdatedAt, incremental.UpdatedAt);
            Assert.AreEqual(reference.Workspace, incremental.Workspace);
            Assert.AreEqual(reference.MessageCount, incremental.MessageCount);
            Assert.AreEqual(reference.FirstUserMessage, incremental.FirstUserMessage);
            Assert.AreEqual(reference.LastUserMessage, incremental.LastUserMessage);
            Assert.AreEqual(reference.UserMessageCount, incremental.UserMessageCount);
            CollectionAssert.AreEqual(
                reference.Messages.Select(m => m.Text).ToList(),
                incremental.Messages.Select(m => m.Text).ToList(),
                "the reused forward result must not change the message window");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // The guard must reject a file whose capped prefix changed, so a rewrite is always re-parsed in full
    // rather than served from a stale frozen result.
    [TestMethod]
    public async Task CappedTranscript_RewrittenPrefix_FallsBackToFullParse()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-s1-rewrite-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "capped.jsonl");
        var source = new SessionSource { Tool = "claude", Root = root };
        try
        {
            string Build(string tag)
            {
                var sb = new StringBuilder();
                for (var i = 0; i < 6500; i++)
                {
                    var role = i % 2 == 0 ? "user" : "assistant";
                    sb.Append("{\"type\":\"").Append(role).Append("\",\"cwd\":\"/").Append(tag)
                      .Append("\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"message\":{\"role\":\"").Append(role)
                      .Append("\",\"content\":[{\"type\":\"text\",\"text\":\"").Append(tag).Append(' ').Append(i)
                      .Append("\"}]}}\n");
                }
                return sb.ToString();
            }

            File.WriteAllText(path, Build("original"));
            var service = new ArchiveService(storePath: Path.Combine(root, "store.json"), sourceOverride: new[] { source });
            await service.ScanDiskAsync();
            Assert.AreEqual(1, service.ClaudeForwardCacheStores);

            // Rewrite the head (same length, same file) - the cached prefix hash no longer matches.
            File.WriteAllText(path, Build("rewritten"));
            var rescanned = (await service.ScanDiskAsync()).Disk.Single();

            Assert.AreEqual(0, service.ClaudeForwardCacheHits, "a changed prefix must not hit the cache");
            Assert.AreEqual("/rewritten", rescanned.Workspace, "the full re-parse must reflect the new prefix");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // T1 gate: a live transcript that grows by a small append must cost a small read. Before this the tail
    // parser re-read a fixed 8 MB window every cycle no matter how little had been appended; now it reads
    // only the bytes past the previous window, plus a couple of KB of boundary guard.
    [TestMethod]
    public async Task CappedTranscript_SmallAppend_ReadsOnlyTheAppend()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-t1-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "capped.jsonl");
        var source = new SessionSource { Tool = "claude", Root = root };
        try
        {
            var head = new StringBuilder();
            for (var i = 0; i < 6500; i++)
            {
                var role = i % 2 == 0 ? "user" : "assistant";
                head.Append("{\"type\":\"").Append(role).Append("\",\"cwd\":\"/work\",\"timestamp\":\"2026-01-01T00:00:00Z\",")
                    .Append("\"message\":{\"role\":\"").Append(role).Append("\",\"content\":[{\"type\":\"text\",\"text\":\"message ")
                    .Append(i).Append("\"}]}}\n");
            }
            File.WriteAllText(path, head.ToString());

            var warm = new ArchiveService(storePath: Path.Combine(root, "warm.json"), sourceOverride: new[] { source });
            await warm.ScanDiskAsync();          // cold: reads the prefix + a full tail window

            var before = PerfCounters.Snapshot()["transcriptBytesRead"];
            var tailBefore = ArchiveService.TailBytesRead;

            // A ~1 KB append, the size of a real new turn.
            var padding = new string('x', 1000);
            File.AppendAllText(path,
                "{\"type\":\"assistant\",\"cwd\":\"/work\",\"timestamp\":\"2026-01-02T00:00:00Z\",\"message\":"
                + "{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"" + padding + "\"}]}}\n");

            await warm.ScanDiskAsync();

            var read = PerfCounters.Snapshot()["transcriptBytesRead"] - before;
            var tailRead = ArchiveService.TailBytesRead - tailBefore;
            Assert.IsTrue(warm.ClaudeForwardCacheHits >= 1, "the append must take the incremental path");
            Assert.IsTrue(tailRead < 16 * 1024,
                $"a 1 KB append must cost a few KB of tail read, not the old 8 MB window (read {tailRead} bytes)");
            Assert.IsTrue(read < 16 * 1024,
                $"the whole cycle must read a few KB, not the old 8 MB window (read {read} bytes)");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // T1 gate for the size arm. The line cap alone did not bound the read: live, two transcripts of 48 MB
    // and 44 MB held only ~5,000 lines each, so they never tripped MaxLinesPerSession and were re-parsed
    // IN FULL on every cycle - 93 MB per cycle for two files. A large transcript under the line cap must
    // take the same capped path, so the append is the only per-cycle cost.
    [TestMethod]
    public async Task LargeUncappedTranscript_SmallAppend_ReadsOnlyTheAppend()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-t1-large-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "large.jsonl");
        var source = new SessionSource { Tool = "claude", Root = root };
        try
        {
            // ~15 MB across 2,500 lines: past the forward byte budget, well under the 6,000-line cap.
            var filler = new string('y', 6000);
            var sb = new StringBuilder();
            for (var i = 0; i < 2500; i++)
            {
                var role = i % 2 == 0 ? "user" : "assistant";
                sb.Append("{\"type\":\"").Append(role).Append("\",\"cwd\":\"/work\",\"timestamp\":\"2026-01-01T00:00:00Z\",")
                  .Append("\"message\":{\"role\":\"").Append(role).Append("\",\"content\":[{\"type\":\"text\",\"text\":\"")
                  .Append(i == 0 ? "opening prompt sentinel" : "message " + i + " " + filler)
                  .Append("\"}]}}\n");
            }
            File.WriteAllText(path, sb.ToString());
            Assert.IsTrue(new FileInfo(path).Length > 8 * 1024 * 1024,
                "the fixture must exceed the forward byte budget");

            var warm = new ArchiveService(storePath: Path.Combine(root, "warm.json"), sourceOverride: new[] { source });
            var cold = (await warm.ScanDiskAsync()).Disk.Single();
            Assert.AreEqual(1, warm.ClaudeForwardCacheStores,
                "a large transcript under the line cap must still be frozen into the forward cache");
            StringAssert.Contains(cold.FirstUserMessage, "opening prompt sentinel",
                "capping on bytes must not lose the head facts the reader shows");
            Assert.IsTrue(cold.MessageCount > 0);

            var before = PerfCounters.Snapshot()["transcriptBytesRead"];
            var tailBefore = ArchiveService.TailBytesRead;
            var padding = new string('x', 1000);
            File.AppendAllText(path,
                "{\"type\":\"assistant\",\"cwd\":\"/work\",\"timestamp\":\"2026-01-02T00:00:00Z\",\"message\":"
                + "{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"" + padding + "\"}]}}\n");

            await warm.ScanDiskAsync();

            var read = PerfCounters.Snapshot()["transcriptBytesRead"] - before;
            var tailRead = ArchiveService.TailBytesRead - tailBefore;
            Assert.IsTrue(warm.ClaudeForwardCacheHits >= 1, "the append must take the incremental path");
            Assert.IsTrue(tailRead < 64 * 1024,
                $"a 1 KB append must cost a few KB of tail read (read {tailRead} bytes)");
            Assert.IsTrue(read < 256 * 1024,
                $"the whole cycle must read a few KB, not the 15 MB transcript (read {read} bytes)");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // C1 drift guard, Codex half: an already-capped rollout that only grows must produce EXACTLY what a
    // cold, full parse of the same file produces - and it must take the incremental path, not silently
    // fall back. Mirrors CappedTranscript_TailAppend_ReusesFrozenForwardResultIdentically.
    [TestMethod]
    public async Task CappedCodexRollout_TailAppend_ReusesFrozenForwardResultIdentically()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-c1-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "rollout-c1-drift.jsonl");
        var source = new SessionSource { Tool = "codex", Root = root };
        try
        {
            // More than MaxLinesPerSession (6000) lines, so the forward pass caps and its result freezes.
            var head = new StringBuilder();
            head.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"c1-drift\",\"cwd\":\"z:/proj\"}}\n");
            for (var i = 0; i < 6500; i++)
            {
                var pType = i % 2 == 0 ? "user_message" : "agent_message";
                head.Append("{\"timestamp\":\"2026-01-01T00:").Append((i / 60 % 60).ToString("D2")).Append(':')
                    .Append((i % 60).ToString("D2")).Append("Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"")
                    .Append(pType).Append("\",\"message\":\"message ").Append(i).Append("\"}}\n");
            }
            File.WriteAllText(path, head.ToString());

            var warm = new ArchiveService(storePath: Path.Combine(root, "warm.json"), sourceOverride: new[] { source });
            var first = await warm.ScanDiskAsync();
            Assert.AreEqual(1, first.Disk.Count);
            Assert.AreEqual(1, warm.CodexForwardCacheStores, "a capped rollout must populate the forward cache");

            // Grow the file the way a live Codex rollout does - new tail lines only.
            var tail = new StringBuilder();
            for (var i = 6500; i < 6525; i++)
            {
                var pType = i % 2 == 0 ? "user_message" : "agent_message";
                tail.Append("{\"timestamp\":\"2026-01-02T00:00:").Append((i % 60).ToString("D2"))
                    .Append("Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"").Append(pType)
                    .Append("\",\"message\":\"appended ").Append(i).Append("\"}}\n");
            }
            File.AppendAllText(path, tail.ToString());

            var incremental = (await warm.ScanDiskAsync()).Disk.Single();
            Assert.IsTrue(warm.CodexForwardCacheHits >= 1, "the second scan must take the incremental path");

            // Cold reference: a fresh service re-parses the same (appended) file from scratch.
            var cold = new ArchiveService(storePath: Path.Combine(root, "cold.json"), sourceOverride: new[] { source });
            var reference = (await cold.ScanDiskAsync()).Disk.Single();
            Assert.AreEqual(0, cold.CodexForwardCacheHits);

            Assert.AreEqual(reference.Id, incremental.Id);
            Assert.AreEqual(reference.Title, incremental.Title);
            Assert.AreEqual(reference.CreatedAt, incremental.CreatedAt);
            Assert.AreEqual(reference.UpdatedAt, incremental.UpdatedAt);
            Assert.AreEqual(reference.Workspace, incremental.Workspace);
            Assert.AreEqual(reference.MessageCount, incremental.MessageCount);
            Assert.AreEqual(reference.FirstUserMessage, incremental.FirstUserMessage);
            Assert.AreEqual(reference.LastUserMessage, incremental.LastUserMessage);
            Assert.AreEqual(reference.UserMessageCount, incremental.UserMessageCount);
            CollectionAssert.AreEqual(
                reference.Messages.Select(m => m.Text).ToList(),
                incremental.Messages.Select(m => m.Text).ToList(),
                "the reused forward result must not change the message window");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // The guard must reject a rollout whose capped prefix changed, so a rewrite is always re-parsed in
    // full rather than served from a stale frozen result.
    [TestMethod]
    public async Task CappedCodexRollout_RewrittenPrefix_FallsBackToFullParse()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-c1-rewrite-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "rollout-c1-rewrite.jsonl");
        var source = new SessionSource { Tool = "codex", Root = root };
        try
        {
            string Build(string tag)
            {
                var sb = new StringBuilder();
                sb.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"c1-rewrite\",\"cwd\":\"z:/").Append(tag).Append("\"}}\n");
                for (var i = 0; i < 6500; i++)
                {
                    var pType = i % 2 == 0 ? "user_message" : "agent_message";
                    sb.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"")
                      .Append(pType).Append("\",\"message\":\"").Append(tag).Append(' ').Append(i).Append("\"}}\n");
                }
                return sb.ToString();
            }

            File.WriteAllText(path, Build("original"));
            var service = new ArchiveService(storePath: Path.Combine(root, "store.json"), sourceOverride: new[] { source });
            await service.ScanDiskAsync();
            Assert.AreEqual(1, service.CodexForwardCacheStores);

            // Rewrite the head (same length, same file) - the cached prefix hash no longer matches.
            File.WriteAllText(path, Build("rewritten"));
            var rescanned = (await service.ScanDiskAsync()).Disk.Single();

            Assert.AreEqual(0, service.CodexForwardCacheHits, "a changed prefix must not hit the cache");
            Assert.AreEqual("z:/rewritten", rescanned.Workspace, "the full re-parse must reflect the new prefix");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // C1 gate, size arm: a Codex rollout under the line cap but past the forward byte budget must still be
    // frozen, and a small append must then cost a small read. Before this the codex parse stopped on lines
    // alone, so such a rollout was re-read IN FULL every cycle and never entered the forward cache.
    [TestMethod]
    public async Task LargeUncappedCodexRollout_SmallAppend_ReadsOnlyTheAppend()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-c1-large-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, "rollout-c1-large.jsonl");
        var source = new SessionSource { Tool = "codex", Root = root };
        try
        {
            // ~15 MB across 2,500 lines: past the forward byte budget, well under the 6,000-line cap.
            var filler = new string('y', 6000);
            var sb = new StringBuilder();
            sb.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"c1-large\",\"cwd\":\"z:/proj\"}}\n");
            for (var i = 0; i < 2500; i++)
            {
                var pType = i % 2 == 0 ? "user_message" : "agent_message";
                sb.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"")
                  .Append(pType).Append("\",\"message\":\"")
                  .Append(i == 0 ? "opening prompt sentinel" : "message " + i + " " + filler)
                  .Append("\"}}\n");
            }
            File.WriteAllText(path, sb.ToString());
            Assert.IsTrue(new FileInfo(path).Length > 8 * 1024 * 1024,
                "the fixture must exceed the forward byte budget");

            var warm = new ArchiveService(storePath: Path.Combine(root, "warm.json"), sourceOverride: new[] { source });
            var cold = (await warm.ScanDiskAsync()).Disk.Single();
            Assert.AreEqual(1, warm.CodexForwardCacheStores,
                "a large rollout under the line cap must still be frozen into the forward cache");
            StringAssert.Contains(cold.FirstUserMessage, "opening prompt sentinel",
                "capping on bytes must not lose the head facts the reader shows");
            Assert.IsTrue(cold.MessageCount > 0);

            var before = PerfCounters.Snapshot()["transcriptBytesRead"];
            var tailBefore = ArchiveService.TailBytesRead;
            var padding = new string('x', 1000);
            File.AppendAllText(path,
                "{\"timestamp\":\"2026-01-02T00:00:00Z\",\"type\":\"event_msg\",\"payload\":"
                + "{\"type\":\"agent_message\",\"message\":\"" + padding + "\"}}\n");

            await warm.ScanDiskAsync();

            var read = PerfCounters.Snapshot()["transcriptBytesRead"] - before;
            var tailRead = ArchiveService.TailBytesRead - tailBefore;
            Assert.IsTrue(warm.CodexForwardCacheHits >= 1, "the append must take the incremental path");
            Assert.IsTrue(tailRead < 64 * 1024,
                $"a 1 KB append must cost a few KB of tail read (read {tailRead} bytes)");
            Assert.IsTrue(read < 256 * 1024,
                $"the whole cycle must read a few KB, not the 15 MB rollout (read {read} bytes)");
        }
        finally { try { Directory.Delete(root, true); } catch { } }
    }

    // Read gate (title load): a merge must not re-read the codex state db's whole `threads` table. In
    // production that table is ~63 MB across ~3,600 rows because every row carries the thread's first
    // prompt in title/preview/first_user_message, so the full scan cost ~45 MB of read every ~14 s while a
    // live session appended - the burst this lane was told to attribute and remove. A merge imports a
    // handful of ids, so it must materialise only those rows.
    [TestMethod]
    public async Task MergeCycle_ReadsOnlyTheImportedThreadsTitleRow()
    {
        var root = Path.Combine(Path.GetTempPath(), "clr-titlegate-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var dbPath = Path.Combine(root, "state_5.sqlite");
        const string id = "019f0d3e-1111-2222-3333-444455556666";
        var rollout = Path.Combine(root, "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
        try
        {
            // A fat `threads` table: the one real thread plus thousands of unrelated rows, each carrying the
            // prompt-sized payload production rows carry.
            var fat = new string('T', 7000);
            using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath }.ToString()))
            {
                conn.Open();
                using (var create = conn.CreateCommand())
                {
                    create.CommandText =
                        "create table threads (id text primary key, title text, updated_at_ms integer,"
                        + " updated_at integer, preview text, first_user_message text);";
                    create.ExecuteNonQuery();
                }
                using var insert = conn.CreateCommand();
                insert.CommandText = "insert into threads values ($id, $title, $ms, $s, $preview, $first);";
                var pId = insert.Parameters.Add("$id", SqliteType.Text);
                var pTitle = insert.Parameters.Add("$title", SqliteType.Text);
                var pMs = insert.Parameters.Add("$ms", SqliteType.Integer);
                var pS = insert.Parameters.Add("$s", SqliteType.Integer);
                var pPreview = insert.Parameters.Add("$preview", SqliteType.Text);
                var pFirst = insert.Parameters.Add("$first", SqliteType.Text);
                for (var i = 0; i < 2000; i++)
                {
                    pId.Value = i == 0 ? id : "019f0d3e-0000-0000-0000-" + i.ToString("D12");
                    pTitle.Value = i == 0 ? "title from the state db" : "unrelated thread " + i + " " + fat;
                    pMs.Value = 1_700_000_000_000L + i;
                    pS.Value = 1_700_000_000L + i;
                    pPreview.Value = fat;
                    pFirst.Value = fat;
                    insert.ExecuteNonQuery();
                }
            }
            Assert.IsTrue(new FileInfo(dbPath).Length > 8 * 1024 * 1024,
                "the fixture state db must be large enough that a full scan is unmistakable");

            var sb = new StringBuilder();
            sb.Append("{\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"")
              .Append(id).Append("\",\"cwd\":\"z:/proj\"}}\n");
            sb.Append("{\"timestamp\":\"2026-01-01T00:00:01Z\",\"type\":\"event_msg\",\"payload\":"
                + "{\"type\":\"user_message\",\"message\":\"opening prompt\"}}\n");
            File.WriteAllText(rollout, sb.ToString());

            var service = new ArchiveService(
                storePath: Path.Combine(root, "app-store.json"),
                enableTranscriptSearchIndex: false,
                sourceOverride: new[] { new SessionSource { Tool = "codex", Root = root } },
                codexStateDbPath: dbPath);

            await service.SyncFromDiskAsync();   // cold: import the rollout and apply its title

            Assert.AreEqual("title from the state db", service.Store.Sessions[id].Title,
                "the state db title must still be applied to the imported session");
            Assert.IsTrue(service.ThreadTitleRowsRead <= 8,
                $"a cold merge must read only the imported row, not the whole table (rows {service.ThreadTitleRowsRead})");

            var rowsBefore = service.ThreadTitleRowsRead;
            var titleBytesBefore = service.ThreadTitleBytesRead;
            var transcriptBefore = PerfCounters.Snapshot()["transcriptBytesRead"];

            // One ~1 KB append - the shape of a live session's next turn.
            File.AppendAllText(rollout,
                "{\"timestamp\":\"2026-01-01T00:00:02Z\",\"type\":\"event_msg\",\"payload\":"
                + "{\"type\":\"agent_message\",\"message\":\"" + new string('x', 1000) + "\"}}\n");
            await service.SyncFromDiskAsync();   // the cycle that used to re-scan the whole table

            var rows = service.ThreadTitleRowsRead - rowsBefore;
            var titleBytes = service.ThreadTitleBytesRead - titleBytesBefore;
            var transcriptBytes = PerfCounters.Snapshot()["transcriptBytesRead"] - transcriptBefore;
            Assert.IsTrue(rows <= 8,
                $"an append cycle must read only the imported row, not all 2,000 (rows {rows})");
            Assert.IsTrue(transcriptBytes + titleBytes < 1024 * 1024,
                $"a cycle with one small append must read under 1 MB (transcript {transcriptBytes} + titles {titleBytes})");

            // The gate, verbatim: a cycle with no appends and no client requests reads less than 1 MB.
            var idleTranscriptBefore = PerfCounters.Snapshot()["transcriptBytesRead"];
            var idleRowsBefore = service.ThreadTitleRowsRead;
            var idleTitleBytesBefore = service.ThreadTitleBytesRead;
            await service.MergeScanAsync(
                new DiskScan(new List<ArchiveSession>(), new List<ArchiveSession>()), refreshList: false);
            var idleBytes = PerfCounters.Snapshot()["transcriptBytesRead"] - idleTranscriptBefore
                + service.ThreadTitleBytesRead - idleTitleBytesBefore;
            Assert.IsTrue(idleBytes < 1024 * 1024,
                $"an idle cycle must read under 1 MB (read {idleBytes} bytes)");
            Assert.AreEqual(idleRowsBefore, service.ThreadTitleRowsRead, "an idle cycle must read no title rows");
        }
        finally { SqliteConnection.ClearAllPools(); try { Directory.Delete(root, true); } catch { } }
    }
}
