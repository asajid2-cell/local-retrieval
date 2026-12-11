using System.Collections.ObjectModel;
using System.Diagnostics;
using CodexLocalRetrieval.Core.Models;
using CodexLocalRetrieval.Core.Remote;
using CodexLocalRetrieval.Core.Services;

namespace CodexLocalRetrieval.Native.Tests;

// HAR-43 / HAR-37. GET /api/discovery/chats?q=<a token nothing contains> returned total=117 with unrelated
// rows and took ~30 s, against ~1.1 s for the unfiltered first page. The live archive runs with the
// transcript search index ON, and the list path sent q through ArchiveService.Search -> UnifiedSearchAsync,
// which (a) starts/consults the transcript index, (b) merges DeepSearchLegacy's FUZZY any-term /
// loose-subsequence hits into the result, so a token that exists nowhere still "matched" any chat whose
// capped text happened to contain its letters in order, and (c) costs a full fuzzy pass over every chat.
// The list path must instead stay on the in-memory projection (an every-term substring filter) and say
// honestly that that is all it covered; the deep transcript scan is the separate /search route.
[TestClass]
public sealed class DiscoveryTextSearchTests
{
    private sealed class Fixture : IDisposable
    {
        public readonly string Root = Path.Combine(Path.GetTempPath(), "discovery-q-" + Guid.NewGuid().ToString("N"));
        public readonly ArchiveService Archive;
        public readonly DiscoveryApi Api;

        public Fixture(int filler = 0)
        {
            Directory.CreateDirectory(Root);
            var empty = Path.Combine(Root, "sources");
            Directory.CreateDirectory(empty);
            // The live shape: transcript search index ON. Sources point at an empty private directory so
            // nothing on this machine can be scanned.
            Archive = new ArchiveService(
                useBundledStore: true,
                enableTranscriptSearchIndex: true,
                transcriptSearchIndexPath: Path.Combine(Root, "search-index.sqlite"),
                sourceOverride: new[] { new SessionSource { Tool = "claude", Root = empty } },
                codexAccountsRoot: Path.Combine(Root, "no-accounts"));

            Add("apple", "Apple pie recipe", "we baked an apple pie with cinnamon and nothing else");
            Add("banana", "Banana bread", "the banana bread needs ripe bananas and walnuts");
            // Its letters contain z z z q q q n o t a t h i n g IN ORDER (a loose subsequence of the query
            // below) although the token itself appears nowhere - exactly what a fuzzy merge matches.
            Add("decoy", "Quiet decoy", "zzz qqq not a thing at all, just scattered letters");
            for (var i = 0; i < filler; i++)
                Add("f" + i, "Filler chat " + i, string.Join(' ', Enumerable.Repeat("lorem ipsum dolor sit amet quartz zebra", 150)));
            Api = new DiscoveryApi(Archive, _ => true);
        }

        private void Add(string id, string title, string text)
        {
            Archive.Store.Sessions[id] = new ArchiveSession
            {
                Id = id,
                Title = title,
                Tool = "claude",
                UpdatedAt = "2026-08-02T10:00:00Z",
                CreatedAt = "2026-08-02T10:00:00Z",
                Workspace = Path.Combine(Root, "ws", id),
                WorkspaceName = id,
                SourcePath = Path.Combine(Root, id + ".jsonl"),
                UserMessageCount = 5,
                MessageCount = 10,
                Text = text,
                Tags = new ObservableCollection<string>(new[] { "archive" }),
            };
        }

        public void Dispose()
        {
            try { Directory.Delete(Root, recursive: true); } catch { }
        }
    }

    private const string Nonexistent = "zzzqqqnotathing";

    [TestMethod]
    public void Chats_NonexistentToken_ReturnsNothing()
    {
        using var f = new Fixture();
        var page = f.Api.Chats(new DiscoveryQuery(Q: Nonexistent, ShowHidden: true));
        Assert.AreEqual(0, page.Total, "rows: " + string.Join(",", page.Rows.Select(r => r.Id)));
        Assert.AreEqual(0, page.Rows.Count);
    }

    [TestMethod]
    public void Facets_NonexistentToken_CountsNothing()
    {
        using var f = new Fixture();
        var facets = f.Api.Facets(new DiscoveryQuery(Q: Nonexistent, ShowHidden: true));
        Assert.AreEqual(0, facets.Total);
        Assert.AreEqual(0, facets.Tags.Count);
    }

    [TestMethod]
    public void Chats_RealToken_StillFindsItsChatAndOnlyThat()
    {
        using var f = new Fixture();
        var page = f.Api.Chats(new DiscoveryQuery(Q: "walnuts", ShowHidden: true));
        CollectionAssert.AreEqual(new[] { "banana" }, page.Rows.Select(r => r.Id).ToArray());
        // Every term must match (AND), case-insensitively, against title/text/path/workspace/tags.
        Assert.AreEqual(1, f.Api.Chats(new DiscoveryQuery(Q: "BANANA Bread", ShowHidden: true)).Total);
        Assert.AreEqual(0, f.Api.Chats(new DiscoveryQuery(Q: "banana pie", ShowHidden: true)).Total);
    }

    [TestMethod]
    public void Chats_TitleHitOutranksTextOnlyHit_AndOtherFiltersStillApply()
    {
        using var f = new Fixture();
        f.Archive.Store.Sessions["banana"].Text += " apple";
        var page = f.Api.Chats(new DiscoveryQuery(Q: "apple", ShowHidden: true));
        CollectionAssert.AreEqual(new[] { "apple", "banana" }, page.Rows.Select(r => r.Id).ToArray());
        f.Archive.Store.Sessions["apple"].Tool = "codex";
        var claudeOnly = f.Api.Chats(new DiscoveryQuery(Q: "apple", Agent: "claude", ShowHidden: true));
        CollectionAssert.AreEqual(new[] { "banana" }, claudeOnly.Rows.Select(r => r.Id).ToArray());
    }

    [TestMethod]
    public void Chats_QueryList_NeverTouchesTheTranscriptIndex_AndReportsItsOwnCoverage()
    {
        using var f = new Fixture();
        var trace = new List<string>();
        var previous = PerfCounters.Trace;
        PerfCounters.Trace = line => { lock (trace) trace.Add(line); };
        try
        {
            var page = f.Api.Chats(new DiscoveryQuery(Q: "banana", ShowHidden: true));
            var facets = f.Api.Facets(new DiscoveryQuery(Q: "banana", ShowHidden: true));
            Thread.Sleep(300);   // an index build, if one were started, would have begun by now
            Assert.AreEqual(1, page.Total);
            Assert.AreEqual(1, facets.Total);
            lock (trace)
                Assert.IsFalse(trace.Any(l => l.StartsWith("search.index") || l.StartsWith("search.legacy") || l.StartsWith("index sync")),
                    "a list query must not run the transcript search: " + string.Join(" | ", trace));
            Assert.IsFalse(File.Exists(f.Archive.TranscriptSearchDatabasePath),
                "a list query must not start building the transcript index");

            foreach (var coverage in new[] { page.Coverage, facets.Coverage })
            {
                Assert.IsNotNull(coverage);
                Assert.IsFalse(coverage!.Complete, "an in-memory list covers metadata and cached text, not transcripts");
                Assert.IsFalse(coverage.ExhaustiveFallbackComplete);
                StringAssert.Contains(coverage.Message, "transcript");
            }
        }
        finally { PerfCounters.Trace = previous; }
    }

    [TestMethod]
    public void Chats_QueryOverManyChats_StaysWithinAnInMemoryTimeBudget()
    {
        using var f = new Fixture(filler: 1500);
        var watch = Stopwatch.StartNew();
        var page = f.Api.Chats(new DiscoveryQuery(Q: Nonexistent + "x" + Nonexistent, ShowHidden: true));
        var facets = f.Api.Facets(new DiscoveryQuery(Q: Nonexistent + "x" + Nonexistent, ShowHidden: true));
        watch.Stop();
        Assert.AreEqual(0, page.Total);
        Assert.AreEqual(0, facets.Total);
        // 1,500 chats x ~6 KB of capped text, filtered by substring: milliseconds. The fuzzy path took
        // tens of seconds on the live archive; a generous ceiling still catches that regression.
        Assert.IsTrue(watch.ElapsedMilliseconds < 3000, "list query took " + watch.ElapsedMilliseconds + " ms");
    }
}
