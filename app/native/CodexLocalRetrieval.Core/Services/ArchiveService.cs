using System.Collections.Concurrent;
using System.Collections.ObjectModel;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using CodexLocalRetrieval.Core.Agents;
using CodexLocalRetrieval.Core.Memory;
using CodexLocalRetrieval.Core.Models;
using CodexLocalRetrieval.Core.Remote;
using Microsoft.Data.Sqlite;

namespace CodexLocalRetrieval.Core.Services;

internal sealed class StoreGenerationConflictException(long expected, long actual)
    : IOException($"The app store changed in another process (expected generation {expected}, found {actual}).")
{
    public long Expected { get; } = expected;
    public long Actual { get; } = actual;
}

public sealed partial class ArchiveService
{
    public const string NativeLaunchMode = "native";
    public const string GatewayLaunchMode = "gateway";
    // Legacy launch modes: an old fork persisted with a deepseek/luna marker. These no longer select a
    // distinct launcher; they resume through the Gateway (cc) build now; the constants and predicates
    // remain so stored data is recognized.
    public const string DeepSeekLaunchMode = "deepseek";
    public const string LunaLaunchMode = "luna";

    private const int CurrentIndexVersion = 17; // bump on any parser change to force a full re-parse
    // The reader keeps the MOST RECENT messages (not the oldest), so a long chat opens on its latest
    // turns. The first prompt is still captured for the title before this window is applied.
    private const int RecentMessageWindow = 600;
    private const int MaxLinesPerSession = 6_000;
    private const int MaxLineChars = 512_000;
    // How far into a transcript to look for the first real prompt when correcting a stored title. The
    // line bound is the parser's own, so a corrected title is the one a re-parse would produce. It is
    // normally the first few lines, but a chat that opens with a compaction summary can carry that for a
    // while: the worst measured case has its first real prompt 3,148 lines and 29.9 MB in. The byte
    // bound is a guard for transcripts whose lines run near the 512k line cap.
    private const long MaxTitleHeadBytes = 32 * 1024 * 1024;
    // Final-record probe window. The last line is the only thing that check needs, and a live transcript
    // can be hundreds of MB, so the whole file is no longer re-read to find its own tail.
    private const int FinalRecordProbeBytes = 64 * 1024;
    // Ceiling on the backward scan the probe falls back to when the final line is at or past the probe
    // window. Bounded so a hundreds-of-MB live transcript is never drained to examine its own last line.
    private const int FinalRecordSlowBudgetBytes = 1024 * 1024;
    private const int ClaudeTailBytes = 8 * 1024 * 1024;
    private const int CodexTailBytes = 8 * 1024 * 1024;
    // Byte budget for the Claude forward pass. The line cap alone does not bound the read: a transcript
    // can hold fewer than MaxLinesPerSession lines and still be tens or hundreds of MB (measured live:
    // 48 MB across 5,831 lines), and such a file used to be re-parsed IN FULL on every cycle because it
    // never tripped the line cap and so never entered the S1 forward cache. Stopping on bytes as well
    // routes those files through the same capped path (tail window + frozen forward values), so a cold
    // parse costs about this budget plus the tail window and every later cycle costs only the append.
    private const int ClaudeForwardReadBudgetBytes = 8 * 1024 * 1024;
    // The same byte arm for Codex rollouts. Codex's core parse stopped on the line cap alone, so a large
    // rollout holding fewer than MaxLinesPerSession lines - the exact shape a live Codex session produces -
    // was re-read in full on every cycle and never entered a forward cache. Stopping on bytes too routes it
    // through the same capped path, so only the appended bytes are read after the first cold parse.
    private const int CodexForwardReadBudgetBytes = 8 * 1024 * 1024;
    // Above this prefix length the periodic whole-prefix re-hash is skipped and the cheap boundary hash
    // at the prefix edge is the only guard. Re-hashing a 600 MB prefix every 30 hits was a multi-MB/s
    // read on its own; the boundary hash still catches the append-time rewrite this cache must reject.
    // The trade-off is explicit: for a prefix above this length, an edit that rewrites bytes in the
    // MIDDLE of the prefix - leaving the seam and the file length intact - is NOT caught by the periodic
    // re-hash (it never runs) and NOT caught by the boundary hash (the seam is unchanged), so the frozen
    // forward values would survive it. This is accepted because it requires a same-length, seam-preserving
    // in-place rewrite of a multi-MB transcript, which no writer in this system performs: transcripts are
    // append-only, and the two rewriters (branch/entrypoint) replace the file rather than edit it in place.
    private const long FullForwardVerifyMaxBytes = 8 * 1024 * 1024;
    private const int SearchTextCap = 6_000; // capped, in-memory searchable text per session (full content lazy-loads)
    private static string CapText(string s) => string.IsNullOrEmpty(s) || s.Length <= SearchTextCap ? s : s[^SearchTextCap..];

    // Keep the content preview only for the newest chats. The scan re-parses whatever changed, so
    // without this the preview set grows back to the whole corpus within days of normal use.
    private static void PruneSessionText(IEnumerable<ArchiveSession> sessions)
    {
        var holders = new List<ArchiveSession>();
        foreach (var session in sessions)
            if (!string.IsNullOrEmpty(session.Text)) holders.Add(session);
        if (holders.Count <= RetainedSessionTextCount) return;
        holders.Sort(static (left, right) => string.CompareOrdinal(right.UpdatedAt, left.UpdatedAt));
        for (var index = RetainedSessionTextCount; index < holders.Count; index++)
            holders[index].Text = "";
    }

    // How many of the newest chats keep their in-memory content preview. Measured live: ~10,000 chats
    // holding a 6,000-char preview was ~84 MB of strings, and that same text made app-store.json 61 MB
    // of a 64 MB payload rewritten on every sync. The preview exists to answer a filter pass and the
    // recent-chat list without touching a transcript; content search over the rest of the corpus is
    // the transcript index's job. Dropping a preview only costs one re-parse when a chat is opened.
    private const int RetainedSessionTextCount = 300;
    private const int MaxDiskSearchParallelism = 4;
    private const long MaxDiskSearchBytesPerFile = 128L * 1024 * 1024;
    private const int StoreLockAttempts = 1200;
    private const int StoreLockRetryDelayMilliseconds = 25;

    // The last / first USER message in a full transcript, collapsed to a single capped line — used as the row
    // title for the "last/first user message" sorts (computed at parse time, persisted on the session).
    private static string OneLine(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return "";
        var line = s.Replace("\r", " ").Replace("\n", " ").Trim();
        while (line.Contains("  ")) line = line.Replace("  ", " ");
        return line.Length <= 200 ? line : line[..200];
    }
    private static string LastUserText(IEnumerable<ArchiveMessage> messages) =>
        OneLine(messages.LastOrDefault(m => string.Equals(m.Role, "user", StringComparison.OrdinalIgnoreCase))?.Text);
    private static string FirstUserText(IEnumerable<ArchiveMessage> messages) =>
        OneLine(messages.FirstOrDefault(IsRealUserMessage)?.Text);
    // A REAL user prompt (your turn) — not a tool result (Claude files those as role=user) and not empty.
    private static bool IsRealUserMessage(ArchiveMessage m) =>
        string.Equals(m.Role, "user", StringComparison.OrdinalIgnoreCase)
        && m.EffectiveKind != "tool"
        && !string.IsNullOrWhiteSpace(m.Text) && m.Text.Trim().Length > 1;
    private static int UserMsgCount(IEnumerable<ArchiveMessage> messages) => messages.Count(IsRealUserMessage);

    // Read a transcript WITHOUT ever blocking the agent that owns it. A live claude/codex holds its
    // transcript open for append; opening it with the default FileShare.Read DENIES that append — and
    // (verified empirically) the agent does NOT error, it SILENTLY DROPS the turn, losing it forever.
    // Every read of a file an agent might be writing MUST use ReadWrite|Delete sharing. Use these.
    public static string SafeReadAllText(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var sr = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return sr.ReadToEnd();
    }

    public static IEnumerable<string> SafeReadLines(string path, bool captureOpeningLength = false)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var openingLength = fs.Length;
        using var limited = captureOpeningLength ? new ReadLimitStream(fs, openingLength) : null;
        using var sr = new StreamReader((Stream?)limited ?? fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var reader = new BoundedTextLineReader(
            sr,
            MaxLineChars,
            discardOversizedLine: true);
        while (true)
        {
            string? line;
            try { line = reader.ReadLine(); }
            catch (InvalidDataException) { continue; }
            if (line is null)
            {
                if (captureOpeningLength && fs.Position < openingLength)
                    throw new IOException("Transcript was truncated during capture.");
                yield break;
            }
            yield return line;
        }
    }

    // Count REAL user prompts across the ENTIRE transcript (NOT bounded by the parse line cap), so a long
    // autonomous run's user-message count is accurate for the "min user messages" filter. The windowed
    // parse only saw prompts in its window and badly undercounted (a 52-prompt chat read as 1).
    //
    // The scan is RESUMABLE. A live transcript is append-only, so a sync that re-parsed a 500 MB rollout
    // because 17 KB had been appended was re-reading all 500 MB just to re-derive a number it already had.
    // The cursor is a byte offset, never a line count: a line number would still have to walk the file to
    // find. A file that shrank (truncated or replaced) restarts from zero, exactly like AppendCursor.
    private sealed record PromptCountCursor(long Offset, int Count);
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, PromptCountCursor> PromptCounts =
        new(StringComparer.OrdinalIgnoreCase);

    private static int CountUserPrompts(string filePath, string tool)
    {
        var isClaude = string.Equals(tool, "claude", StringComparison.OrdinalIgnoreCase);
        var count = 0;
        try
        {
            var length = new FileInfo(filePath).Length;
            var offset = 0L;
            if (PromptCounts.TryGetValue(filePath, out var cached) && cached.Offset <= length)
            {
                count = cached.Count;
                offset = cached.Offset;
            }
            if (length <= offset) return count;

            // Shared read (ReadWrite|Delete) so a LIVE rollout — one the running agent still has open for
            // append — is counted instead of throwing a sharing violation (which silently zeroed the count).
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, 256 * 1024, FileOptions.SequentialScan);
            fs.Seek(offset, SeekOrigin.Begin);

            var chunk = new byte[256 * 1024];
            var lineBytes = new List<byte>(4096);
            var oversized = false;
            var consumed = offset;      // byte position just past the last COMPLETE line
            var basePos = offset;
            int read;
            while ((read = fs.Read(chunk, 0, chunk.Length)) > 0)
            {
                PerfCounters.TranscriptBytesRead(read);
                var start = 0;
                for (var i = 0; i < read; i++)
                {
                    if (chunk[i] != (byte)'\n') continue;
                    AppendLineBytes(lineBytes, chunk, start, i - start, ref oversized);
                    if (!oversized && IsUserPromptLine(DecodeLine(lineBytes), isClaude)) count++;
                    lineBytes.Clear();
                    oversized = false;
                    start = i + 1;
                    consumed = basePos + i + 1;   // 0x0A never occurs inside a multi-byte character
                }
                AppendLineBytes(lineBytes, chunk, start, read - start, ref oversized);
                basePos += read;
            }
            // Anything after `consumed` is a half-written tail; it is left for the next scan rather than
            // counted, so a mid-append read can neither lose a prompt nor count one twice.
            PromptCounts[filePath] = new PromptCountCursor(consumed, count);
        }
        catch { }
        return count;
    }

    // Accumulate one line's bytes, abandoning the buffer once it can no longer be a countable record.
    private static void AppendLineBytes(List<byte> target, byte[] source, int start, int length, ref bool oversized)
    {
        if (oversized || length <= 0) return;
        var limit = (long)MaxLineChars * 4;   // upper bound on a UTF-8 encoding of MaxLineChars chars
        if (target.Count + length > limit) { oversized = true; target.Clear(); return; }
        for (var i = start; i < start + length; i++) target.Add(source[i]);
    }

    private static string DecodeLine(List<byte> bytes)
    {
        var text = Encoding.UTF8.GetString(bytes.ToArray());
        return text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text;
    }

    private static bool IsUserPromptLine(string line, bool isClaude)
    {
        if (line.Length < 12 || line.Length > MaxLineChars) return false;
        try
        {
            if (isClaude)
            {
                // Claude files a real prompt as type "user" with text content; tool_results are also
                // role=user but aren't prompts, so require a text block and reject tool_result lines.
                if (!line.Contains("\"user\"", StringComparison.Ordinal)) return false;
                if (line.Contains("\"tool_result\"", StringComparison.Ordinal)) return false;
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (!root.TryGetProperty("type", out var tp) || tp.GetString() != "user") return false;
                if (!root.TryGetProperty("message", out var msg)) return false;
                if (msg.TryGetProperty("role", out var r) && r.GetString() != "user") return false;
                return ClaudeContentIsRealText(msg);
            }
            // Codex records the typed prompt as an event_msg with payload.type "user_message".
            if (!line.Contains("\"user_message\"", StringComparison.Ordinal)) return false;
            using var doc2 = JsonDocument.Parse(line);
            return doc2.RootElement.TryGetProperty("payload", out var p)
                && p.TryGetProperty("type", out var t) && t.GetString() == "user_message";
        }
        catch { return false; }
    }
    private static bool ClaudeContentIsRealText(JsonElement msg)
    {
        if (!msg.TryGetProperty("content", out var c)) return false;
        if (c.ValueKind == JsonValueKind.String) return (c.GetString()?.Trim().Length ?? 0) > 1;
        if (c.ValueKind == JsonValueKind.Array)
            foreach (var item in c.EnumerateArray())
                if (item.ValueKind == JsonValueKind.Object && item.TryGetProperty("type", out var it) && it.GetString() == "text") return true;
        return false;
    }

    // Recompute UserMessageCount from the source file for chats the disk scan couldn't reach this pass —
    // recovered chats in backup folders OUTSIDE the scan roots, or a file that was momentarily locked. Only
    // the zero-counts with real content, so it stays cheap; off the UI thread.
    private async Task BackfillUserCountsAsync(CancellationToken cancellationToken = default)
    {
        var candidates = Store.Sessions.Values
            .Where(s => s.UserMessageCount == 0 && s.MessageCount >= 5 && !string.IsNullOrEmpty(s.SourcePath))
            .ToList();
        if (candidates.Count == 0) return;
        await Task.Run(() =>
        {
            foreach (var s in candidates)
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    if (_restrictTranscriptSources)
                        ValidateRestrictedPath(s.SourcePath, _codexSessionsRoot, _claudeSessionsRoot, _templatesRoot);
                    if (File.Exists(s.SourcePath)) s.UserMessageCount = CountUserPrompts(s.SourcePath, s.Tool);
                }
                catch { }
            }
        }, cancellationToken);
    }

    private readonly string _rootPath;
    private readonly string _storePath;
    private readonly string _bundledStorePath;
    private readonly JsonSerializerOptions _jsonOptions = new() { PropertyNameCaseInsensitive = true, WriteIndented = true };

    // The store payload is machine-written and machine-read; nobody reads a 14 MB app-store.json by eye.
    // Indenting inflated the file and the serialize that produces it, on the caller's thread, on every
    // save. Reads stay on _jsonOptions, which parses either form, so existing indented stores load
    // unchanged. Human-facing exports (the collections backup) deliberately keep the indented options.
    private static readonly JsonSerializerOptions StorePayloadJsonOptions =
        new() { PropertyNameCaseInsensitive = true, WriteIndented = false };

    // How much of a store file the generation probe is willing to read. The header it needs sits in the
    // first few dozen bytes; this is slack for a hand-formatted or reordered file.
    private const int StoreHeaderProbeBytes = 32 * 1024;
    private readonly SemaphoreSlim _saveGate = new(1, 1);
    // A load REPLACES the live store object (LoadStoreStateAsync) and refreshes the generation fence with
    // it. An operation that mutates the store and then saves is therefore racing two things: its mutation
    // can land on an instance the load is about to drop, and its save can then serialize the replacement,
    // pass the fence, and commit a store that never saw the change - reporting success for work that was
    // thrown away. `_saveGate` cannot cover this: it is taken INSIDE SaveAsync, after the mutation, and the
    // wait for it can last as long as another save's commit (seconds). This gate is held across
    // apply-and-save by SaveSessionChangeAsync and by the load itself, so a replacement cannot land in
    // that window. Lock order is always this gate, then _saveGate, then the store file lock.
    private readonly SemaphoreSlim _storeSwapGate = new(1, 1);
    private readonly ConditionalWeakTable<ArchiveSession, SemaphoreSlim> _contentLoadGates = new();
    private readonly Func<string, string, Task<ArchiveSession?>>? _parseSessionOverride;
    private long _loadedGeneration;
    // Coalescing for the BACKGROUND merge save. The watcher-driven sync runs every few seconds while
    // live transcripts are appended, and each merge used to rewrite the whole store (59 MB here) plus
    // its committed snapshot -- ~120 MB and ~1.6 s of CPU per cycle for metadata the transcripts can
    // always re-derive. The store is a cache, not the source of truth, and the file stamps live in the
    // SAME atomic payload as the session data they describe, so a dropped save costs only a re-parse of
    // the files whose stamps reverted -- never a stamp that claims data the store does not hold.
    // User-driven operations still call SaveAsync directly and stay immediate.
    private static readonly TimeSpan DeferredSaveInterval = TimeSpan.FromMinutes(5);
    // Anchored at construction: the process start read (or will read) the store, so the first background
    // merge inside the window has nothing new to persist that the load did not just see. A zero anchor
    // would make that first merge write immediately, which is the per-cycle rewrite this exists to stop.
    private long _lastDeferredSaveUtcTicks = DateTime.UtcNow.Ticks;
    private int _deferredSaveDirty;
    private readonly TranscriptSearchIndex? _transcriptSearchIndex;
    private readonly bool _transcriptSearchEnabled;
    private readonly object _transcriptSearchTaskGate = new();
    private Task<TranscriptSearchSyncResult>? _transcriptSearchBuildTask;
    // The index's own dirty set, fed by the scans that already know which files changed. A full walk is
    // needed only to discover files and prune ones that vanished, so it is reserved for the startup build,
    // a burst past the cap, and the runtime's reconciliation beat; every ordinary sync indexes just the
    // paths the watcher reported.
    private readonly object _indexDirtyGate = new();
    private readonly HashSet<string> _pendingIndexPaths = new(StringComparer.OrdinalIgnoreCase);
    private bool _indexFullNeeded = true;
    private const int PendingIndexPathCap = 2048;
    private SearchCoverage _lastSearchCoverage = new(
        false,
        0,
        0,
        0,
        0,
        false,
        "Transcript search index has not started.");
    private IReadOnlyDictionary<string, ArchiveSearchHit> _lastSearchHits =
        new Dictionary<string, ArchiveSearchHit>(StringComparer.OrdinalIgnoreCase);

    internal Action<DurableWriteStage>? StoreWriteFault { get; set; }
    internal Action<string, double>? SavePhaseMeasured { get; set; }

    // Observations from the most recent merge, for the server's phase trace. A merge's duration is not
    // actionable on its own: adopting another writer's store costs a full LoadAsync, and a fresh index
    // build runs in the background, so the two are reported separately rather than lumped into one number.
    public int LastMergeLoadRetries { get; private set; }
    public bool LastMergeSearchIndexQueued { get; private set; }

    public AppStoreData Store { get; private set; } = new();
    public ObservableCollection<ArchiveSession> Sessions { get; } = new();

    // ---- gateway leaf families ----
    // The gateway owns them; this app only reads. Re-read on every merge - the moment the chat list is
    // rebuilt from disk - rather than cached for the life of the process, because a designation MOVES: when
    // a patriarch leaves, the gateway hands the family to the next open member and republishes the pointers,
    // and the row the family is drawn at has to follow it. Nothing here is ever written back: the app has no
    // business writing into a store a running gateway is also writing.
    private LeafFamilyStore _leafFamilies = null!;
    public LeafFamilyStore LeafFamilies => _leafFamilies;

    // How many families grouping would actually fold, which is the number the option offers to act on.
    public int DrawableFamilyCount => _drawableFamilies.Count;

    // The families that can be drawn at all, and every id this app knows a chat by. Both are settled when the
    // store is re-read, because both change with it, and neither may be worked out per keystroke: asking
    // "does this app have a chat for this family's head?" by resolving an id costs a scan of every chat.
    private List<LeafFamily> _drawableFamilies = new();
    private Dictionary<string, ArchiveSession> _chatById = new(StringComparer.OrdinalIgnoreCase);

    public void ReloadLeafFamilies()
    {
        _leafFamilies = new LeafFamilyStore(_leafFamilyOptions);
        _chatById = new Dictionary<string, ArchiveSession>(StringComparer.OrdinalIgnoreCase);
        foreach (var session in Store.Sessions.Values)
        {
            _chatById[session.Id] = session;
            foreach (var alias in session.Aliases) _chatById.TryAdd(alias, session);
        }
        // A family of one is already a single row, and a family whose head is not a chat this app holds has no
        // row to be drawn at - inventing one would list something that cannot be opened. Neither is drawable.
        _drawableFamilies = _leafFamilies.Families
            .Where(f => !f.IsSingleMember && f.Patriarch is { } head && _chatById.ContainsKey(head.SessionId))
            .ToList();
        // The roster names each member by the name this app lists that chat under, because the family file
        // carries whatever the tool had at fork time - "Conversation", "1" - and a roster of placeholders
        // says nothing about which leaf is which. RowName, not DisplayTitle: it is the SAME rule the row
        // shows its own name by (the tool's own name, the app-assigned one, or the app name a vetted chat is
        // pinned to), so the roster and the list agree on what a chat is called. A chat this app does not
        // hold keeps the family file's name.
        foreach (var family in _drawableFamilies)
            foreach (var member in family.Members)
                if (_chatById.TryGetValue(member.SessionId, out var chat))
                    member.DisplayName = chat.RowName;
    }

    // A chat by any id it answers to - its current id, or one of the ids it was resumed under. The store is
    // keyed by the current id only, and a family's pointer names the id the chat was CREATED with, so a bare
    // lookup misses the chat exactly when it has been resumed - which is the normal case for a leaf.
    public ArchiveSession? FindChat(string? sessionId)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return null;
        if (_chatById.TryGetValue(sessionId!, out var known)) return known;
        return Store.Sessions.TryGetValue(sessionId!, out var direct) ? direct : null;
    }

    // Collapse each leaf family into the single row it is a family OF - the patriarch's own chat - and leave
    // every other chat exactly as it was.
    //
    // Where a drawable family's head is one of the rows being shown, that row IS the family and its members
    // fold into it. Where it is not, no member shows either: the family's row is the patriarch's chat, so a
    // filter that excludes the patriarch excludes the family, and a leaf surfacing on its own would be the
    // scattering that grouping exists to remove. That is the whole of "the family goes wherever the patriarch
    // is" - including the tier it is filed under.
    //
    // Always called, with enabled false when the option is off, so a stamp a previous pass left on a row is
    // cleared rather than surviving the toggle.
    public IReadOnlyList<ArchiveSession> CollapseFamilies(IReadOnlyList<ArchiveSession> rows, bool enabled)
    {
        foreach (var row in rows) { row.LeafFamily = null; row.MemberFamily = null; }
        if (_drawableFamilies.Count == 0) return rows;

        // Every id a row answers to, so a head addressed by one of its alias ids still finds its row.
        var rowsById = new Dictionary<string, ArchiveSession>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            rowsById[row.Id] = row;
            foreach (var alias in row.Aliases) rowsById.TryAdd(alias, row);
        }

        // Which family each visible chat is a LEAF of, stamped whether or not the collapse is on: a flat list
        // still marks its leaf rows and knows which chat their patriarch is, so a leaf can take you to the
        // family's head. The head itself is never stamped as a leaf - it is the row a family is drawn at, not
        // something inside one. A chat whose family has no row to be drawn at is left unstamped: there is no
        // patriarch to send it to.
        foreach (var family in _drawableFamilies)
            foreach (var member in family.Members)
                if (!string.Equals(member.SessionId, family.PatriarchSessionId, StringComparison.OrdinalIgnoreCase)
                    && rowsById.TryGetValue(member.SessionId, out var leafRow))
                    leafRow.MemberFamily = family;

        if (!enabled) return rows;

        var fold = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var family in _drawableFamilies)
        {
            var head = family.Patriarch!;
            var drawnHere = rowsById.TryGetValue(head.SessionId, out var headRow);
            if (drawnHere) headRow!.LeafFamily = family;
            foreach (var member in family.Members)
            {
                if (drawnHere && string.Equals(member.SessionId, head.SessionId, StringComparison.OrdinalIgnoreCase))
                    continue;   // the head is the row itself, not something folded into it
                fold.Add(member.SessionId);
            }
        }
        if (fold.Count == 0) return rows;

        var collapsed = new List<ArchiveSession>(rows.Count);
        foreach (var row in rows)
            // A member is inside its family's row now, and is not a row of its own.
            if (!fold.Contains(row.Id)) collapsed.Add(row);
        return collapsed;
    }

    // The row that STANDS FOR a chat's family when the collapse folded the chat away, or null when the chat's
    // family is not drawn among these rows. Grouping takes a folded member out of the list, so anything still
    // pointing at that chat - the selection, a restore after a sync - has to follow it to the row the family
    // is drawn at. That is the same rule the collapse uses, "the family goes wherever the patriarch is", read
    // backwards: the chat went wherever its family is.
    //
    // A chat that is itself the head resolves to its own row, so this is safe to apply to any selection.
    public ArchiveSession? FamilyRowFor(IReadOnlyList<ArchiveSession> rows, ArchiveSession? chat)
    {
        if (chat is null) return null;
        foreach (var row in rows)
        {
            if (row.LeafFamily is not { } family) continue;
            foreach (var member in family.Members)
                if (string.Equals(member.SessionId, chat.Id, StringComparison.OrdinalIgnoreCase)
                    || chat.Aliases.Any(alias => string.Equals(alias, member.SessionId, StringComparison.OrdinalIgnoreCase)))
                    return row;
        }
        return null;
    }

    // True when this archive serves an isolated/authenticated consumer: it scans ONLY the constructor's
    // explicit roots, ignores the user's saved external sources, and never absorbs bundled demo history.
    public bool RestrictsTranscriptSources => _restrictTranscriptSources;

    private readonly IReadOnlyList<SessionSource>? _sourceOverride;
    private readonly string? _codexAccountsRootOverride;
    private readonly bool _restrictTranscriptSources;
    private readonly LeafFamilyStore.Options _leafFamilyOptions;

    public ArchiveService(
        string? storePath = null,
        bool useBundledStore = false,
        string? codexSessionsRoot = null,
        string? claudeSessionsRoot = null,
        string? codexStateDbPath = null,
        string? templatesRoot = null,
        Func<ArchiveSession, string, string, bool>? codexThreadRegistrar = null,
        string? transcriptSearchIndexPath = null,
        bool? enableTranscriptSearchIndex = null,
        IReadOnlyList<SessionSource>? sourceOverride = null,
        string? codexAccountsRoot = null,
        bool restrictTranscriptSources = false,
        string? leafFamiliesDirectory = null)
    {
        // Restricted/isolated mode has NO ambient defaults: the codex + claude roots and the codex state
        // db must be named explicitly and be absolute, so an isolated archive can never silently widen
        // to the user's real ~/.codex or ~/.claude and serve them to a remote consumer.
        if (restrictTranscriptSources && (string.IsNullOrWhiteSpace(codexSessionsRoot)
            || string.IsNullOrWhiteSpace(claudeSessionsRoot)
            || !Path.IsPathFullyQualified(codexSessionsRoot) || !Path.IsPathFullyQualified(claudeSessionsRoot)
            || string.IsNullOrWhiteSpace(codexStateDbPath) || !Path.IsPathFullyQualified(codexStateDbPath)))
            throw new ArgumentException("Restricted scanning requires explicit absolute transcript roots.");
        _restrictTranscriptSources = restrictTranscriptSources;
        _sourceOverride = sourceOverride?.Select(s => new SessionSource { Tool = s.Tool, Root = s.Root, Enabled = s.Enabled }).ToArray();
        _codexAccountsRootOverride = codexAccountsRoot;
        _rootPath = FindProjectRoot();
        _bundledStorePath = Path.Combine(_rootPath, "data", "app-store.json");
        _storePath = useBundledStore
            ? _bundledStorePath
            : storePath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "CodexLocalRetrieval",
            "app-store.json");
        _codexSessionsRoot = codexSessionsRoot ?? DefaultCodexSessionsRoot;
        _claudeSessionsRoot = claudeSessionsRoot ?? DefaultClaudeSessionsRoot;
        _codexStateDbPath = codexStateDbPath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".codex",
            "state_5.sqlite");
        _templatesRoot = templatesRoot ?? Path.Combine(Path.GetDirectoryName(_storePath)!, "templates");
        _codexThreadRegistrar = codexThreadRegistrar ?? RegisterCodexThread;
        // The gateway resolves its own config home from CLAUDE_CONFIG_DIR and falls back to ~/.claude; the
        // family directory is read from the same home, so a harness that moved it still finds its families.
        _leafFamilyOptions = new LeafFamilyStore.Options { DirectoryOverride = leafFamiliesDirectory };
        ReloadLeafFamilies();
        _transcriptSearchEnabled = enableTranscriptSearchIndex
            ?? (!useBundledStore && storePath is null);
        if (_transcriptSearchEnabled)
        {
            _transcriptSearchIndex = new TranscriptSearchIndex(
                transcriptSearchIndexPath
                ?? Path.Combine(Path.GetDirectoryName(_storePath)!, "search-index.sqlite"));
        }
    }

    internal ArchiveService(
        string? storePath,
        bool useBundledStore,
        Func<string, string, Task<ArchiveSession?>> parseSessionOverride)
        : this(storePath, useBundledStore)
    {
        _parseSessionOverride = parseSessionOverride ?? throw new ArgumentNullException(nameof(parseSessionOverride));
    }

    public async Task LoadAsync(CancellationToken cancellationToken = default)
    {
        await LoadStoreStateAsync(cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        await MigrateLegacyTemplatesAsync();
        cancellationToken.ThrowIfCancellationRequested();
        await BackfillTemplateSnapshotMetadataAsync();
        cancellationToken.ThrowIfCancellationRequested();
        RefreshTemplateSnapshotCounts();
        // Now that the store is in memory, a family's head can be matched against the chats this app holds.
        // Without this the count is 0 - and the filter offers "no gateway leaf families found" - until the
        // first scan happens to land.
        ReloadLeafFamilies();
        // Painted through ReapplyList, not RefreshSessions: the store just changed under a live list, and a
        // flat repaint here - every chat in the store, unfiltered and uncollapsed - flashed the leaves of
        // every grouped family back into the list for a frame before the next pass folded them again. A
        // generation conflict during a save lands here, which is why it read as "vet something and the old
        // leaves flash back". Before the page wires the callback (startup) ReapplyList is the flat paint, and
        // that is what binds the list for the first time.
        ReapplyList();
        // Startup: the one guaranteed full walk, so files added or removed while the process was down are
        // seen and orphaned rows pruned. Everything after this indexes only what the scans report.
        QueueTranscriptSearchIndexBuild(changedPaths: null, cancellationToken);
    }

    // Startup cache phase: read the last durable snapshot without waiting on the writer lock or performing
    // migrations/index work. The page can bind and render this state while maintenance runs afterward.
    public async Task LoadCachedAsync(CancellationToken cancellationToken = default)
    {
        await LoadStoreStateAsync(cancellationToken, acquireWriterLock: false, restoreBackup: false);
        cancellationToken.ThrowIfCancellationRequested();
        ReloadLeafFamilies();
        ReapplyList();
    }

    // Call before a serialized server operation, not after mutating its in-memory store.
    public async Task ReloadExternalStoreCommitAsync(CancellationToken cancellationToken = default)
    {
        await using var storeLock = await AcquireStoreLockAsync(cancellationToken);
        var generation = await Task.Run(() => File.Exists(_storePath) ? ReadStoreGeneration(_storePath) : 0, cancellationToken);
        if (generation == _loadedGeneration) return;
        await LoadStoreStateAsync(cancellationToken, acquireWriterLock: false, restoreBackup: false);
        RefreshTemplateSnapshotCounts();
        ReloadLeafFamilies();
        ReapplyList();
    }

    public TranscriptSearchIndexStatus TranscriptSearchStatus =>
        _transcriptSearchIndex?.Status
        ?? new TranscriptSearchIndexStatus(
            false,
            false,
            0,
            0,
            0,
            0,
            "",
            "Transcript search index is disabled.",
            DateTimeOffset.UtcNow);

    public SearchCoverage LastSearchCoverage => _lastSearchCoverage;

    public ArchiveSearchHit? LastSearchHit(string sessionId) =>
        _lastSearchHits.TryGetValue(sessionId, out var hit) ? hit : null;

    public string TranscriptSearchDatabasePath =>
        _transcriptSearchIndex?.DatabasePath ?? "";

    public Task<TranscriptSearchSyncResult> WaitForTranscriptSearchIndexAsync(
        CancellationToken cancellationToken = default)
    {
        if (_transcriptSearchIndex is null)
            return Task.FromResult(new TranscriptSearchSyncResult(
                0,
                0,
                0,
                0,
                0,
                TimeSpan.Zero));
        StartTranscriptSearchIndexBuild(cancellationToken);
        lock (_transcriptSearchTaskGate)
            return _transcriptSearchBuildTask!;
    }

    // The index build's one entrance. A null set means "walk everything" (the startup build); a set is the
    // files the scan saw change. An oversized set collapses to a full walk rather than an unbounded scan.
    private void QueueTranscriptSearchIndexBuild(
        IReadOnlyCollection<string>? changedPaths,
        CancellationToken cancellationToken = default)
    {
        if (_transcriptSearchIndex is null) return;
        lock (_indexDirtyGate)
        {
            if (changedPaths is null)
            {
                _indexFullNeeded = true;
            }
            else
            {
                foreach (var path in changedPaths) _pendingIndexPaths.Add(path);
                if (_pendingIndexPaths.Count > PendingIndexPathCap) _indexFullNeeded = true;
            }
        }
        StartTranscriptSearchIndexBuild(cancellationToken);
    }

    public async Task<TranscriptSearchSyncResult> SyncTranscriptSearchIndexAsync(
        IProgress<TranscriptSearchIndexStatus>? progress = null,
        CancellationToken cancellationToken = default)
    {
        if (_transcriptSearchIndex is null)
            return new TranscriptSearchSyncResult(0, 0, 0, 0, 0, TimeSpan.Zero);
        IReadOnlyCollection<string>? changedPaths;
        bool full;
        lock (_indexDirtyGate)
        {
            full = _indexFullNeeded;
            changedPaths = full || _pendingIndexPaths.Count == 0
                ? Array.Empty<string>()
                : _pendingIndexPaths.ToList();
            _pendingIndexPaths.Clear();
            _indexFullNeeded = false;
        }
        var sessions = Store.Sessions.Values.ToList();
        var sources = EffectiveSources().Select(source => new SessionSource
        {
            Tool = source.Tool,
            Root = source.Root,
            Enabled = source.Enabled,
        }).ToList();
        return await _transcriptSearchIndex.SyncAsync(
            sessions,
            sources,
            progress,
            cancellationToken,
            changedPaths: full ? null : changedPaths,
            forceFullScan: full).ConfigureAwait(false);
    }

    private void StartTranscriptSearchIndexBuild(
        CancellationToken cancellationToken = default)
    {
        if (_transcriptSearchIndex is null) return;
        lock (_transcriptSearchTaskGate)
        {
            if (_transcriptSearchBuildTask is { IsCompleted: false }) return;
            _transcriptSearchBuildTask = Task.Run(
                () => SyncTranscriptSearchIndexAsync(
                    progress: null,
                    cancellationToken),
                cancellationToken);
            _ = _transcriptSearchBuildTask.ContinueWith(
                task =>
                {
                    _ = task.Exception;
                    // A change that landed while this build was running was added to the pending set after
                    // the build had already snapshotted it. Run once more rather than wait for the next
                    // watcher event, which may never come.
                    bool more;
                    lock (_indexDirtyGate) more = _indexFullNeeded || _pendingIndexPaths.Count > 0;
                    if (more) StartTranscriptSearchIndexBuild(CancellationToken.None);
                },
                CancellationToken.None,
                TaskContinuationOptions.None,
                TaskScheduler.Default);
        }
    }

    internal async Task LoadStoreStateAsync(
        CancellationToken cancellationToken = default,
        bool acquireWriterLock = true,
        bool restoreBackup = true)
    {
        // Replacing the live store is exactly what makes a concurrent change-save unsound (see
        // _storeSwapGate), so a load of any kind waits for one in flight and holds the gate itself.
        await _storeSwapGate.WaitAsync(cancellationToken);
        try
        {
            await LoadStoreStateCoreAsync(cancellationToken, acquireWriterLock, restoreBackup);
        }
        finally { _storeSwapGate.Release(); }
    }

    private async Task LoadStoreStateCoreAsync(
        CancellationToken cancellationToken,
        bool acquireWriterLock,
        bool restoreBackup)
    {
        if (File.Exists(_storePath) || StoreBackupFiles().Any())
        {
            FileStream? storeLock = null;
            try
            {
                if (acquireWriterLock)
                    storeLock = await AcquireStoreLockAsync(cancellationToken);
                Store = await LoadStoreWithRecoveryAsync(cancellationToken, restoreBackup);
            }
            finally
            {
                if (storeLock is not null) await storeLock.DisposeAsync();
            }
        }
        else if (!_restrictTranscriptSources && File.Exists(_bundledStorePath))
        {
            Store = await Task.Run(() => ReadStore(_bundledStorePath), cancellationToken);
        }
        cancellationToken.ThrowIfCancellationRequested();
        NormalizeBranchIdentityAliases();
        _loadedGeneration = Store.Generation;
        NormalizeSettings();
        EnsureDecks();
        // Read the corrected names OFF the UI thread, then apply them here: the Title setter raises
        // change notification, and that must not fire from a worker (the thread-title merge splits load
        // from apply for the same reason). Done at load rather than in the scan so a store written by the
        // earlier title rule is corrected on the first launch after the upgrade, instead of waiting for
        // each of those chats to be re-parsed - which for a finished chat is never.
        var repairedTitles = await Task.Run(() => RepairMachineAuthoredTitlesAsync(cancellationToken), cancellationToken);
        foreach (var (session, title) in repairedTitles) session.Title = title;
        if (repairedTitles.Count > 0)
            PerfCounters.Trace?.Invoke($"titles repaired from file head: {repairedTitles.Count}");
    }

    private async Task<AppStoreData> LoadStoreWithRecoveryAsync(
        CancellationToken cancellationToken = default,
        bool restoreBackup = true)
    {
        return await Task.Run(async () =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            Exception? primaryError = null;

            // The primary is read eagerly: it wins unless a backup holds a STRICTLY newer generation.
            AppStoreData? primaryStore = null;
            if (File.Exists(_storePath))
            {
                try { primaryStore = ReadStore(_storePath); }
                catch (Exception error) { primaryError = error; }
            }
            else
            {
                primaryError = new FileNotFoundException("The primary app store is missing.", _storePath);
            }

            // Rank the backups by persisted generation WITHOUT materializing them first. Every backup is a
            // complete store -- tens of MB on a real archive -- and deserializing all of them at launch
            // solely to compare a number inflated ~30 whole archives into the managed heap, discarding
            // every one but the winner. That was the largest single allocation of startup, by an order of
            // magnitude. ReadStoreGeneration answers from each file's bounded header instead, and only a
            // candidate that can actually win is read whole, in rank order.
            var primaryGeneration = primaryStore?.Generation ?? long.MinValue;
            var ranked = new List<(string Path, long Generation, DateTime WrittenAt)>();
            foreach (var backup in StoreBackupFiles())
            {
                try
                {
                    var generation = ReadStoreGeneration(backup);
                    if (primaryStore is not null && generation <= primaryGeneration) continue;
                    ranked.Add((backup, generation, File.GetLastWriteTimeUtc(backup)));
                }
                catch
                {
                    // Keep scanning. Recovery is selected by persisted generation, not directory order.
                }
            }
            PerfCounters.Trace?.Invoke(
                $"load primaryMB={(primaryStore is null ? 0 : new FileInfo(_storePath).Length / 1048576)}"
                + $" backups={StoreBackupFiles().Count()} candidates={ranked.Count}"
                + $" heapMB={GC.GetTotalMemory(false) / 1048576.0:F0}");

            var selectedPath = _storePath;
            var selectedStore = primaryStore;
            byte[]? selectedBytes = null;
            foreach (var candidate in ranked
                         .OrderByDescending(entry => entry.Generation)
                         .ThenByDescending(entry => entry.WrittenAt))
            {
                try
                {
                    var bytes = File.ReadAllBytes(candidate.Path);
                    selectedStore = ReadStore(bytes, candidate.Path);
                    selectedBytes = bytes;
                    selectedPath = candidate.Path;
                    break;
                }
                catch
                {
                    // That snapshot is unreadable. The next-ranked one is still a better answer than
                    // nothing, and the primary remains the fallback below.
                }
            }

            if (selectedStore is null)
            {
                throw new InvalidDataException(
                    "The app store is corrupt or missing and no valid durable backup could be recovered.",
                    primaryError);
            }
            if (string.Equals(selectedPath, _storePath, StringComparison.OrdinalIgnoreCase) || !restoreBackup)
                return selectedStore;

            var supersededBackup = Path.Combine(
                StoreBackupsDir,
                "superseded-app-store-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss-fff") + "-"
                + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                await DurableFileStore.WriteAtomicAsync(_storePath, selectedBytes!, supersededBackup);
            }
            catch (Exception restoreError)
            {
                throw new InvalidDataException(
                    "The newest valid app-store backup could not be restored.",
                    restoreError);
            }
            return selectedStore;
        });
    }

    private AppStoreData ReadStore(string path)
    {
        return ReadStore(File.ReadAllBytes(path), path);
    }

    private AppStoreData ReadStore(byte[] bytes, string source)
    {
        ValidateStoreShape(bytes, source);
        PerfCounters.StoreFullDeserialize();
        var data = JsonSerializer.Deserialize<AppStoreData>(bytes, _jsonOptions)
            ?? throw new InvalidDataException("App store deserialized to null: " + source);
        NormalizeLoadedStore(data);
        PruneSessionText(data.Sessions.Values);
        // In restricted mode every persisted transcript/snapshot path must still live inside the explicit
        // roots; a store written while unrestricted (or tampered with) must not widen the read surface.
        if (_restrictTranscriptSources)
        {
            foreach (var session in data.Sessions.Values)
                if (!string.IsNullOrWhiteSpace(session.SourcePath))
                    ValidateRestrictedPath(session.SourcePath, _codexSessionsRoot, _claudeSessionsRoot, _templatesRoot);
            foreach (var snapshot in data.TemplateSnapshots.Values)
                if (!string.IsNullOrWhiteSpace(snapshot.SnapshotPath))
                    ValidateRestrictedPath(snapshot.SnapshotPath, _templatesRoot);
        }
        return data;
    }

    // Restricted-mode path fence: every transcript/snapshot path that could be read or written must be
    // absolute, live under one of the configured roots, and not traverse a reparse point (junction/symlink)
    // that would escape those roots after the fact.
    private static void ValidateRestrictedPath(string path, params string[] roots)
    {
        if (!Path.IsPathFullyQualified(path))
            throw new InvalidDataException("Isolated archive paths must be absolute.");
        var fullPath = Path.GetFullPath(path);
        if (!roots.Any(root => fullPath.StartsWith(
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)) + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase)))
            throw new InvalidDataException("Isolated archive path is outside configured roots.");
        for (FileSystemInfo? entry = new FileInfo(fullPath); entry is not null;
            entry = entry is FileInfo file ? file.Directory : ((DirectoryInfo)entry).Parent)
            if (entry.Exists && (entry.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Isolated archive paths cannot traverse reparse points.");
    }

    // Streaming, allocation-free shape check. `JsonDocument.Parse` answers the same question but rents a
    // metadata array proportional to the document from ArrayPool<byte>.Shared - and .NET 8 KEEPS pooled
    // arrays of any size in a thread-local slot. On a 32 MB store that parked a 32 MB array for the life
    // of the process (verified in a heap dump and reproduced in isolation: a returned 32 MB rental comes
    // straight back out of the pool). The reader below walks the same bytes without materializing anything.
    private static void ValidateStoreShape(ReadOnlyMemory<byte> bytes, string source)
    {
        PerfCounters.StoreJsonParse();
        try
        {
            var reader = new Utf8JsonReader(bytes.Span);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject)
                throw new InvalidDataException("App store is not a JSON object: " + source);
            var hasSessions = false;
            var hasSettings = false;
            while (reader.Read())
            {
                if (reader.TokenType == JsonTokenType.EndObject) break;
                if (reader.TokenType != JsonTokenType.PropertyName) continue;
                var name = reader.GetString();
                if (!reader.Read()) break;
                if (name == "storeSchemaVersion")
                {
                    if (reader.TokenType != JsonTokenType.Number
                        || !reader.TryGetInt32(out var schema)
                        || schema != 1)
                        throw new InvalidDataException("App store uses an unsupported schema version: " + source);
                }
                else if (name == "sessions")
                {
                    hasSessions = reader.TokenType == JsonTokenType.StartObject;
                }
                else if (name == "settings")
                {
                    hasSettings = reader.TokenType == JsonTokenType.StartObject;
                }
                if (reader.TokenType is not (JsonTokenType.StartObject or JsonTokenType.StartArray)) continue;
                // Skip the subtree so the walk stays O(bytes) without holding it.
                var depth = 0;
                do
                {
                    if (reader.TokenType is JsonTokenType.StartObject or JsonTokenType.StartArray) depth++;
                    else if (reader.TokenType is JsonTokenType.EndObject or JsonTokenType.EndArray) depth--;
                } while (depth > 0 && reader.Read());
            }
            if (!hasSessions || !hasSettings)
                throw new InvalidDataException("App store is missing required sections: " + source);
        }
        catch (JsonException error)
        {
            throw new InvalidDataException("App store is not valid JSON: " + source, error);
        }
    }

    private static void NormalizeLoadedStore(AppStoreData data)
    {
        data.TemplateSnapshots ??= new Dictionary<string, TemplateSnapshot>();
        foreach (var session in data.Sessions.Values)
            if (session.Text.Length > SearchTextCap) session.Text = session.Text[..SearchTextCap];
        foreach (var pending in data.PendingNewChats)
        {
            if (string.IsNullOrWhiteSpace(pending.IntentId))
                pending.IntentId = Guid.NewGuid().ToString("N");
            pending.LaunchMode = NormalizeLaunchMode(pending.LaunchMode);
        }
    }

    private string StoreBackupPrefix
    {
        get
        {
            if (string.Equals(Path.GetFileName(_storePath), "app-store.json", StringComparison.OrdinalIgnoreCase))
                return "app-store-";
            var identity = Convert.ToHexString(
                SHA256.HashData(Encoding.UTF8.GetBytes(Path.GetFullPath(_storePath).ToUpperInvariant())));
            return "store-" + identity[..16].ToLowerInvariant() + "-";
        }
    }

    private IEnumerable<string> StoreBackupFiles() =>
        Directory.Exists(StoreBackupsDir)
            ? Directory.EnumerateFiles(StoreBackupsDir, StoreBackupPrefix + "*.json")
                .OrderByDescending(File.GetLastWriteTimeUtc)
            : Array.Empty<string>();

    // Read ONLY the top-level Settings object straight from the store file, WITHOUT materializing the
    // (tens-of-MB) session index — so the always-on light headless server can learn its multiplex SSH
    // target/port for the remote bridge and still stay ~40MB. Returns defaults if the store is absent.
    public ArchiveSettings ReadSettingsOnly()
    {
        if (File.Exists(_storePath))
        {
            try
            {
                return ReadSettingsSnapshot(_storePath).Settings;
            }
            catch (Exception primaryError)
            {
                var recovered = NewestValidSettingsBackup();
                if (recovered is not null) return recovered;
                throw new InvalidDataException(
                    "The app store settings are corrupt and no valid durable backup could be read.",
                    primaryError);
            }
        }

        var backupSettings = NewestValidSettingsBackup();
        if (backupSettings is not null) return backupSettings;
        return File.Exists(_bundledStorePath)
            ? ReadSettingsSnapshot(_bundledStorePath).Settings
            : new ArchiveSettings();
    }

    private ArchiveSettings? NewestValidSettingsBackup()
    {
        var candidates = new List<(ArchiveSettings Settings, long Generation, DateTime WrittenAt)>();
        foreach (var backup in StoreBackupFiles())
        {
            try
            {
                var snapshot = ReadSettingsSnapshot(backup);
                candidates.Add((snapshot.Settings, snapshot.Generation, File.GetLastWriteTimeUtc(backup)));
            }
            catch
            {
                // Keep scanning older or redundant snapshots.
            }
        }
        return candidates
            .OrderByDescending(candidate => candidate.Generation)
            .ThenByDescending(candidate => candidate.WrittenAt)
            .Select(candidate => candidate.Settings)
            .FirstOrDefault();
    }

    private (ArchiveSettings Settings, long Generation) ReadSettingsSnapshot(string path)
    {
        var bytes = File.ReadAllBytes(path);
        var reader = new Utf8JsonReader(bytes);
        ArchiveSettings? settings = null;
        long generation = 0;
        int? schemaVersion = null;
        while (reader.Read())
        {
            if (reader.TokenType != JsonTokenType.PropertyName || reader.CurrentDepth != 1)
                continue;
            var property = reader.GetString();
            if (!reader.Read())
                throw new InvalidDataException("Top-level property value is missing: " + path);
            if (string.Equals(property, "StoreSchemaVersion", StringComparison.OrdinalIgnoreCase))
            {
                if (reader.TokenType != JsonTokenType.Number || !reader.TryGetInt32(out var schema))
                    throw new InvalidDataException("Store schema version is invalid: " + path);
                schemaVersion = schema;
            }
            else if (string.Equals(property, "Generation", StringComparison.OrdinalIgnoreCase))
            {
                if (reader.TokenType != JsonTokenType.Number || !reader.TryGetInt64(out generation))
                    throw new InvalidDataException("Generation is invalid: " + path);
            }
            else if (string.Equals(property, "Settings", StringComparison.OrdinalIgnoreCase))
            {
                settings = JsonSerializer.Deserialize<ArchiveSettings>(ref reader, _jsonOptions)
                    ?? throw new InvalidDataException("Settings deserialized to null: " + path);
            }
            else
            {
                reader.Skip();
            }
        }
        if (schemaVersion is not null && schemaVersion != 1)
            throw new InvalidDataException("App store uses an unsupported schema version: " + path);
        return settings is null
            ? throw new InvalidDataException("Settings property is missing: " + path)
            : (settings, generation);
    }

    // Release the in-memory store (all sessions + their loaded content + capped search text) so an idle
    // background server hands its RAM back to the OS. LoadAsync re-reads everything from app-store.json on
    // the next access, so this is LOSSLESS — purely a memory/first-hit-latency trade. The caller forces a
    // compacting GC afterwards to actually return the pages.
    public void Unload()
    {
        Store = new AppStoreData();
        RefreshSessions(Array.Empty<ArchiveSession>());
    }

    // Lazy-load a chat's full content (messages + code blocks) from its source file on demand, OFF the
    // UI thread. The store holds only metadata, so this runs when a chat is opened or its content is
    // needed (co-pilot, copy-code). Cheap no-op once loaded.
    public async Task EnsureContentAsync(
        ArchiveSession session,
        CancellationToken cancellationToken = default)
    {
        if (session.ContentLoaded) return;
        var gate = _contentLoadGates.GetValue(session, static _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!session.ContentLoaded)
                await LoadContentCoreAsync(session).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task LoadContentCoreAsync(ArchiveSession session)
    {
        if (session.ContentLoaded) return;
        // SourcePath may be relative (the bundled demo store) — resolve against the project root.
        var path = string.IsNullOrEmpty(session.SourcePath) ? "" :
            Path.IsPathRooted(session.SourcePath) ? session.SourcePath : Path.Combine(_rootPath, session.SourcePath);
        if (path.Length == 0 || !File.Exists(path))
        {
            session.ContentLoaded = true;
            return;
        }
        try
        {
            var parsed = await Task.Run(() => _parseSessionOverride is null
                    ? ParseSessionAsync(path, session.Tool)
                    : _parseSessionOverride(path, session.Tool))
                .ConfigureAwait(false);
            if (parsed is not null)
            {
                session.Messages = parsed.Messages;
                session.CodeBlocks = parsed.CodeBlocks;
                session.MessageCount = parsed.MessageCount;
                // Only the LAST user message is safe to refresh from the recent window; FirstUserMessage and
                // UserMessageCount need the FULL transcript (set at index time), so don't clobber them here
                // with windowed values — the recent window would undercount / show the wrong "first".
                session.LastUserMessage = LastUserText(parsed.Messages);
            }
        }
        catch (Exception ex)
        {
            session.Messages = new ObservableCollection<ArchiveMessage>
            {
                new()
                {
                    Id = "load-error",
                    Role = "assistant",
                    Timestamp = session.UpdatedAt,
                    Text = $"Could not load the full transcript from disk.\n\n{ex.Message}\n\nSource: {path}"
                }
            };
            session.CodeBlocks = new ObservableCollection<CodeBlock>();
            session.MessageCount = session.Messages.Count;
        }
        session.ContentLoaded = true;
    }

    // Synchronous lazy-load for callers that can't await (the co-pilot's sync tool delegates, the web read
    // handler). Runs the parse on the thread pool (no captured context) so it can't deadlock the UI.
    public void EnsureContent(ArchiveSession session)
    {
        if (session.ContentLoaded) return;
        Task.Run(() => EnsureContentAsync(session)).GetAwaiter().GetResult();
    }

    // Drop parsed transcript content while retaining the durable metadata. This keeps the archive bounded
    // when the user moves between chats instead of retaining every opened transcript forever.
    public void ReleaseContent(ArchiveSession session)
    {
        if (session is null || !session.ContentLoaded) return;
        ReleaseIndexedContent(session);
    }

    // Force a fresh re-parse from disk (the live tail of an open chat as the agent keeps writing it).
    public async Task ReloadContentAsync(ArchiveSession session)
    {
        var gate = _contentLoadGates.GetValue(session, static _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync().ConfigureAwait(false);
        try
        {
            session.ContentLoaded = false;
            await LoadContentCoreAsync(session).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    // The last-write time of a session's source transcript, for cheap "did it change?" polling.
    public DateTime SourceWriteTimeUtc(ArchiveSession session) => SourceFileWriteTimeUtc(session);

    public async Task<bool> EnrichTitlesFromLocalStateAsync(CancellationToken cancellationToken = default)
    {
        // Read the (potentially slow) sqlite/jsonl off-thread, but APPLY the changes on the caller
        // (UI) thread — mutating bound sessions raises INotifyPropertyChanged, which must not fire
        // from a worker.
        var titles = await Task.Run(() => LoadThreadTitles(), cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        var changed = ApplyThreadTitles(titles);
        if (changed) ReapplyList();
        return changed;
    }

    // One reusable serialization buffer, retained across saves. The store is ~57 MB and is rewritten on
    // every sync, so `SerializeToUtf8Bytes` was allocating a fresh 57 MB large-object-heap array each time
    // AND growing it by doubling (16 -> 32 -> 64 MB, ~112 MB of dead LOH per save) before copying into the
    // final one. `ArrayBufferWriter.Clear()` resets the written count while KEEPING its buffer, so after
    // the first save of a given size this costs no allocation at all.
    // The returned span aliases this buffer, so it is valid only until the next save - which is exactly
    // the lifetime the caller needs, because the save gate is held for the whole operation.
    private ArrayBufferWriter<byte>? _serializationBuffer;
    private int _serializationBufferHint = 1 << 20;

    private ReadOnlyMemory<byte> SerializeStore()
    {
        // An eighth of headroom so a store that grew by a few bytes does not double the whole buffer.
        var writer = _serializationBuffer ??= new ArrayBufferWriter<byte>(
            Math.Max(1 << 16, _serializationBufferHint + (_serializationBufferHint >> 3)));
        writer.Clear();
        using (var json = new Utf8JsonWriter(writer))
            JsonSerializer.Serialize(json, Store, StorePayloadJsonOptions);
        var written = writer.WrittenMemory;
        _serializationBufferHint = written.Length;
        // Capacity must follow the payload, not its high-water mark. A retained buffer keeps working for
        // the largest store it ever serialized, so once the store shrinks (it dropped from 61 MB to ~19 MB
        // when the per-chat `text` field stopped being persisted) the old 64 MB capacity would never be
        // handed back. Dropping it re-allocates at the current size on the next save instead.
        if (writer.Capacity > written.Length + (written.Length >> 1))
            _serializationBuffer = null;
        return written;
    }

    // A merge's result, saved unless a recent background save already covered it. `deferred` is set only
    // by the watcher-driven refresh; every user-driven merge passes false and commits immediately.
    private async Task SaveMergeResultAsync(bool deferred, CancellationToken cancellationToken)
    {
        if (!deferred) { await SaveAsync(cancellationToken); return; }
        Volatile.Write(ref _deferredSaveDirty, 1);
        var now = DateTime.UtcNow.Ticks;
        if (now - Interlocked.Read(ref _lastDeferredSaveUtcTicks) < DeferredSaveInterval.Ticks) return;
        await SaveAsync(cancellationToken);
        Interlocked.Exchange(ref _lastDeferredSaveUtcTicks, DateTime.UtcNow.Ticks);
        Volatile.Write(ref _deferredSaveDirty, 0);
    }

    // Whether a deferred merge save is still pending -- the store on disk is behind the in-memory store.
    public bool HasDeferredSave => Volatile.Read(ref _deferredSaveDirty) == 1;

    // Commit a pending deferred save now. Called before the runtime unloads the store and on shutdown, so
    // a graceful exit never discards the last merge window (a crash only costs a re-parse).
    public async Task FlushDeferredSaveAsync(CancellationToken cancellationToken = default)
    {
        if (Volatile.Read(ref _deferredSaveDirty) != 1) return;
        await SaveAsync(cancellationToken);
        Interlocked.Exchange(ref _lastDeferredSaveUtcTicks, DateTime.UtcNow.Ticks);
        Volatile.Write(ref _deferredSaveDirty, 0);
    }

    public async Task SaveAsync(CancellationToken cancellationToken = default)
    {
        // Serialize only after this save owns the gate. The resulting byte array is the immutable commit
        // candidate; a shallow object copy is unsafe because bound sessions/settings can keep mutating
        // while a worker thread serializes them.
        var phase = SavePhaseMeasured is null ? null : System.Diagnostics.Stopwatch.StartNew();
        void MeasurePhase(string name)
        {
            if (phase is null) return;
            SavePhaseMeasured?.Invoke(name, phase.Elapsed.TotalMilliseconds);
            phase.Restart();
        }
        var storeDir = Path.GetDirectoryName(_storePath)!;
        Directory.CreateDirectory(storeDir);
        await _saveGate.WaitAsync(cancellationToken);
        MeasurePhase("directoryAndGate");
        try
        {
            await using var storeLock = await AcquireStoreLockAsync(cancellationToken);
            MeasurePhase("lock");
            var diskGeneration = File.Exists(_storePath) ? ReadStoreGeneration(_storePath) : 0;
            MeasurePhase("generation");
            if (diskGeneration != _loadedGeneration)
                throw new StoreGenerationConflictException(_loadedGeneration, diskGeneration);

            cancellationToken.ThrowIfCancellationRequested();
            var previousGeneration = Store.Generation;
            var nextGeneration = checked(diskGeneration + 1);
            NormalizeBranchIdentityAliases();
            Store.Generation = nextGeneration;
            MeasurePhase("normalize");
            // Serialization stays on the CALLER'S thread on purpose. The backlog asked for it to move
            // into the Task.Run below, but that is unsafe for the reason this method already documented:
            // the gate does not stop the UI thread from running, so once we yield, a click can mutate
            // Store.Sessions while a worker is midway through walking it. Compact output makes this step
            // cheaper without introducing that race; a snapshot cheap enough to hand off does not exist,
            // because building one costs the same walk as serializing.
            var bytes = SerializeStore();
            MeasurePhase("serialize");
            PerfCounters.StoreBytesWritten(bytes.Length);
            PerfCounters.Trace?.Invoke(
                $"save serialize storeMB={bytes.Length / 1048576.0:F0} sessions={Store.Sessions.Count}"
                + $" heapMB={GC.GetTotalMemory(false) / 1048576.0:F0}");
            try
            {
                try
                {
                    await Task.Run(async () =>
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        // `bytes` is immutable from here, so validating it off-thread is safe -- and this
                        // replaces a full Deserialize<AppStoreData> of every chat whose result was
                        // discarded. The shape check is what the commit actually depends on.
                        ValidateStoreShape(bytes, "serialized app store");
                        Directory.CreateDirectory(StoreBackupsDir);
                        var stamp = DateTime.UtcNow.ToString("yyyyMMdd-HHmmss-fff") + "-"
                                    + Guid.NewGuid().ToString("N");
                        var previousBackup = Path.Combine(
                            StoreBackupsDir,
                            StoreBackupPrefix + stamp + "-previous.json");
                        // `bytes` aliases the reusable serialization buffer. Both writes complete inside
                        // this task, and the buffer is only reused by a later save, so the alias is safe
                        // for exactly as long as it is needed.
                        var commitWatch = System.Diagnostics.Stopwatch.StartNew();
                        // One data write per save. The swap itself renames the previous primary into
                        // `previousBackup` as ReplaceFile's backup argument, so the old generation is kept
                        // without a second serialize. There used to be a third write here - a
                        // `-committed.json` copy of the bytes just written - which was a whole extra store
                        // per cycle for a generation the primary already held. Recovery ranks the backup
                        // files by generation and the primary is never torn, so the previous generation is
                        // the fallback the gate asks for ("old or new, never torn"); the newest generation
                        // is no longer duplicated on disk.
                        await DurableFileStore.WriteAtomicAsync(
                            _storePath, bytes, previousBackup, StoreWriteFault);
                        PerfCounters.Trace?.Invoke(
                            $"save commit primaryMs={commitWatch.ElapsedMilliseconds}"
                            + $" storeMB={bytes.Length / 1048576.0:F0}");
                    });
                }
                finally
                {
                    // Retention is a `finally` on purpose: it must also run when the commit itself failed,
                    // which is exactly the case that used to grow this directory without bound. Pruning
                    // used to be the last statement of the success path, so the moment a commit started
                    // failing the snapshots stopped being bounded and grew by two whole-store copies per
                    // attempt - 5.8 GB in under an hour of app-store.json being held open elsewhere.
                    var pruneWatch = System.Diagnostics.Stopwatch.StartNew();
                    PruneStoreBackups();
                    if (pruneWatch.ElapsedMilliseconds >= 100)
                        PerfCounters.Trace?.Invoke($"save pruneMs={pruneWatch.ElapsedMilliseconds}");
                }
                _loadedGeneration = nextGeneration;
            }
            catch (DurableWriteException error) when (error.Committed)
            {
                _loadedGeneration = nextGeneration;
                throw;
            }
            catch
            {
                Store.Generation = previousGeneration;
                throw;
            }
        }
        finally
        {
            // The whole-store byte[] is the largest single managed object in this process (~16-24 MB) and
            // the buffer only pays for itself between CLOSE saves. A merge now commits on a
            // DeferredSaveInterval beat instead of on every sync, so holding it for the life of the
            // process buys nothing but resident memory. `_serializationBufferHint` still right-sizes the
            // next allocation, so the release costs one right-sized array per save and no doubling.
            _serializationBuffer = null;
            _saveGate.Release();
        }
    }

    private async Task<FileStream> AcquireStoreLockAsync(CancellationToken cancellationToken = default)
    {
        var lockPath = _storePath + ".lock";
        Directory.CreateDirectory(Path.GetDirectoryName(lockPath)!);
        IOException? last = null;
        for (var attempt = 0; attempt < StoreLockAttempts; attempt++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                return new FileStream(
                    lockPath,
                    FileMode.OpenOrCreate,
                    FileAccess.ReadWrite,
                    FileShare.None,
                    1,
                    FileOptions.WriteThrough);
            }
            catch (IOException error)
            {
                last = error;
                await Task.Delay(StoreLockRetryDelayMilliseconds, cancellationToken);
            }
        }

        throw new IOException("Timed out waiting for the cross-process app-store writer lock.", last);
    }

    // SaveAsync needs ONE integer off the front of the store to notice a second writer. Recovering it
    // used to cost File.ReadAllBytes of the entire store plus two full JsonDocument.Parse passes over it
    // -- 13.8 MB and ~190 ms of dispatcher time on a 4000-chat archive, on every tag, pin and rename.
    // AppStoreData writes storeSchemaVersion and generation ahead of the sessions map, so a bounded
    // prefix answers the question outright.
    private long ReadStoreGeneration(string path)
    {
        if (TryProbeStoreGeneration(path, out var probed)) return probed;

        // Fallback: anything the probe could not positively confirm is read and validated exactly as
        // before, so no file that used to load stops loading and no corruption that used to throw stops
        // throwing.
        var bytes = File.ReadAllBytes(path);
        PerfCounters.StoreBytesRead(bytes.LongLength);
        ValidateStoreShape(bytes, path);
        PerfCounters.StoreJsonParse();
        using var document = JsonDocument.Parse(bytes);
        return document.RootElement.TryGetProperty("generation", out var generation)
               && generation.TryGetInt64(out var value)
            ? value
            : 0;
    }

    // Trusted ONLY when it positively finds the generation AND sees the sessions map open as an object.
    // Every other outcome -- a reordered or older layout, a header bigger than the probe window, a
    // truncated value, a bad schema version -- returns false and defers to the full read above rather
    // than guessing.
    private static bool TryProbeStoreGeneration(string path, out long generation)
    {
        generation = 0;
        byte[] prefix;
        int read;
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            prefix = new byte[StoreHeaderProbeBytes];
            read = stream.Read(prefix, 0, prefix.Length);
        }
        catch (IOException) { return false; }
        if (read <= 0) return false;

        PerfCounters.StoreBytesRead(read);
        PerfCounters.StoreHeaderScan();

        var reader = new Utf8JsonReader(prefix.AsSpan(0, read), isFinalBlock: false, state: default);
        var haveGeneration = false;
        try
        {
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject) return false;
            while (reader.Read())
            {
                if (reader.TokenType != JsonTokenType.PropertyName || reader.CurrentDepth != 1)
                {
                    if (reader.TokenType == JsonTokenType.EndObject && reader.CurrentDepth == 0) break;
                    continue;
                }

                var name = reader.GetString();
                if (!reader.Read()) return false;

                if (string.Equals(name, "storeSchemaVersion", StringComparison.OrdinalIgnoreCase))
                {
                    if (reader.TokenType != JsonTokenType.Number
                        || !reader.TryGetInt32(out var schema)
                        || schema != 1)
                        return false;
                }
                else if (string.Equals(name, "generation", StringComparison.OrdinalIgnoreCase))
                {
                    if (reader.TokenType != JsonTokenType.Number || !reader.TryGetInt64(out generation))
                        return false;
                    haveGeneration = true;
                }
                else if (string.Equals(name, "sessions", StringComparison.OrdinalIgnoreCase))
                {
                    // Confirms the shape without reading the map itself, which is the whole file.
                    return haveGeneration && reader.TokenType == JsonTokenType.StartObject;
                }
                else if (!reader.TrySkip())
                {
                    return false;   // value runs past the probe window
                }
            }
        }
        catch (JsonException) { return false; }
        catch (InvalidOperationException) { return false; }

        return false;   // never reached `sessions` inside the window
    }

    // The UI sets this to re-run the ACTIVE chat filter (preserving the selection). Every mutation + sync
    // that used to blow the list back to ALL sessions now calls ReapplyList() instead, so an add-to-
    // collection / rename / tag / pin / archive / background sync no longer silently drops your filters.
    public Action? OnReapplyFilter;
    private void ReapplyList()
    {
        if (OnReapplyFilter is not null) OnReapplyFilter();
        else RefreshSessions(OrderedVisibleSessions(Store.Sessions.Values));
    }

    // How many rows the bound list ever holds. Everything past this is unreachable in the UI anyway.
    private const int SessionListCap = 600;

    // The bound list is DIFFED into place, not rebuilt. Clear() + 600 Add() raised 601 CollectionChanged
    // notifications on every keystroke, and each one makes the ListView rebuild item containers on the
    // dispatcher — the freeze the app was reported to have while filtering. Re-running an unchanged
    // filter now raises zero notifications and a one-row delta raises one.
    public void RefreshSessions(IEnumerable<ArchiveSession> sessions, bool preserveOrder = false)
    {
        // WHICH chats are in the list is the caller's filter to decide - only the ORDER is decided here.
        // That division matters for the Archived scope, which hands the retired chats over as its rows:
        // dropping them again here (as this used to) left that tab permanently empty while its label
        // counted them, so the number on the tab could never match what was under it.
        // preserveOrder: the caller already ordered the set deliberately (e.g. by creation date) —
        // re-sorting by pinned/recency here would silently undo that.
        var ordered = preserveOrder
            ? sessions
            : sessions.OrderByDescending(s => s.Pinned).ThenByDescending(s => s.UpdatedAt);

        var desired = new List<ArchiveSession>(SessionListCap);
        foreach (var session in ordered)
        {
            if (desired.Count >= SessionListCap) break;
            if (session.Tags.Count == 0)
            {
                session.Tags.Add("archive");
                if (session.CodeBlocks.Count > 0) session.Tags.Add("code");
            }
            desired.Add(session);
        }

        PerfCounters.SessionListOps(ObservableDiff.Apply(Sessions, desired, static s => s.Id));
    }

    // Archived and "all" scopes must still search CONTENT, which is no longer held per session in
    // memory. The transcript index covers it (default-on); without the index the metadata leg
    // (title/path/tags/codename) answers, which is what the in-memory preview could still do once it
    // stopped carrying transcript text. Bracket-phrase lookup is a pure tag query either way.
    private IReadOnlyList<ArchiveSession> SearchIncludingArchived(
        string query, IReadOnlyList<ArchiveSession>? universe = null)
    {
        var q = (query ?? "").Trim();
        if (q.Length >= 3 && q[0] == '[' && q[^1] == ']')
        {
            var phrase = q[1..^1].Trim();
            return (universe ?? (IEnumerable<ArchiveSession>)new List<ArchiveSession>(Store.Sessions.Values))
                .Where(s => s.SpecialPhrases.Any(p => string.Equals(p, phrase, StringComparison.OrdinalIgnoreCase)))
                .OrderByDescending(s => s.Pinned).ThenByDescending(s => s.UpdatedAt, StringComparer.Ordinal).ToList();
        }
        if (_transcriptSearchEnabled && q.Length > 0)
        {
            var previous = _searchUniverse;
            _searchUniverse = universe;
            try
            {
                return UnifiedSearchAsync(q, 1000).GetAwaiter().GetResult()
                    .Hits.Select(hit => hit.Session).ToList();
            }
            finally { _searchUniverse = previous; }
        }
        return SearchLegacy(q, includeArchived: true, universe: universe);
    }

    // The snapshot a caller supplies when it wants the search OFF the UI thread. It rides a ThreadStatic
    // rather than a parameter because UnifiedSearchAsync is public and its signature is not worth widening
    // for one internal path; the value is read synchronously at method entry, before the first await can
    // move the continuation to another thread.
    [ThreadStatic] private static IReadOnlyList<ArchiveSession>? _searchUniverse;

    // `universe` lets a caller hand in a stable snapshot of the store so the search can run OFF the UI
    // thread: Store.Sessions is a plain Dictionary and may not be enumerated while the UI mutates it.
    // Everything downstream only READS session fields.
    public IReadOnlyList<ArchiveSession> Search(string query, IReadOnlyList<ArchiveSession>? universe = null)
    {
        if (!_transcriptSearchEnabled
            || string.IsNullOrWhiteSpace(query)
            || IsBracketPhraseQuery(query))
            return SearchLegacy(query, universe: universe);

        var previous = _searchUniverse;
        _searchUniverse = universe;
        try
        {
            var result = UnifiedSearchAsync(query, 1000).GetAwaiter().GetResult();
            return result.Hits.Select(hit => hit.Session).ToList();
        }
        finally { _searchUniverse = previous; }
    }

    private IReadOnlyList<ArchiveSession> SearchLegacy(
        string query, bool includeArchived = false, IReadOnlyList<ArchiveSession>? universe = null)
    {
        var all = universe ?? (IReadOnlyList<ArchiveSession>)new List<ArchiveSession>(Store.Sessions.Values);
        if (string.IsNullOrWhiteSpace(query))
        {
            return OrderedVisibleSessions(all).ToList();
        }

        // [phrase] syntax — a fast, PRECISE codename lookup: return ONLY chats explicitly stamped with that
        // special phrase (exact, case-insensitive), with none of the title/text false positives a plain
        // search would pull in. Lets you jump to a whole codenamed set (e.g. "[petunia]") in one keystroke.
        var q = query.Trim();
        if (q.Length >= 3 && q[0] == '[' && q[^1] == ']')
        {
            var phrase = q[1..^1].Trim();
            if (phrase.Length > 0)
                return all
                    .Where(s => (includeArchived || !s.Archived)
                        && s.SpecialPhrases.Any(p => string.Equals(p, phrase, StringComparison.OrdinalIgnoreCase)))
                    .OrderByDescending(s => s.Pinned)
                    .ThenByDescending(s => s.UpdatedAt, StringComparer.Ordinal)
                    .ToList();
        }

        var terms = query.ToLowerInvariant().Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return all
            .Where(session => includeArchived || !session.Archived)
            .Where(session => terms.All(term => SearchText(session).Contains(term, StringComparison.OrdinalIgnoreCase)))
            .OrderByDescending(session => Score(session, terms))
            .ThenByDescending(session => session.Pinned)
            .ThenByDescending(session => session.UpdatedAt)
            .ToList();
    }

    private static bool IsBracketPhraseQuery(string query)
    {
        var value = (query ?? "").Trim();
        return value.Length >= 3 && value[0] == '[' && value[^1] == ']';
    }

    public async Task<UnifiedSearchResult> UnifiedSearchAsync(
        string query,
        int limit = 80,
        CancellationToken cancellationToken = default)
    {
        limit = Math.Clamp(limit, 1, 1000);
        // A caller-supplied snapshot is the whole reason this can run off the UI thread.
        var universe = _searchUniverse;
        var all = universe ?? new List<ArchiveSession>(Store.Sessions.Values);
        if (string.IsNullOrWhiteSpace(query))
        {
            var recent = OrderedVisibleSessions(all)
                .Take(limit)
                .Select(session => new ArchiveSearchHit
                {
                    Session = session,
                    Message = session.Messages.LastOrDefault(),
                    SourceLabel = "recent chat",
                    Snippet = MakeSnippet(
                        session.Messages.LastOrDefault()?.Text
                        ?? session.Text
                        ?? session.LastUserMessage,
                        []),
                    Score = session.Pinned ? 5 : 0,
                    Navigable = !string.IsNullOrWhiteSpace(session.SourcePath)
                        && File.Exists(session.SourcePath),
                })
                .ToList();
            var complete = new SearchCoverage(
                true,
                all.Count,
                all.Count,
                0,
                0,
                true,
                $"Listed {all.Count:N0} known chats.");
            _lastSearchCoverage = complete;
            _lastSearchHits = recent.ToDictionary(
                hit => hit.Session.Id,
                StringComparer.OrdinalIgnoreCase);
            return new UnifiedSearchResult(recent, complete);
        }

        if (IsBracketPhraseQuery(query) || _transcriptSearchIndex is null)
        {
            var legacy = DeepSearchLegacy(query, limit, all);
            var coverage = new SearchCoverage(
                false,
                0,
                all.Count,
                0,
                0,
                false,
                "Transcript search index is unavailable; results use cached metadata and text only.");
            _lastSearchCoverage = coverage;
            _lastSearchHits = legacy.ToDictionary(
                hit => hit.Session.Id,
                StringComparer.OrdinalIgnoreCase);
            return new UnifiedSearchResult(legacy, coverage);
        }

        // Build the large transcript index lazily when search is actually requested. Starting it during
        // archive startup competes with the initial scan and creates a large transient memory/disk spike.
        StartTranscriptSearchIndexBuild(cancellationToken);
        var byId = universe is null
            ? null
            : all.ToDictionary(session => session.Id, StringComparer.OrdinalIgnoreCase);
        var indexWatch = System.Diagnostics.Stopwatch.StartNew();
        var indexed = await _transcriptSearchIndex.SearchAsync(
            query,
            Math.Max(limit, 100),
            id => byId is not null
                ? byId.TryGetValue(id, out var snapshotSession) ? snapshotSession : null
                : Store.Sessions.TryGetValue(id, out var session) ? session : null,
            cancellationToken).ConfigureAwait(false);
        PerfCounters.Trace?.Invoke(
            $"search.index query='{query}' hits={indexed.Hits.Count} ms={indexWatch.ElapsedMilliseconds}");
        var legacyWatch = System.Diagnostics.Stopwatch.StartNew();
        var bySession = indexed.Hits.ToDictionary(
            hit => hit.Session.Id,
            StringComparer.OrdinalIgnoreCase);
        foreach (var metadataHit in DeepSearchLegacy(query, Math.Max(limit, 100), all))
        {
            if (bySession.TryGetValue(metadataHit.Session.Id, out var contentHit))
            {
                contentHit.Score += Math.Max(0, metadataHit.Score);
                if (contentHit.SourceLabel.Length == 0)
                    contentHit.SourceLabel = metadataHit.SourceLabel;
                continue;
            }
            bySession[metadataHit.Session.Id] = metadataHit;
        }
        PerfCounters.Trace?.Invoke(
            $"search.legacy query='{query}' candidates={bySession.Count} ms={legacyWatch.ElapsedMilliseconds}");
        var hits = bySession.Values
            .OrderByDescending(hit => hit.Score)
            .ThenByDescending(hit => hit.Session.Pinned)
            .ThenByDescending(hit => hit.Session.UpdatedAt, StringComparer.Ordinal)
            .Take(limit)
            .ToList();
        _lastSearchCoverage = indexed.Coverage;
        _lastSearchHits = hits.ToDictionary(
            hit => hit.Session.Id,
            StringComparer.OrdinalIgnoreCase);
        return new UnifiedSearchResult(hits, indexed.Coverage);
    }

    // FUZZY full-content search: scan the actual transcript FILES for how many of a pasted turn's distinctive
    // WORDS appear (order-independent), so you can paste a turn — even one from the middle of a long chat,
    // beyond the in-memory 6000-char cap — with a word or two off, in different casing, or stripped of its
    // markdown backticks/quotes by a terminal copy, and still find the chat. Whole-word matching means the
    // stored `nexport` (backticked) still matches your plain "nexport". Parallel + newest-first + bounded.
    public async Task<IReadOnlyList<ArchiveSession>> SearchDiskPhraseAsync(string phrase, int limit = 40)
    {
        var tokens = DistinctiveTokens(phrase);
        if (tokens.Count < 2) return Array.Empty<ArchiveSession>();
        // A short query needs almost all its (few) words; a long paste can lose a couple and still be sure.
        var need = tokens.Count <= 4 ? tokens.Count : (int)Math.Ceiling(tokens.Count * 0.6);
        var sessions = Store.Sessions.Values
            .Where(s => !s.Archived && !string.IsNullOrEmpty(s.SourcePath))
            .OrderByDescending(s => s.UpdatedAt, StringComparer.Ordinal)
            .Take(2000)   // newest 2000 chats — covers everything but pathological archives; keeps it fast
            .ToList();
        var scored = new System.Collections.Concurrent.ConcurrentBag<(ArchiveSession s, int hitCount)>();
        await Task.Run(() =>
        {
            Parallel.ForEach(sessions, new ParallelOptions { MaxDegreeOfParallelism = MaxDiskSearchParallelism }, s =>
            {
                try
                {
                    var path = Path.IsPathRooted(s.SourcePath) ? s.SourcePath : Path.Combine(_rootPath, s.SourcePath);
                    if (!File.Exists(path)) return;
                    var scan = ScanTranscriptTokens(
                        path,
                        tokens,
                        phrase: null,
                        allowFuzzy: false,
                        maxOccurrencesPerToken: 1,
                        stopWhenAllPresent: true);
                    var present = scan.Counts.Count(count => count > 0);
                    if (present >= need) scored.Add((s, present));
                }
                catch { }
            });
        });
        return scored.OrderByDescending(x => x.hitCount).ThenByDescending(x => x.s.UpdatedAt, StringComparer.Ordinal)
            .Take(limit).Select(x => x.s).ToList();
    }

    // Very common words that carry no search signal — dropped so a multi-word query ranks on its
    // distinctive terms, not on "the"/"and" appearing in every transcript.
    private static readonly HashSet<string> SearchStopwords = new(StringComparer.OrdinalIgnoreCase)
    {
        "the","and","for","you","are","this","that","with","was","but","not","can","how","why","what",
        "have","has","from","your","our","get","use","using","made","make","about","when","then","them",
        "into","out","one","two","all","any","some","its","it's","were","did","does","done","also","been",
    };

    // The words of a query worth searching: lowercase, 3+ letters/digits, stopwords removed, deduped, capped.
    private static List<string> ContentQueryTokens(string query) =>
        System.Text.RegularExpressions.Regex.Matches((query ?? "").ToLowerInvariant(), "[a-z0-9]{3,}")
            .Select(m => m.Value)
            .Where(t => !SearchStopwords.Contains(t))
            .Distinct()
            .Take(12)
            .ToList();

    // True when a query contains words worth scanning transcripts for. Callers that report a result to a
    // human need this to tell "the search ran and matched nothing" apart from "there was nothing to
    // search" — printing "0 matches" for a query of stopwords is a wrong answer, not an empty one.
    public static bool HasSearchableContentQuery(string? query) => ContentQueryTokens(query ?? "").Count > 0;

    // Count (capped) case-insensitive, non-overlapping occurrences of a needle in a haystack.
    private static int CountOccurrencesCI(string haystack, string needle, int cap = 50)
    {
        if (string.IsNullOrEmpty(needle)) return 0;
        int n = 0, i = 0;
        while ((i = haystack.IndexOf(needle, i, StringComparison.OrdinalIgnoreCase)) >= 0)
        {
            n++; i += needle.Length;
            if (n >= cap) break;
        }
        return n;
    }

    // A readable snippet from a raw JSONL window around the first match — strips JSON escaping/braces.
    private static string BuildFileSnippet(string raw, int idx, int span = 150)
    {
        if (idx < 0 || string.IsNullOrEmpty(raw)) return "";
        var start = Math.Max(0, idx - span / 3);
        var end = Math.Min(raw.Length, idx + span);
        var frag = raw.Substring(start, end - start);
        frag = Regex.Replace(frag, @"\\[nrt]", " ");
        frag = Regex.Replace(frag, "[\\\\{}\\[\\]\"]", " ");
        frag = Regex.Replace(frag, "\\s+", " ").Trim();
        return (start > 0 ? "…" : "") + frag + (end < raw.Length ? "…" : "");
    }

    // CONTENT-FIRST deep search: scan the REAL transcript files for the query's words and rank by how many
    // times they occur (frequency) plus a strong title/customTitle boost — so remembering a word or two from
    // a chat ("promicro", "venpod magenta", "tranzit parity") surfaces THAT chat, not path-token noise. Exact
    // substring is primary; long tokens also match close (typo'd) words on smaller files. Parallel + bounded.
    public async Task<IReadOnlyList<ArchiveSearchHit>> DeepSearchContentAsync(string query, int limit = 300)
    {
        if (_transcriptSearchEnabled)
            return (await UnifiedSearchAsync(query, limit).ConfigureAwait(false)).Hits;

        var tokens = ContentQueryTokens(query);
        if (tokens.Count == 0) return Array.Empty<ArchiveSearchHit>();
        var phrase = Regex.Replace((query ?? "").Trim().ToLowerInvariant(), "\\s+", " ");
        var need = tokens.Count <= 2 ? tokens.Count : (int)Math.Ceiling(tokens.Count * 0.6);

        var sessions = Store.Sessions.Values
            .Where(s => !s.Archived && !string.IsNullOrEmpty(s.SourcePath))
            .OrderByDescending(s => s.UpdatedAt, StringComparer.Ordinal)
            .Take(3000)
            .ToList();

        var scored = new System.Collections.Concurrent.ConcurrentBag<ArchiveSearchHit>();
        await Task.Run(() =>
        {
            Parallel.ForEach(sessions, new ParallelOptions { MaxDegreeOfParallelism = MaxDiskSearchParallelism }, s =>
            {
                try
                {
                    var path = Path.IsPathRooted(s.SourcePath) ? s.SourcePath : Path.Combine(_rootPath, s.SourcePath);
                    if (!File.Exists(path)) return;
                    var len = new FileInfo(path).Length;
                    var allowFuzzy = len < 3L * 1024 * 1024;
                    var scan = ScanTranscriptTokens(
                        path,
                        tokens,
                        phrase,
                        allowFuzzy,
                        maxOccurrencesPerToken: 25,
                        stopWhenAllPresent: false);

                    var titleLower = (s.DisplayTitle ?? "").ToLowerInvariant();
                    var present = 0;
                    var contentScore = 0;
                    var titleHits = 0;
                    var matched = new List<string>();
                    for (var i = 0; i < tokens.Count; i++)
                    {
                        var t = tokens[i];
                        var inTitle = titleLower.Contains(t);
                        if (inTitle) titleHits++;
                        var c = scan.Counts[i];
                        if (c > 0)
                        {
                            present++; matched.Add(t);
                            contentScore += Math.Min(c, 25);
                        }
                        else if (scan.FuzzyMatches[i])
                        {
                            present++; matched.Add(t + "~");
                            contentScore += 4;
                        }
                        else if (inTitle) { matched.Add(t); }
                    }
                    if (titleHits == 0 && allowFuzzy)
                        titleHits = tokens.Count(t => t.Length >= 5 && HasCloseToken(t, titleLower));

                    if (present < need && titleHits == 0) return;   // not enough of the query is in this chat

                    var score = contentScore + titleHits * 60;
                    if (present == tokens.Count && tokens.Count > 1) score += 40;             // every word present
                    if (phrase.Length > tokens[0].Length && scan.ExactPhrase) score += 80;  // exact phrase

                    scored.Add(new ArchiveSearchHit
                    {
                        Session = s,
                        SourceLabel = present == 0 ? "title" : (titleHits > 0 ? "title + content" : "chat content"),
                        Snippet = scan.Snippet.Length > 0 ? scan.Snippet : (s.DisplayTitle ?? ""),
                        MatchedTerms = string.Join(", ", matched.Distinct()),
                        Score = score
                    });
                }
                catch { }
            });
        });
        return scored.OrderByDescending(h => h.Score)
            .ThenByDescending(h => h.Session.Pinned)
            .ThenByDescending(h => h.Session.UpdatedAt, StringComparer.Ordinal)
            .Take(limit)
            .ToList();
    }

    // The distinctive WORDS of a phrase (lowercase, 4+ letters/digits, deduped, capped) — the rare/meaningful
    // ones that identify a specific turn, skipping short filler ("the", "is"). Matched whole so surrounding
    // markdown/punctuation in the transcript never matters.
    private sealed record TranscriptTokenScan(
        int[] Counts,
        bool[] FuzzyMatches,
        bool ExactPhrase,
        string Snippet);

    private static TranscriptTokenScan ScanTranscriptTokens(
        string path,
        IReadOnlyList<string> tokens,
        string? phrase,
        bool allowFuzzy,
        int maxOccurrencesPerToken,
        bool stopWhenAllPresent)
    {
        var counts = new int[tokens.Count];
        var fuzzyMatches = new bool[tokens.Count];
        var exactPhrase = false;
        var snippet = "";

        bool ScanSegment(long start, long length)
        {
            using var stream = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete,
                bufferSize: 64 * 1024,
                FileOptions.SequentialScan);
            var discardInitialPartialLine = false;
            if (start > 0)
            {
                stream.Position = start - 1;
                var prior = stream.ReadByte();
                discardInitialPartialLine = prior is not ('\n' or '\r');
            }
            stream.Position = start;
            using var limited = new ReadLimitStream(stream, length);
            using var text = new StreamReader(
                limited,
                Encoding.UTF8,
                detectEncodingFromByteOrderMarks: start == 0,
                bufferSize: 64 * 1024);
            var reader = new BoundedTextLineReader(
                text,
                MaxLineChars,
                bufferSize: 64 * 1024,
                discardOversizedLine: true);

            if (discardInitialPartialLine)
            {
                try { _ = reader.ReadLine(); }
                catch (InvalidDataException) { }
            }

            while (true)
            {
                string? line;
                try { line = reader.ReadLine(); }
                catch (InvalidDataException) { continue; }
                if (line is null) return false;

                if (!exactPhrase
                    && !string.IsNullOrWhiteSpace(phrase)
                    && line.Contains(phrase, StringComparison.OrdinalIgnoreCase))
                    exactPhrase = true;

                string? lower = null;
                for (var i = 0; i < tokens.Count; i++)
                {
                    var token = tokens[i];
                    if (counts[i] < maxOccurrencesPerToken)
                    {
                        var found = CountOccurrencesCI(
                            line,
                            token,
                            maxOccurrencesPerToken - counts[i]);
                        if (found > 0)
                        {
                            counts[i] += found;
                            if (snippet.Length == 0)
                            {
                                var index = line.IndexOf(token, StringComparison.OrdinalIgnoreCase);
                                if (index >= 0) snippet = BuildFileSnippet(line, index);
                            }
                        }
                    }

                    if (allowFuzzy
                        && counts[i] == 0
                        && !fuzzyMatches[i]
                        && token.Length >= 5)
                    {
                        lower ??= line.ToLowerInvariant();
                        fuzzyMatches[i] = HasCloseToken(token, lower);
                    }
                }

                if (stopWhenAllPresent && counts.All(count => count > 0))
                    return true;
            }
        }

        var fileLength = new FileInfo(path).Length;
        if (fileLength <= MaxDiskSearchBytesPerFile)
        {
            ScanSegment(0, fileLength);
        }
        else
        {
            var half = MaxDiskSearchBytesPerFile / 2;
            var complete = ScanSegment(0, half);
            if (!complete)
                ScanSegment(fileLength - half, half);
        }

        return new TranscriptTokenScan(counts, fuzzyMatches, exactPhrase, snippet);
    }

    private sealed class ReadLimitStream(Stream inner, long limit) : Stream
    {
        private long _remaining = limit;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_remaining <= 0) return 0;
            var read = inner.Read(buffer, offset, (int)Math.Min(count, _remaining));
            _remaining -= read;
            return read;
        }

        public override int Read(Span<byte> buffer)
        {
            if (_remaining <= 0) return 0;
            var read = inner.Read(buffer[..(int)Math.Min(buffer.Length, _remaining)]);
            _remaining -= read;
            return read;
        }

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default)
        {
            if (_remaining <= 0) return ValueTask.FromResult(0);
            return ReadLimitedAsync(buffer[..(int)Math.Min(buffer.Length, _remaining)], cancellationToken);
        }

        private async ValueTask<int> ReadLimitedAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken)
        {
            var read = await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
            _remaining -= read;
            return read;
        }

        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private static List<string> DistinctiveTokens(string phrase) =>
        System.Text.RegularExpressions.Regex.Matches((phrase ?? "").ToLowerInvariant(), "[a-z0-9]{4,}")
            .Select(m => m.Value).Distinct().Take(16).ToList();

    public IReadOnlyList<ArchiveSearchHit> DeepSearch(string query, int limit = 80)
    {
        if (_transcriptSearchEnabled)
            return UnifiedSearchAsync(query, limit).GetAwaiter().GetResult().Hits;
        return DeepSearchLegacy(query, limit);
    }

    private IReadOnlyList<ArchiveSearchHit> DeepSearchLegacy(
        string query, int limit = 80, IReadOnlyList<ArchiveSession>? universe = null)
    {
        var visible = (universe ?? (IReadOnlyList<ArchiveSession>)new List<ArchiveSession>(Store.Sessions.Values))
            .Where(session => !session.Archived);
        if (string.IsNullOrWhiteSpace(query))
        {
            return OrderedVisibleSessions(visible)
                .Take(limit)
                .Select(session => new ArchiveSearchHit
                {
                    Session = session,
                    Message = session.Messages.LastOrDefault(),
                    SourceLabel = "recent chat",
                    Snippet = MakeSnippet(
                        session.Messages.LastOrDefault()?.Text
                        ?? session.Text
                        ?? session.LastUserMessage,
                        []),
                    Score = session.Pinned ? 5 : 0
                })
                .ToList();
        }

        var terms = QueryTerms(query);
        return visible
            .SelectMany(session => DeepHitsForSession(session, terms))
            .OrderByDescending(hit => hit.Score)
            .ThenByDescending(hit => hit.Session.Pinned)
            .ThenByDescending(hit => hit.Session.UpdatedAt)
            .Take(limit)
            .ToList();
    }

    public async Task RenameSessionAsync(ArchiveSession session, string title)
    {
        session.CustomTitle = CleanTitle(title);
        await SaveAsync();
        ReapplyList();
    }

    // Set the app-only display override (CustomTitle) for a chat by session id — the web tab-rename's
    // "App name" field. Only meaningful for an indexed chat (the override lives in THIS app's store); an
    // empty title clears the override so the native name shows again. Distinct from RenameNativeByIdAsync.
    public async Task<bool> RenameAppTitleByIdAsync(string sessionId, string title)
    {
        if (string.IsNullOrWhiteSpace(sessionId)) return false;
        var existing = Store.Sessions.Values.FirstOrDefault(s =>
            string.Equals(s.Id, sessionId, StringComparison.OrdinalIgnoreCase) ||
            s.Aliases.Any(a => string.Equals(a, sessionId, StringComparison.OrdinalIgnoreCase)));
        if (existing is null) return false;
        await RenameSessionAsync(existing, title ?? "");
        return true;
    }

    // Rename the chat's NATIVE name (the tool's own title) and persist + refresh. Returns the write
    // status. Distinct from RenameSessionAsync (which sets the app-only CustomTitle).
    public async Task<string?> RenameNativeAsync(ArchiveSession session, string title)
    {
        var status = await TryWriteCanonicalNameAsync(session, title);
        await SaveAsync();
        ReapplyList();
        return status;
    }

    // Native-rename a chat by its session id (used by the remote/web rename of a running session, which
    // may not be in the archive). Prefers an indexed session (so the app's state updates too); otherwise
    // writes straight to the tool's store by id (codex DB) / transcript (claude). Returns a status.
    public async Task<string?> RenameNativeByIdAsync(string tool, string sessionId, string title)
    {
        if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(title))
            return "rename needs a session id and a title.";
        var existing = Store.Sessions.Values.FirstOrDefault(s =>
            string.Equals(s.Id, sessionId, StringComparison.OrdinalIgnoreCase) ||
            s.Aliases.Any(a => string.Equals(a, sessionId, StringComparison.OrdinalIgnoreCase)));
        if (existing is not null)
        {
            if (!string.Equals(existing.Tool, tool, StringComparison.OrdinalIgnoreCase))
                return "Session tool does not match the requested native rename; names unchanged.";
            return await RenameNativeAsync(existing, title);
        }
        var transient = new ArchiveSession { Id = sessionId, Tool = tool, SourcePath = ResolveClaudeTranscriptPath(tool, sessionId) ?? "" };
        return await TryWriteCanonicalNameAsync(transient, title);
    }

    public async Task<(bool Ok, string Detail, bool Uncertain)> RenameNativeRemoteAsync(
        string tool, string sessionId, string title, string intentId, string expectedRevision)
    {
        if (tool != "claude") return (false, "Codex titles its own sessions; native rename requires Claude", false);
        if (string.IsNullOrWhiteSpace(intentId) || string.IsNullOrWhiteSpace(expectedRevision)
            || string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(title))
            return (false, "session, title, intentId and expectedRevision required", false);
        var clean = CleanTitle(title);
        var fingerprint = Revision(JsonSerializer.Serialize(new { tool, sessionId, title = clean, expectedRevision }));
        // Reload before both replay and revision checks: an in-memory receipt is not durable proof.
        await LoadStoreStateAsync();
        if (Store.ManagementOperations.TryGetValue(intentId, out var prior))
        {
            if (prior.Type != "rename" || prior.PayloadFingerprint != fingerprint)
                return (false, "intent collision", false);
            if (prior.State == "applied") return (true, "native rename already applied", false);
            if (prior.State == "refused") return (false, prior.Detail, false);
            var pendingSession = ResolveSessionByIdOrAlias(sessionId, tool);
            if (pendingSession is null) return (false, "native rename source unavailable for reconciliation", true);
            try
            {
                if (!new CodexLocalRetrieval.Core.Remote.SessionLaunchGovernor().TryAcquire(
                    new(pendingSession.Id, pendingSession.Aliases, "claude", "native-rename", "native title reconciliation", "", "", ""),
                    out var recoveryClaim, out _))
                    return (false, "native rename reconciliation custody is busy or unverified", true);
                using var recoveryCustody = recoveryClaim;
                // Exclude writers while checking the marker and committing the recovered model title.
                using var source = new FileStream(pendingSession.SourcePath, FileMode.Open, FileAccess.Read, FileShare.Read);
                using var reader = new StreamReader(source);
                var lines = new BoundedTextLineReader(reader, MaxLineChars);
                var clock = System.Diagnostics.Stopwatch.StartNew();
                var found = false;
                string? latestTitle = null;
                while (lines.ReadLine() is { } line)
                {
                    if (clock.Elapsed > TimeSpan.FromSeconds(10))
                        return (false, "native rename reconciliation deadline exceeded; outcome unconfirmed", true);
                    using var record = JsonDocument.Parse(line);
                    var row = record.RootElement;
                    if (row.ValueKind != JsonValueKind.Object) continue;
                    if (!row.TryGetProperty("type", out var type) || type.GetString() != "custom-title") continue;
                    if (row.TryGetProperty("customTitle", out var value) && value.ValueKind == JsonValueKind.String)
                        latestTitle = value.GetString();
                    if (row.TryGetProperty("muxRenameIntent", out var marker) && marker.GetString() == intentId
                        && row.TryGetProperty("muxRenameFingerprint", out var digest) && digest.GetString() == fingerprint)
                        found = true;
                }
                if (!found) return (false, "native rename outcome unconfirmed; source has no committed intent marker", true);
                // A later native title wins; confirming an old intent must never restore its old title.
                if (latestTitle is not null) pendingSession.Title = latestTitle;
                prior.State = "applied";
                prior.UpdatedAt = DateTime.UtcNow.ToString("O");
                ReapplyList();
                await SaveAsync();
                return (true, "native rename reconciled from transcript intent marker", false);
            }
            catch
            {
                await LoadStoreStateAsync();
                return (false, "native rename reconciliation unconfirmed", true);
            }
        }
        var session = ResolveSessionByIdOrAlias(sessionId, tool);
        if (session is null) return (false, "exact chat not found in the authoritative archive", false);
        if (RemoteManagementRevision(session) != expectedRevision)
            return (false, "chat metadata changed; refresh and retry", false);
        if (Store.ManagementOperations.Values.Any(op => op.Type == "rename" && op.ResultId == session.Id && op.State == "prepared"))
            return (false, "an earlier native rename is unconfirmed; reconcile before renaming", false);
        var receipt = new ManagementOperation
        {
            Type = "rename", PayloadFingerprint = fingerprint, ResultId = session.Id,
            State = "prepared", UpdatedAt = DateTime.UtcNow.ToString("O")
        };
        Store.ManagementOperations[intentId] = receipt;
        CodexLocalRetrieval.Core.Remote.SessionLaunchLease? writeClaim = null;
        FileStream? writeHandle = null;
        try
        {
            // A generation conflict here prevents touching the transcript at all.
            await SaveAsync();
            var writeStarted = false;
            var status = await Task.Run(() => WriteClaudeCustomTitle(session, clean, intentId, fingerprint,
                () => writeStarted = true, (claim, handle) => { writeClaim = claim; writeHandle = handle; }));
            if (NativeRenameSucceeded(status)) session.Title = clean;
            receipt.State = NativeRenameSucceeded(status) ? "applied" : writeStarted ? "prepared" : "refused";
            receipt.Detail = status ?? "native rename not confirmed";
            receipt.UpdatedAt = DateTime.UtcNow.ToString("O");
            ReapplyList();
            await SaveAsync();
            return (receipt.State == "applied", receipt.Detail, receipt.State == "prepared");
        }
        catch
        {
            await LoadStoreStateAsync();
            // The transcript and app store are separate durable boundaries. Do not retry a write
            // when the applied receipt could not be confirmed, even if the requested title is visible.
            return (false, "native rename outcome unconfirmed; reconcile before issuing another rename", true);
        }
        finally
        {
            writeHandle?.Dispose();
            writeClaim?.Dispose();
        }
    }

    private static string? ResolveClaudeTranscriptPath(string tool, string id)
    {
        if (string.Equals(tool, "codex", StringComparison.OrdinalIgnoreCase)) return null; // codex renames by DB id
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects");
            if (Directory.Exists(root))
                foreach (var dir in Directory.EnumerateDirectories(root))
                {
                    var f = Path.Combine(dir, id + ".jsonl");
                    if (File.Exists(f)) return f;
                }
        }
        catch { }
        return null;
    }

    // Remember metadata for the next new chat started in `cwd` with `tool`. Only one unresolved launch
    // per tool+cwd is allowed: two intents observing the same folder snapshot cannot be matched safely.
    public async Task<string> QueuePendingNewChatAsync(
        string tool,
        string cwd,
        string collectionId = "",
        string customTitle = "",
        string specialPhrase = "",
        string launchMode = NativeLaunchMode,
        string handoffFromId = "")
    {
        tool = (tool ?? "").Trim().ToLowerInvariant();
        cwd = (cwd ?? "").Trim();
        collectionId = (collectionId ?? "").Trim();
        if (cwd.Length == 0 || (tool != "claude" && tool != "codex")) return "";
        if (collectionId.Length > 0 && !Store.Collections.ContainsKey(collectionId)) return "";
        ReconcilePendingNewChats();
        // Starting again is an explicit user decision to supersede an unresolved launch in this exact
        // tool+folder. Never let a stale pending intent become a permanent mutex that prevents launching.
        Store.PendingNewChats.RemoveAll(p =>
            string.Equals(p.Tool, tool, StringComparison.OrdinalIgnoreCase)
            && NormalizePath(p.Cwd) == NormalizePath(cwd));

        var intentId = Guid.NewGuid().ToString("N");
        Store.PendingNewChats.Add(new PendingNewChat
        {
            IntentId = intentId,
            Cwd = cwd,   // keep the ORIGINAL cwd so we can find the Claude project folder (case-encoded)
            Tool = tool,
            LaunchMode = NormalizeLaunchMode(launchMode),
            CollectionId = collectionId,
            CustomTitle = CleanTitle(customTitle ?? ""),
            SpecialPhrase = (specialPhrase ?? "").Trim(),
            CreatedAt = DateTime.UtcNow.ToString("O"),
            KnownIds = ClaudeFolderTranscripts(cwd).Select(t => t.id).ToList(),   // snapshot ids already there
            HandoffFromId = (handoffFromId ?? "").Trim()
        });
        await SaveAsync();
        return intentId;
    }

    public async Task CancelPendingNewChatAsync(string intentId)
    {
        var removed = Store.PendingNewChats.RemoveAll(p =>
            string.Equals(p.IntentId, intentId, StringComparison.Ordinal));
        if (removed > 0) await SaveAsync();
    }

    // (id, creation-time) of every Claude transcript currently in the project folder for `cwd`. The folder
    // name is the cwd with [\/:.\s] -> '-' (Claude may also lowercase the drive letter), so we match the
    // directory case-insensitively. Returns empty if the folder doesn't exist yet (no chats there).
    private List<(string id, DateTime created)> ClaudeFolderTranscripts(string cwd)
    {
        var list = new List<(string, DateTime)>();
        try
        {
            var root = _claudeSessionsRoot;
            if (!Directory.Exists(root)) return list;
            var want = EncodeClaudeProjectFolder(cwd);
            var folder = Directory.EnumerateDirectories(root)
                .FirstOrDefault(d => string.Equals(Path.GetFileName(d), want, StringComparison.OrdinalIgnoreCase));
            if (folder is not null)
                foreach (var f in Directory.EnumerateFiles(folder, "*.jsonl"))
                {
                    if (_restrictTranscriptSources) ValidateRestrictedPath(f, _claudeSessionsRoot);
                    DateTime ct; try { ct = File.GetCreationTimeUtc(f); } catch { ct = DateTime.UtcNow; }
                    list.Add((Path.GetFileNameWithoutExtension(f), ct));
                }
        }
        catch { }
        return list;
    }

    // File freshly-started "Start chat" sessions into their target collection. Runs cheap (one folder
    // listing per pending) and on the UI thread (the caller mutates the store). Returns true if anything
    // was filed/dropped. Claude: the new chat = the transcript that appeared in the cwd folder since launch
    // (KnownIds snapshot). Codex: the most-recent codex session in that cwd created after launch.
    public async Task<bool> ReconcilePendingNewChatsAsync()
    {
        var changed = ReconcilePendingNewChats();
        if (changed) { await SaveAsync(); ReapplyList(); }
        return changed;
    }

    // File freshly-indexed sessions into the collection a "Start chat" targeted, matching by tool +
    // normalized cwd + creation time. Drops filed/expired/orphaned entries. Pure in-memory (the caller
    // saves). Expires entries older than 2h so a chat that was never actually started doesn't linger.
    private bool ReconcilePendingNewChats()
    {
        if (Store.PendingNewChats.Count == 0) return false;
        var now = DateTimeOffset.UtcNow;
        var keep = new List<PendingNewChat>();
        var changed = false;
        foreach (var p in Store.PendingNewChats)
        {
            // Durable remote starts require launch-owned identity evidence, not a cwd/time candidate.
            if (Store.ManagementOperations.Values.Any(operation => operation.Type == "startchat"
                    && operation.StartChatLaunch?.PendingIntentId == p.IntentId))
            {
                keep.Add(p);
                continue;
            }
            if (!DateTimeOffset.TryParse(p.CreatedAt, null, System.Globalization.DateTimeStyles.AdjustToUniversal, out var created))
            {
                keep.Add(p);
                continue;
            }
            if (created != default && now - created > TimeSpan.FromHours(24)) { changed = true; continue; }   // expired -> drop
            ArchiveCollection? collection = null;
            if (!string.IsNullOrWhiteSpace(p.CollectionId)
                && !Store.Collections.TryGetValue(p.CollectionId, out collection))
            {
                changed = true;
                continue;
            }

            string? newId = null;
            if (string.Equals(p.Tool, "codex", StringComparison.OrdinalIgnoreCase))
            {
                // Codex has no per-cwd folder. Bind only when exactly one candidate exists.
                var cwdN = NormalizePath(p.Cwd);
                var candidates = Store.Sessions.Values
                    .Where(s => string.Equals(s.Tool, "codex", StringComparison.OrdinalIgnoreCase) && NormalizePath(s.Workspace) == cwdN)
                    .Where(s => DateTimeOffset.TryParse(s.CreatedAt, out var c) && c >= created.AddSeconds(-5))
                    .OrderBy(s => s.CreatedAt, StringComparer.Ordinal)
                    .Select(s => s.Id)
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .Take(2)
                    .ToList();
                if (candidates.Count == 1) newId = candidates[0];
            }
            else
            {
                // Claude: bind only when exactly one transcript appeared since the launch snapshot.
                var known = new HashSet<string>(p.KnownIds ?? new List<string>(), StringComparer.OrdinalIgnoreCase);
                var candidates = ClaudeFolderTranscripts(p.Cwd)
                    .Where(t => !known.Contains(t.id))
                    .OrderBy(t => t.created)
                    .Select(t => t.id)
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .Take(2)
                    .ToList();
                if (candidates.Count == 1) newId = candidates[0];
            }

            if (!string.IsNullOrEmpty(newId))
            {
                var session = Store.Sessions.Values.FirstOrDefault(s =>
                    string.Equals(s.Id, newId, StringComparison.OrdinalIgnoreCase)
                    || s.Aliases.Any(a => string.Equals(a, newId, StringComparison.OrdinalIgnoreCase)));
                if (session is null)
                {
                    if (collection is not null && !collection.SessionIds.Contains(newId))
                    {
                        collection.SessionIds.Add(newId);
                        changed = true;
                    }
                    if (!string.IsNullOrWhiteSpace(p.CustomTitle)
                        || !string.IsNullOrWhiteSpace(p.SpecialPhrase)
                        || !string.IsNullOrWhiteSpace(p.HandoffFromId))
                        keep.Add(p);
                    else
                        changed = true;
                    continue;
                }

                if (collection is not null && !collection.SessionIds.Contains(session.Id))
                    collection.SessionIds.Add(session.Id);
                if (!string.IsNullOrWhiteSpace(p.CustomTitle))
                    session.CustomTitle = CleanTitle(p.CustomTitle);
                AddSpecialPhrase(session, p.SpecialPhrase);
                session.LaunchMode = NormalizeLaunchMode(p.LaunchMode);
                if (!string.IsNullOrWhiteSpace(p.HandoffFromId))
                    session.HandoffFromId = p.HandoffFromId.Trim();
                changed = true;   // filed -> drop the pending entry
            }
            else keep.Add(p);     // no new chat yet -> keep waiting (up to 24h)
        }
        if (changed) Store.PendingNewChats = keep;
        return changed;
    }

    public async Task TogglePinAsync(ArchiveSession session)
    {
        session.Pinned = !session.Pinned;
        await SaveAsync();
        ReapplyList();
    }

    public async Task ArchiveSessionAsync(ArchiveSession session)
    {
        // Retiring is the LAST tier, so only something that was in play can be retired: a chat archived
        // straight from the general populace still counts as vetted out of it, never as both.
        await SaveSessionChangeAsync(session, s => { s.Vetted = true; s.Archived = true; return Task.CompletedTask; });
    }

    // The app and the retrieval server both keep this store, and the store's generation fence refuses a
    // save that would clobber the other writer's work (correctly - the server's sync has parsed chats the
    // app has not seen). So a refused save is not an error to show the user: re-read the authoritative
    // store and re-apply the change to the live instance, once. `apply` must therefore be able to run
    // twice, and works on whichever instance is current at the time.
    private async Task<ArchiveSession> SaveSessionChangeAsync(ArchiveSession session, Func<ArchiveSession, Task> apply)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                await _storeSwapGate.WaitAsync();
                try
                {
                    // Resolve the live instance INSIDE the gate, then keep the store from being replaced
                    // until the save has committed it: the instance this change lands on must be the one
                    // that gets serialized. Both halves are needed. A lookup taken before the wait is
                    // already defeated - waiting for the gate can itself outlast a concurrent load that
                    // replaces the store - and without the hold the save serializes the replacement (which
                    // never saw the change), passes the fence, and reports success for work thrown away.
                    if (Store.Sessions.TryGetValue(session.Id, out var live)) session = live;
                    await apply(session);
                    await SaveAsync();
                    ReapplyList();
                    return session;
                }
                finally { _storeSwapGate.Release(); }
            }
            catch (StoreGenerationConflictException) when (attempt == 0)
            {
                // The other writer's commit won. Adopt their store and re-apply to the fresh instance -
                // the gate is already released, so this load can take it.
                await LoadAsync();
                if (Store.Sessions.TryGetValue(session.Id, out var fresh)) session = fresh;
            }
        }
    }

    // Vet a chat: give it a real name and a phrase, and promote it out of the general populace into
    // Active. The gate is a name AND a phrase, or nothing happens. The name goes to the chat's OWN
    // (native) title so it reads the same here and in the tool's resume list; that write is made directly
    // rather than through RenameNativeAsync, because the name, the phrase and the tier must land in ONE
    // save - a vet that saved the name but not the promotion, or the phrase with no tier move, would be a
    // half-vetted chat. Returns the native-write status so the caller can say when the tool's side
    // refused it (a live or unverified transcript defers a native rename) - the vet still lands, and the
    // typed name is kept as the app name so it is never silently thrown away.
    public async Task<(bool Vetted, string? RenameStatus)> VetSessionAsync(ArchiveSession session, string nativeName, string phrase)
    {
        var name = CleanTitle(nativeName);
        if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(phrase))
            return (false, "Vetting needs a name and a phrase.");
        string? status = null;
        await SaveSessionChangeAsync(session, async s =>
        {
            status = await TryWriteCanonicalNameAsync(s, name);
            // The typed name has to be the name this chat is listed under, whichever side ends up carrying
            // it: the tool's own field when the write landed, and otherwise the app-assigned name - which the
            // list prefers for a vetted chat, precisely so a deferred native write cannot hide the name (the
            // tool's field is stale then, and a stale name reads as a vet that did not save).
            s.CustomTitle = NativeRenameSucceeded(status) ? "" : name;
            ReplacePhrases(s, new[] { phrase.Trim() });
            s.Vetted = true;
        });
        return (true, status);
    }

    // Undo a vet: the chat goes back to the general populace. Kept as the honest inverse of a right-click
    // that was a mistake — without it a mis-vet would be permanent, since retiring is a different door.
    public async Task UnvetSessionAsync(ArchiveSession session)
    {
        await SaveSessionChangeAsync(session, s => { s.Vetted = false; s.Archived = false; return Task.CompletedTask; });
    }

    public async Task AddToCollectionAsync(ArchiveSession session, string collectionName, string? deckId = null)
    {
        var deck = ResolveDeckId(deckId ?? MainDeckId);
        var id = DeckCollectionId(collectionName, deck);
        if (!Store.Collections.TryGetValue(id, out var collection))
        {
            collection = new ArchiveCollection { Id = id, Name = collectionName, Color = Store.Settings.AccentHex, DeckId = deck };
            Store.Collections[id] = collection;
        }
        else if (string.IsNullOrWhiteSpace(collection.DeckId)) collection.DeckId = deck;
        if (!collection.SessionIds.Contains(session.Id)) collection.SessionIds.Add(session.Id);
        await SaveAsync();
    }

    // Create an empty collection from the Collections control panel (no chat needed yet). Returns
    // the collection, whether it was newly created or already existed under the same slug — so an
    // agent self-filing into the same name later lands in this exact collection.
    public async Task<ArchiveCollection> CreateCollectionAsync(string collectionName, string? deckId = null)
    {
        var deck = ResolveDeckId(deckId ?? ActiveDeckId);
        var id = DeckCollectionId(collectionName, deck);
        if (!Store.Collections.TryGetValue(id, out var collection))
        {
            collection = new ArchiveCollection { Id = id, Name = collectionName, Color = Store.Settings.AccentHex, DeckId = deck };
            Store.Collections[id] = collection;
            await SaveAsync();
            WriteAutoBackup();   // keep the latest app backup reflecting the new project
        }
        return collection;
    }

    // Add a chat to an EXISTING collection by its id (used by the "Add to collection" menus, which
    // already know the collection - avoids any name/deck ambiguity).
    public async Task AddToCollectionByIdAsync(ArchiveSession session, string collectionId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var col)) return;
        if (!col.SessionIds.Contains(session.Id)) col.SessionIds.Add(session.Id);
        await SaveAsync();
    }

    // Bulk add: file several chats into ONE existing collection with a single save (multi-select
    // "add to collection" — avoids re-serializing the whole store once per chat). Returns how many
    // were newly added (already-members are skipped, so re-adding is a no-op).
    public async Task<int> AddManyToCollectionByIdAsync(IEnumerable<ArchiveSession> sessions, string collectionId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var col)) return 0;
        var added = 0;
        foreach (var s in sessions)
        {
            if (s is null || string.IsNullOrEmpty(s.Id)) continue;
            if (!col.SessionIds.Contains(s.Id)) { col.SessionIds.Add(s.Id); added++; }
        }
        if (added > 0) await SaveAsync();
        return added;
    }

    // A live multiplex tab with no indexed chat (a shell you started `claude`/`codex` in yourself) has no
    // ArchiveSession, so "add all tabs to a collection" used to silently skip it. Materialize a lightweight
    // NAMED placeholder (tagged "mux-tab") keyed by the tab name so the whole open working set is captured.
    // Idempotent — re-adding the same tab reuses its placeholder. Not resumable (no transcript); it's a marker.
    public ArchiveSession EnsureMuxTabPlaceholder(string muxName, string tool)
    {
        muxName = (muxName ?? "").Trim();
        var id = "muxtab:" + muxName.ToLowerInvariant();
        if (Store.Sessions.TryGetValue(id, out var existing)) return existing;
        var now = DateTime.UtcNow.ToString("O");
        var s = new ArchiveSession
        {
            Id = id,
            Title = muxName,
            Tool = string.Equals(tool, "codex", StringComparison.OrdinalIgnoreCase) ? "codex" : "claude",
            SourcePath = "",
            CreatedAt = now,
            UpdatedAt = now,
            Workspace = "Live multiplex tab",
            WorkspaceName = "multiplex",
            MessageCount = 0,
            ContentLoaded = true,
        };
        s.Tags.Add("mux-tab");
        Store.Sessions[id] = s;
        return s;
    }

    // ---- Decks (top-level groupings of collections) --------------------------------------------
    public const string MainDeckId = "main";

    public void EnsureDecks()
    {
        if (!Store.Decks.Any(d => string.Equals(d.Id, MainDeckId, StringComparison.OrdinalIgnoreCase)))
            Store.Decks.Insert(0, new Deck { Id = MainDeckId, Name = "Main" });
        if (string.IsNullOrWhiteSpace(Store.Settings.ActiveDeckId)
            || !Store.Decks.Any(d => string.Equals(d.Id, Store.Settings.ActiveDeckId, StringComparison.OrdinalIgnoreCase)))
            Store.Settings.ActiveDeckId = MainDeckId;
    }

    public IReadOnlyList<Deck> Decks => Store.Decks;
    public string ActiveDeckId => string.IsNullOrWhiteSpace(Store.Settings.ActiveDeckId) ? MainDeckId : Store.Settings.ActiveDeckId;
    public static string CollectionDeck(ArchiveCollection c) => string.IsNullOrWhiteSpace(c.DeckId) ? MainDeckId : c.DeckId;

    public IReadOnlyList<ArchiveCollection> CollectionsInDeck(string deckId) =>
        Store.Collections.Values.Where(c => string.Equals(CollectionDeck(c), deckId, StringComparison.OrdinalIgnoreCase)).ToList();

    public int CollectionCountInDeck(string deckId) =>
        Store.Collections.Values.Count(c => string.Equals(CollectionDeck(c), deckId, StringComparison.OrdinalIgnoreCase));

    // Resolve a deck reference (id OR name, case-insensitive) to a deck id; null/unknown -> main.
    public string ResolveDeckId(string? deckRef)
    {
        if (string.IsNullOrWhiteSpace(deckRef)) return MainDeckId;
        var d = Store.Decks.FirstOrDefault(x =>
            string.Equals(x.Id, deckRef, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(x.Name, deckRef, StringComparison.OrdinalIgnoreCase));
        return d?.Id ?? MainDeckId;
    }

    private string DeckCollectionId(string name, string deckId) =>
        string.Equals(deckId, MainDeckId, StringComparison.OrdinalIgnoreCase) ? Slug(name) : $"{Slug(deckId)}--{Slug(name)}";

    public async Task<Deck> CreateDeckAsync(string name)
    {
        var id = UniqueDeckId(name);
        var deck = new Deck { Id = id, Name = name.Trim(), CreatedAt = DateTime.UtcNow.ToString("O") };
        Store.Decks.Add(deck);
        await SaveAsync();
        return deck;
    }

    private string UniqueDeckId(string name)
    {
        var baseId = Slug(name);
        if (string.Equals(baseId, MainDeckId, StringComparison.OrdinalIgnoreCase)) baseId = "deck-" + baseId;
        var id = baseId;
        var n = 2;
        while (Store.Decks.Any(d => string.Equals(d.Id, id, StringComparison.OrdinalIgnoreCase))) id = $"{baseId}-{n++}";
        return id;
    }

    public async Task RenameDeckAsync(string deckId, string name)
    {
        var d = Store.Decks.FirstOrDefault(x => string.Equals(x.Id, deckId, StringComparison.OrdinalIgnoreCase));
        if (d is null || string.IsNullOrWhiteSpace(name)) return;
        d.Name = name.Trim();
        await SaveAsync();
    }

    // Delete a deck (never Main) - its collections move to Main so nothing is orphaned.
    public async Task DeleteDeckAsync(string deckId)
    {
        if (string.Equals(deckId, MainDeckId, StringComparison.OrdinalIgnoreCase)) return;
        foreach (var c in Store.Collections.Values.Where(c => string.Equals(CollectionDeck(c), deckId, StringComparison.OrdinalIgnoreCase)))
            c.DeckId = MainDeckId;
        Store.Decks.RemoveAll(d => string.Equals(d.Id, deckId, StringComparison.OrdinalIgnoreCase));
        if (string.Equals(Store.Settings.ActiveDeckId, deckId, StringComparison.OrdinalIgnoreCase))
            Store.Settings.ActiveDeckId = MainDeckId;
        await SaveAsync();
    }

    public async Task SetActiveDeckAsync(string deckId)
    {
        if (!Store.Decks.Any(d => string.Equals(d.Id, deckId, StringComparison.OrdinalIgnoreCase))) return;
        Store.Settings.ActiveDeckId = deckId;
        await SaveAsync();
    }

    public async Task MoveCollectionToDeckAsync(string collectionId, string deckId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var c)) return;
        if (!Store.Decks.Any(d => string.Equals(d.Id, deckId, StringComparison.OrdinalIgnoreCase))) return;
        c.DeckId = ResolveDeckId(deckId);
        await SaveAsync();
    }

    private const int MaxDeletedCollections = 100;

    // Delete a project/collection — only the grouping; the chats themselves stay in the archive.
    // Soft delete: the grouping moves to Recently Deleted (and an app backup is written first), so an
    // accidental delete is fully recoverable.
    public async Task RemoveCollectionAsync(string collectionId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var col)) return;
        WriteAutoBackup();                       // capture a restore point that still includes this collection
        Store.Collections.Remove(collectionId);
        Store.DeletedCollections.Insert(0, new DeletedCollection { Collection = col, DeletedAt = DateTime.UtcNow.ToString("O") });
        while (Store.DeletedCollections.Count > MaxDeletedCollections)
            Store.DeletedCollections.RemoveAt(Store.DeletedCollections.Count - 1);
        await SaveAsync();
    }

    // Bring a soft-deleted collection back. If a collection with the same id now exists, its chats are
    // merged in rather than overwritten.
    public async Task RestoreDeletedCollectionAsync(string collectionId)
    {
        var idx = Store.DeletedCollections.FindIndex(d => d.Collection.Id == collectionId);
        if (idx < 0) return;
        var col = Store.DeletedCollections[idx].Collection;
        Store.DeletedCollections.RemoveAt(idx);
        if (Store.Collections.TryGetValue(col.Id, out var existing))
        {
            foreach (var sid in col.SessionIds)
                if (!existing.SessionIds.Contains(sid)) existing.SessionIds.Add(sid);
        }
        else
        {
            Store.Collections[col.Id] = col;
        }
        await SaveAsync();
    }

    // Permanently drop a collection from Recently Deleted (app backups may still hold it).
    public async Task PurgeDeletedCollectionAsync(string collectionId)
    {
        var idx = Store.DeletedCollections.FindIndex(d => d.Collection.Id == collectionId);
        if (idx >= 0) { Store.DeletedCollections.RemoveAt(idx); await SaveAsync(); }
    }

    public async Task EmptyRecentlyDeletedAsync()
    {
        if (Store.DeletedCollections.Count == 0) return;
        Store.DeletedCollections.Clear();
        await SaveAsync();
    }

    // ---- Backup / export / import (lightweight metadata only) -------------------------------------

    private const int MaxAutoBackups = 30;

    // Store-snapshot retention. Every accepted save leaves ONE whole-store snapshot - the previous
    // generation, renamed into place by the atomic swap - so a count cap is really a disk cap: keeping 30
    // of them for one 57 MB store is 1.7 GB of snapshots sitting beside a 57 MB store. Bound the count AND
    // the bytes. Recovery ranks the newest generations first, so older ones are worth their disk only as
    // far as the floor; nothing beyond that is worth a gigabyte.
    private const int MaxStoreBackups = 8;
    private const int MinStoreBackups = 3;
    private const long MaxStoreBackupBytes = 512L * 1024 * 1024;

    // Superseded snapshots hold the bytes of a primary that was corrupt enough to be replaced. That is
    // corruption evidence, not a recovery candidate - nothing enumerates them - so they get a small
    // budget of their own rather than competing with the genuine generations for the store budget.
    private const int MaxSupersededBackups = 2;

    // A commit's temp file only exists between its creation and its rename, so anything this old is
    // memory of a process that died mid-write rather than a write in progress.
    private static readonly TimeSpan AbandonedTempAge = TimeSpan.FromHours(1);
    public string StoreBackupsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "store-backups");
    public string CollectionBackupsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "collection-backups");

    // Restorable copies of any transcript the app modifies (entrypoint recovery). A transcript is a
    // LIVE, append-only file owned by a running claude/codex process — so before we ever rewrite one we
    // (1) refuse if its agent is live, (2) keep a timestamped backup here so any rewrite is reversible.
    public string TranscriptBackupsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "transcript-backups");

    // True if a live claude/codex agent process is currently resuming this session (matched by the
    // resumed session id on its command line). If so, its transcript file MUST NOT be written by us —
    // deleting/replacing/appending underneath a live agent is what silently destroyed conversations.
    public static bool IsSessionProcessLive(ArchiveSession? session)
    {
        try
        {
            if (session is null) return false;
            var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(session.Id)) ids.Add(session.Id);
            foreach (var a in session.Aliases) if (!string.IsNullOrEmpty(a)) ids.Add(a);
            if (ids.Count == 0) return false;
            return CodexLocalRetrieval.Core.Remote.RunningSessions.Scan()
                .Any(r => !string.IsNullOrEmpty(r.SessionId) && ids.Contains(r.SessionId));
        }
        catch { return false; }   // if we can't tell, the unchanged-file guard in the rewriter is the backstop
    }

    private static void TryDeleteFile(string p) { try { if (File.Exists(p)) File.Delete(p); } catch { } }

    // Per-collection Memory Bank / Project Brain vaults live here, a sibling of the backups dir.
    public string BrainsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "brains");

    // Serialize the current collections to a portable JSON backup (no chat content).
    public string ExportCollectionsJson()
    {
        var backup = new CollectionsBackup
        {
            ExportedAt = DateTime.UtcNow.ToString("O"),
            Collections = Store.Collections.Values.ToList()
        };
        return JsonSerializer.Serialize(backup, _jsonOptions);
    }

    // Merge a backup into the current collections: new ones are added, existing ones gain any missing
    // chats. Never destructive. Returns the number of collections added, or -1 if the file isn't valid.
    public async Task<int> ImportCollectionsJsonAsync(string json)
    {
        CollectionsBackup? backup;
        try { backup = JsonSerializer.Deserialize<CollectionsBackup>(json, _jsonOptions); }
        catch { return -1; }
        if (backup?.Collections is null) return -1;

        var added = 0;
        foreach (var col in backup.Collections)
        {
            if (string.IsNullOrWhiteSpace(col.Id)) col.Id = Slug(col.Name);
            if (string.IsNullOrWhiteSpace(col.Id)) continue;
            if (Store.Collections.TryGetValue(col.Id, out var existing))
            {
                foreach (var sid in col.SessionIds)
                    if (!existing.SessionIds.Contains(sid)) existing.SessionIds.Add(sid);
            }
            else
            {
                Store.Collections[col.Id] = col;
                added++;
            }
        }
        await SaveAsync();
        return added;
    }

    // App-side automatic backup: a timestamped snapshot of collections, keeping the most recent N.
    public void WriteAutoBackup()
    {
        try
        {
            Directory.CreateDirectory(CollectionBackupsDir);
            var name = "collections-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss") + ".json";
            File.WriteAllText(Path.Combine(CollectionBackupsDir, name), ExportCollectionsJson());
            PruneOldFiles(CollectionBackupsDir, "collections-*.json", MaxAutoBackups);
        }
        catch { /* backups are best-effort; never block the app */ }
    }

    private static void PruneOldFiles(string dir, string pattern, int keep)
    {
        try
        {
            foreach (var old in Directory.GetFiles(dir, pattern).OrderByDescending(f => f).Skip(Math.Max(1, keep)))
                TryDeleteFile(old);
        }
        catch { }
    }

    // Bound the store-snapshot directory. Two things this has to get right that the generic prune did not:
    //  - it must also sweep `superseded-app-store-*.json`, the snapshots written before a corrupt primary
    //    is restored over. Nothing enumerates them for recovery, so without an explicit sweep nothing
    //    ever removes them.
    //  - it must keep the NEWEST snapshot of a class unconditionally: that is the generation recovery
    //    ranks first, and it is also the only copy of the pre-save bytes when a commit has just been
    //    refused.
    private void PruneStoreBackups()
    {
        try
        {
            if (!Directory.Exists(StoreBackupsDir)) return;
            PruneSnapshotSet(StoreBackupsDir, StoreBackupPrefix + "*.json", MaxStoreBackups, MinStoreBackups, MaxStoreBackupBytes);
            PruneSnapshotSet(StoreBackupsDir, "superseded-" + StoreBackupPrefix + "*.json", MaxSupersededBackups, 0, 0);
            // A commit's temp file is removed in a `finally`, so one that survives means the process died
            // mid-write. Nothing reads `*.tmp`, and at whole-store sizes they are not small: 162 MB of them
            // were sitting in the live data directory and the snapshot directory. Sweep both, age-gated so
            // a write in flight right now (its temp file is milliseconds old) is never the one removed.
            var abandoned = DateTime.UtcNow - AbandonedTempAge;
            PruneAbandonedTemps(StoreBackupsDir, abandoned);
            PruneAbandonedTemps(Path.GetDirectoryName(_storePath)!, abandoned);
        }
        catch { }
    }

    // Keep the newest `keep` snapshots, never fewer than `floor`, and never let the running total exceed
    // `maxBytes` past that floor. `bytes` accumulates newest-first, so the first file that pushes the set
    // over a bound takes every older one with it - the retained set is always a newest-first prefix.
    private static void PruneSnapshotSet(string dir, string pattern, int keep, int floor, long maxBytes)
    {
        var ranked = Directory.EnumerateFiles(dir, pattern)
            .Select(path => new FileInfo(path))
            .OrderByDescending(file => file.LastWriteTimeUtc)
            .ToList();
        long bytes = 0;
        for (var index = 0; index < ranked.Count; index++)
        {
            bytes += ranked[index].Length;
            if (index == 0) continue;
            if (index < floor) continue;
            if (index < keep && (maxBytes <= 0 || bytes <= maxBytes)) continue;
            TryDeleteFile(ranked[index].FullName);
        }
    }

    private static void PruneAbandonedTemps(string dir, DateTime cutoff)
    {
        try
        {
            foreach (var temp in Directory.EnumerateFiles(dir, "*.tmp"))
                if (File.GetLastWriteTimeUtc(temp) < cutoff) TryDeleteFile(temp);
        }
        catch { }
    }

    // The app's automatic backups, newest first.
    public IReadOnlyList<(string Path, DateTime When, int Count)> ListAppBackups()
    {
        try
        {
            if (!Directory.Exists(CollectionBackupsDir)) return Array.Empty<(string, DateTime, int)>();
            return Directory.GetFiles(CollectionBackupsDir, "collections-*.json")
                .Select(f =>
                {
                    var count = 0;
                    try { count = JsonSerializer.Deserialize<CollectionsBackup>(File.ReadAllText(f), _jsonOptions)?.Collections.Count ?? 0; }
                    catch { }
                    return (f, File.GetLastWriteTime(f), count);
                })
                .OrderByDescending(x => x.Item2)
                .ToList();
        }
        catch { return Array.Empty<(string, DateTime, int)>(); }
    }

    public async Task<int> RestoreAppBackupAsync(string path)
    {
        if (!File.Exists(path)) return -1;
        return await ImportCollectionsJsonAsync(File.ReadAllText(path));
    }

    // Remove a single chat from a project without deleting the project or the chat.
    public async Task RemoveFromCollectionAsync(string collectionId, string sessionId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var collection)) return;
        var snapshot = collection.SessionIds.ToList();
        if (!collection.SessionIds.Remove(sessionId)) return;
        try
        {
            await SaveAsync();
        }
        catch (DurableWriteException error) when (!error.Committed && !error.VerificationUnknown)
        {
            collection.SessionIds = snapshot;
            throw;
        }
        catch (StoreGenerationConflictException)
        {
            collection.SessionIds = snapshot;
            throw;
        }
        catch
        {
            collection.SessionIds = snapshot;
            throw;
        }
    }

    // Collection membership mutations use a projection token derived from the complete authoritative
    // collection row. The token is checked before mutation and again after a generation-conflict reload;
    // membership is desired-state/idempotent and never touches session or source transcript data.
    public string CollectionMembershipRevision(string collectionId)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var collection)) return "";
        var payload = string.Join("\u001f", collection.Id, collection.Name, collection.DeckId,
            string.Join("\u001e", collection.SessionIds));
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload))).ToLowerInvariant();
    }

    public async Task<bool> ExecuteRemoteCollectionMembershipAsync(
        string collectionId,
        string sessionId,
        bool add,
        string expectedRevision)
    {
        if (string.IsNullOrWhiteSpace(collectionId) || string.IsNullOrWhiteSpace(sessionId)
            || string.IsNullOrWhiteSpace(expectedRevision)) return false;
        for (var attempt = 0; attempt < 2; attempt++)
        {
            if (!Store.Collections.TryGetValue(collectionId, out var collection)
                || !Store.Sessions.ContainsKey(sessionId)
                || !string.Equals(expectedRevision, CollectionMembershipRevision(collectionId), StringComparison.Ordinal))
                return false;
            var snapshot = collection.SessionIds.ToList();
            var wasMember = collection.SessionIds.Contains(sessionId);
            if (add)
            {
                if (!wasMember) collection.SessionIds.Add(sessionId);
            }
            else if (wasMember) collection.SessionIds.Remove(sessionId);
            try
            {
                await SaveAsync();
                return true;
            }
            catch (StoreGenerationConflictException) when (attempt == 0)
            {
                await LoadAsync();
            }
            catch (StoreGenerationConflictException)
            {
                collection.SessionIds = snapshot;
                return false;
            }
            catch (DurableWriteException error)
            {
                if (error.Committed || error.VerificationUnknown)
                    await LoadAsync();
                else
                    collection.SessionIds = snapshot;
                return false;
            }
            catch
            {
                collection.SessionIds = snapshot;
                return false;
            }
        }
        return false;
    }

    public IReadOnlyList<string> CollectionIdsForSession(string sessionId) =>
        Store.Collections.Values.Where(c => c.SessionIds.Contains(sessionId)).Select(c => c.Id).OrderBy(id => id, StringComparer.OrdinalIgnoreCase).ToList();

    public IReadOnlyList<(string Id, string Name, string Revision)> CollectionMembershipProjection() =>
        Store.Collections.Values.Select(c => (c.Id, c.Name, CollectionMembershipRevision(c.Id))).ToList();


    // Narrow by-id operations for the co-pilot tools. App metadata only — these never write the
    // canonical agent store and never touch source .jsonl files.
    public ArchiveSession? GetSession(string sessionId) =>
        Store.Sessions.TryGetValue(sessionId, out var session)
            ? session
            : _transcriptSearchIndex?.TryGetSession(sessionId);

    // Stable optimistic-concurrency token for the authoritative chat row. It covers the metadata
    // controlled by the first remote mutation slice, including the desired favorite bit.
    public string RemoteManagementRevision(ArchiveSession session)
    {
        var payload = string.Join("\u001f", session.Id, session.Tool, session.Title, session.CustomTitle,
            session.Pinned ? "1" : "0", session.Archived ? "1" : "0",
            string.Join("\u001e", session.Tags), string.Join("\u001e", session.SpecialPhrases));
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(payload))).ToLowerInvariant();
    }

    public async Task<bool> SetFavoriteAsync(string sessionId, bool favorite)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            if (!Store.Sessions.TryGetValue(sessionId, out var session)) return false;
            session.Pinned = favorite;
            try
            {
                await SaveAsync();
                ReapplyList();
                return true;
            }
            catch (StoreGenerationConflictException) when (attempt == 0)
            {
                await LoadAsync();
            }
        }
        return false;
    }

    // Executes one authoritative app-metadata mutation. The delegate only changes the supplied
    // in-memory row; this method owns the revision gate, single SaveAsync, conflict reload/recheck,
    // and rollback of every metadata field touched by the remote slice.
    public async Task<bool> ExecuteRemoteMetadataMutationAsync(
        string sessionId,
        string? tool,
        string expectedRevision,
        Func<ArchiveSession, bool> mutation)
    {
        if (mutation is null || expectedRevision.Length == 0) return false;
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var session = ResolveSessionByIdOrAlias(sessionId, tool);
            if (session is null || !string.Equals(expectedRevision, RemoteManagementRevision(session), StringComparison.Ordinal))
                return false;
            var snapshot = new MetadataSnapshot(session);
            try
            {
                if (!mutation(session)) return false;
                await SaveAsync();
                ReapplyList();
                return true;
            }
            catch (StoreGenerationConflictException) when (attempt == 0)
            {
                await LoadAsync();
            }
            catch (DurableWriteException error)
            {
                if (error.Committed || error.VerificationUnknown) await LoadAsync();
                else snapshot.Restore(session);
                return false;
            }
            catch
            {
                snapshot.Restore(session);
                return false;
            }
        }
        return false;
    }

    private sealed class MetadataSnapshot
    {
        private readonly string _title;
        private readonly bool _pinned, _archived;
        private readonly List<string> _tags, _phrases;
        public MetadataSnapshot(ArchiveSession s)
        {
            _title = s.CustomTitle; _pinned = s.Pinned; _archived = s.Archived;
            _tags = s.Tags.ToList(); _phrases = s.SpecialPhrases.ToList();
        }
        public void Restore(ArchiveSession s)
        {
            s.CustomTitle = _title; s.Pinned = _pinned; s.Archived = _archived;
            s.Tags.Clear(); foreach (var x in _tags) s.Tags.Add(x);
            s.SpecialPhrases.Clear(); foreach (var x in _phrases) s.SpecialPhrases.Add(x);
        }
    }

    // Remote favorite mutation retains its special no-revision same-state replay contract.
    public async Task<bool> SetFavoriteRemoteAsync(string sessionId, bool favorite, string expectedRevision)
    {
        var session = ResolveSessionByIdOrAlias(sessionId);
        if (session is null) return false;
        if (expectedRevision.Length == 0)
        {
            if (session.Pinned != favorite) return false;
            return await SaveRemoteFavoriteNoRevisionAsync(sessionId, favorite);
        }
        return await ExecuteRemoteMetadataMutationAsync(sessionId, null, expectedRevision, s => { s.Pinned = favorite; return true; });
    }

    private async Task<bool> SaveRemoteFavoriteNoRevisionAsync(string sessionId, bool favorite)
    {
        var session = ResolveSessionByIdOrAlias(sessionId);
        if (session is null || session.Pinned != favorite) return false;
        var snapshot = new MetadataSnapshot(session);
        try { await SaveAsync(); ReapplyList(); return true; }
        catch (DurableWriteException error) { if (error.Committed || error.VerificationUnknown) await LoadAsync(); else snapshot.Restore(session); return false; }
        catch { snapshot.Restore(session); return false; }
    }

    public static string NormalizeRemoteTitle(string? title) => CleanTitle(title ?? "");

    public async Task<bool> SetArchivedRemoteAsync(string sessionId, string? tool, bool archived, string expectedRevision) =>
        await ExecuteRemoteMetadataMutationAsync(sessionId, tool, expectedRevision, s => { s.Archived = archived; return true; });

    public async Task<bool> SetAppTitleRemoteAsync(string sessionId, string? tool, string title, string expectedRevision) =>
        await ExecuteRemoteMetadataMutationAsync(sessionId, tool, expectedRevision, s => { s.CustomTitle = NormalizeRemoteTitle(title); return true; });

    public async Task<bool> SetPhrasesRemoteAsync(string sessionId, string? tool, IEnumerable<string> phrases, string expectedRevision) =>
        await ExecuteRemoteMetadataMutationAsync(sessionId, tool, expectedRevision, s => { s.SpecialPhrases.Clear(); foreach (var p in CleanSpecialPhrases(phrases)) s.SpecialPhrases.Add(p); return true; });

    public async Task<bool> SetTagRemoteAsync(string sessionId, string? tool, string tag, bool enabled, string expectedRevision) =>
        await ExecuteRemoteMetadataMutationAsync(sessionId, tool, expectedRevision, s =>
        {
            var normalized = NormalizeTag(tag);
            if (enabled) { if (!s.Tags.Any(x => string.Equals(x, normalized, StringComparison.OrdinalIgnoreCase))) s.Tags.Add(normalized); }
            else
            {
                for (var i = s.Tags.Count - 1; i >= 0; i--)
                    if (string.Equals(s.Tags[i], normalized, StringComparison.OrdinalIgnoreCase)) s.Tags.RemoveAt(i);
            }
            return true;
        });


    public async Task<bool> RenameLocalAsync(string sessionId, string title)
    {
        if (!Store.Sessions.TryGetValue(sessionId, out var session)) return false;
        await RenameSessionAsync(session, title); // CustomTitle only; no canonical write-back
        return true;
    }

    public async Task<bool> AddToProjectByIdAsync(string sessionId, string project)
    {
        if (!Store.Sessions.TryGetValue(sessionId, out var session)) return false;
        await AddToCollectionAsync(session, project);
        return true;
    }

    // Apply one command from an outside agent (see AGENTS.md). Lets a user point any Claude/Codex
    // chat at the app and say "set yourself up / favorite yourself / file yourself into project X".
    public async Task<AgentCommandResult> ApplyAgentCommandAsync(AgentCommand cmd)
    {
        var op = NormalizeAgentOp(cmd.op);
        if ((cmd.template == true || (op == "template" && cmd.template != false))
            && string.IsNullOrWhiteSpace(cmd.requestId))
            cmd.requestId = Guid.NewGuid().ToString("N");
        var retryOnConflict = op is "init" or "addsource" or "favorite" or "pin"
            or "addselftoproject" or "rename" or "tag" or "untag" or "stash" or "template";
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                return await ApplyAgentCommandOnceAsync(cmd);
            }
            catch (StoreGenerationConflictException) when (retryOnConflict && attempt == 0)
            {
                // Another app process committed first. Reload the authoritative generation and replay
                // this idempotent metadata command so a transient desktop/server race cannot drop it or
                // leave the durable inbox cursor permanently stuck on the same stale in-memory store.
                await LoadAsync();
            }
        }
    }

    private async Task<AgentCommandResult> ApplyAgentCommandOnceAsync(AgentCommand cmd)
    {
        var op = NormalizeAgentOp(cmd.op);
        switch (op)
        {
            case "init":
                EnsureDefaultSources();
                await SaveAsync();
                return new AgentCommandResult(true, "Initialized default sources (Codex + Claude).");

            case "addsource":
                if (string.IsNullOrWhiteSpace(cmd.root) || string.IsNullOrWhiteSpace(cmd.tool))
                    return new AgentCommandResult(false, "addSource needs both 'tool' and 'root'.");
                EnsureDefaultSources();
                if (!Store.Settings.Sources.Any(s => string.Equals(s.Root, cmd.root, StringComparison.OrdinalIgnoreCase)
                                                     && string.Equals(s.Tool, cmd.tool, StringComparison.OrdinalIgnoreCase)))
                    Store.Settings.Sources.Add(new SessionSource { Tool = cmd.tool!.ToLowerInvariant(), Root = cmd.root! });
                await SaveAsync();
                return new AgentCommandResult(true, $"Added {cmd.tool} source: {cmd.root}");

            case "favorite":
            case "pin":
            {
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("favorite"), inputId);
                s.Pinned = true;
                await SaveAsync();
                ReapplyList();
                return new AgentCommandResult(true, $"Favorited \"{s.DisplayTitle}\".", inputId, s.Id, Persisted: true);
            }

            case "addselftoproject":
            {
                if (string.IsNullOrWhiteSpace(cmd.project)) return new AgentCommandResult(false, "addToProject needs 'project'.");
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("addToCollection"), inputId, Project: cmd.project);
                var deck = ResolveDeckId(cmd.deck);
                await AddToCollectionAsync(s, cmd.project!, deck);
                var named = ApplyOptionalName(s, cmd);  // optional app-local name in the same call
                if (named) await SaveAsync();
                ReapplyList();
                var colId = DeckCollectionId(cmd.project!, deck);
                var persisted = Store.Collections.TryGetValue(colId, out var collection)
                                && collection.SessionIds.Contains(s.Id);
                var deckName = Store.Decks.FirstOrDefault(d => string.Equals(d.Id, deck, StringComparison.OrdinalIgnoreCase))?.Name ?? "Main";
                return new AgentCommandResult(
                    true,
                    $"Added \"{s.DisplayTitle}\" to project \"{cmd.project}\" on deck \"{deckName}\".{(named ? " Named it in the app." : "")}",
                    inputId,
                    s.Id,
                    cmd.project,
                    persisted);
            }

            case "rename":
            {
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("rename"), inputId);
                if (!ApplyOptionalName(s, cmd) && string.IsNullOrWhiteSpace(cmd.canonicalName))
                    return new AgentCommandResult(false, "rename/setName needs a 'name' (app-only) and/or 'canonicalName'.", inputId, s.Id);
                var canonical = await TryWriteCanonicalNameAsync(s, cmd.canonicalName);
                await SaveAsync();
                ReapplyList();
                return new AgentCommandResult(true, $"Renamed to \"{s.DisplayTitle}\".{(canonical is null ? "" : " " + canonical)}", inputId, s.Id, Persisted: true);
            }

            case "bump":
            {
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("bump"), inputId);
                var (native, recovered) = await BumpSessionAsync(s);
                var picker = string.Equals(s.Tool, "codex", StringComparison.OrdinalIgnoreCase) ? "codex resume" : "claude --resume";
                var fileWord = string.Equals(s.Tool, "codex", StringComparison.OrdinalIgnoreCase) ? "rollout file" : "transcript";
                var msg = !native
                    ? $"Bumped \"{s.DisplayTitle}\" in the app, but its {fileWord} wasn't found, so {picker} is unchanged."
                    : recovered
                        ? $"Recovered \"{s.DisplayTitle}\" (it was hidden as an SDK session) and bumped it to the top of {picker}."
                        : $"Bumped \"{s.DisplayTitle}\" to the top of {picker}.";
                return new AgentCommandResult(true, msg, inputId, s.Id, Persisted: native);
            }

            case "tag":
            case "untag":
            {
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp(op), inputId);
                var tags = (cmd.tags ?? new List<string>()).ToList();
                if (!string.IsNullOrWhiteSpace(cmd.name)) tags.Add(cmd.name!);
                tags = tags.Where(t => !string.IsNullOrWhiteSpace(t)).ToList();
                if (tags.Count == 0) return new AgentCommandResult(false, $"{op} needs 'tags' (array) or 'name'.", inputId, s.Id);
                var changed = 0;
                foreach (var t in tags)
                    changed += (op == "tag" ? AddTagTo(s.Tags, t, reserved: true) : RemoveTagFrom(s.Tags, t)) ? 1 : 0;
                if (changed > 0) { await SaveAsync(); ReapplyList(); }
                var verb = op == "tag" ? "Tagged" : "Untagged";
                return new AgentCommandResult(true, $"{verb} \"{s.DisplayTitle}\" ({changed} change{(changed == 1 ? "" : "s")}).", inputId, s.Id, Persisted: changed > 0);
            }

            case "handoff":
            {
                // Return the collection's brain as a compact, sparse handoff bundle (current state +
                // canonical truths + open loops + working notes, each with a source link). No LLM, no
                // key — reads the canonical vault. Optional cmd.name carries the task to orient on.
                if (string.IsNullOrWhiteSpace(cmd.project))
                    return new AgentCommandResult(false, "handoff needs 'project' (the collection name).");
                var colId = ResolveCollectionIdByName(cmd.project!, cmd.deck);
                if (colId is null) return new AgentCommandResult(false, $"No collection named \"{cmd.project}\".", Project: cmd.project);
                var brain = new BrainService(this);
                if (!brain.PathsForBuilt(colId))
                    return new AgentCommandResult(false, $"No brain built yet for \"{cmd.project}\" — build it in the app first.", Project: cmd.project);
                var bundle = brain.GetAgentContext(colId, cmd.name ?? "");
                return new AgentCommandResult(true, bundle, Project: cmd.project, Persisted: true);
            }

            case "stash":
            {
                // /stashme: one call that (optionally) names the chat, files it into a collection/deck,
                // AND tags it with a searchable codename ("special phrase"). Any subset is allowed — a bare
                // phrase groups chats under a codename with no collection. App-only; never touches the transcript.
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("stash"), inputId);

                var did = new List<string>();
                if (ApplyOptionalName(s, cmd)) did.Add($"named \"{s.DisplayTitle}\"");

                var phrase = (cmd.phrase ?? "").Trim();
                if (phrase.Length > 0 && AddSpecialPhrase(s, phrase)) did.Add($"codename \"{phrase}\"");

                var checkpointChanged = false;
                if (cmd.template == true)
                {
                    var checkpoint = await CreateTemplateSnapshotAsync(
                        s,
                        name: string.IsNullOrWhiteSpace(cmd.templateName) ? null : cmd.templateName.Trim(),
                        idempotencyKey: "agent:" + cmd.requestId);
                    if (!checkpoint.Ok)
                        return new AgentCommandResult(false, checkpoint.Message, inputId, s.Id);
                    did.Add($"created checkpoint \"{checkpoint.Snapshot!.DisplayName}\"");
                    checkpointChanged = true;
                }
                else if (cmd.template == false)
                {
                    var removed = await RemoveTemplateSnapshotsForSourceAsync(s.Id);
                    cmd.TemplateRemovalCount += removed;
                    var reported = cmd.TemplateRemovalCount;
                    did.Add($"removed {reported} checkpoint{(reported == 1 ? "" : "s")}");
                    checkpointChanged = removed > 0;
                }

                // Deck: resolve, or CREATE it if a brand-new name was given (ResolveDeckId alone silently
                // falls back to Main for an unknown name — /stashme should make the deck the user asked for).
                string? deckId = null, deckDisplay = null;
                if (!string.IsNullOrWhiteSpace(cmd.deck))
                {
                    var d = Store.Decks.FirstOrDefault(x =>
                                string.Equals(x.Id, cmd.deck, StringComparison.OrdinalIgnoreCase) ||
                                string.Equals(x.Name, cmd.deck, StringComparison.OrdinalIgnoreCase))
                            ?? await CreateDeckAsync(cmd.deck!);
                    deckId = d.Id; deckDisplay = d.Name;
                }

                // Collection: explicit, else DEFAULT to the deck's name when only a deck was given
                // (a deck-only stash lands in a same-named collection on that deck). Both blank => no filing.
                var project = !string.IsNullOrWhiteSpace(cmd.project) ? cmd.project : cmd.collection;
                if (string.IsNullOrWhiteSpace(project) && deckDisplay != null) project = deckDisplay;

                string? proj = null; var persisted = false;
                if (!string.IsNullOrWhiteSpace(project))
                {
                    var deck = deckId ?? MainDeckId;
                    await AddToCollectionAsync(s, project!, deck);
                    proj = project;
                    var colId = DeckCollectionId(project!, deck);
                    persisted = Store.Collections.TryGetValue(colId, out var col) && col.SessionIds.Contains(s.Id);
                    var deckName = Store.Decks.FirstOrDefault(d => string.Equals(d.Id, deck, StringComparison.OrdinalIgnoreCase))?.Name ?? "Main";
                    did.Add($"filed into \"{project}\" on deck \"{deckName}\"");
                }

                if (did.Count == 0)
                    return new AgentCommandResult(false, "stash needs at least one of: name, collection, or phrase.", inputId, s.Id);
                await SaveAsync();
                ReapplyList();
                return new AgentCommandResult(
                    true,
                    $"Stashed \"{s.DisplayTitle}\": {string.Join("; ", did)}.",
                    inputId,
                    s.Id,
                    proj,
                    persisted || checkpointChanged);
            }

            case "info":
            {
                // Read back everything the app knows about THIS chat (name, native title, collections,
                // phrases, checkpoint count, and branch status) so a chat can check how it's filed.
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("info"), inputId);
                return new AgentCommandResult(true, DescribeSession(s), inputId, s.Id);
            }

            case "template":
            {
                var s = await ResolveOrIndexTargetAsync(cmd);
                var inputId = ExplicitId(cmd);
                if (s is null) return new AgentCommandResult(false, ResolveFailureHelp("template"), inputId);
                var want = cmd.template ?? true;
                if (want)
                {
                    var checkpoint = await CreateTemplateSnapshotAsync(
                        s,
                        name: string.IsNullOrWhiteSpace(cmd.templateName) ? null : cmd.templateName.Trim(),
                        idempotencyKey: "agent:" + cmd.requestId);
                    return new AgentCommandResult(
                        checkpoint.Ok,
                        checkpoint.Message,
                        inputId,
                        s.Id,
                        Persisted: checkpoint.Ok);
                }
                var removed = await RemoveTemplateSnapshotsForSourceAsync(s.Id);
                cmd.TemplateRemovalCount += removed;
                var reported = cmd.TemplateRemovalCount;
                return new AgentCommandResult(
                    true,
                    $"Removed {reported} checkpoint{(reported == 1 ? "" : "s")} from \"{s.DisplayTitle}\".",
                    inputId,
                    s.Id,
                    Persisted: reported > 0);
            }

            default:
                return new AgentCommandResult(false, $"Unknown op: '{cmd.op}'.");
        }
    }

    // Add a searchable codename ("special phrase") to a chat (case-insensitive dedup). Returns true if new.
    private static bool AddSpecialPhrase(ArchiveSession s, string phrase)
    {
        phrase = (phrase ?? "").Trim();
        if (phrase.Length == 0) return false;
        if (s.SpecialPhrases.Any(p => string.Equals(p, phrase, StringComparison.OrdinalIgnoreCase))) return false;
        s.SpecialPhrases.Add(phrase);
        return true;
    }

    // Clean a raw phrase list into the canonical set the store holds: trim each, drop blanks, and
    // case-insensitively dedup while keeping the first spelling. Pure (no side effects) so the edit
    // dialog and tests can share it.
    public static List<string> CleanSpecialPhrases(IEnumerable<string>? phrases)
    {
        var cleaned = new List<string>();
        foreach (var raw in phrases ?? Enumerable.Empty<string>())
        {
            var p = (raw ?? "").Trim();
            if (p.Length == 0) continue;
            if (cleaned.Any(x => string.Equals(x, p, StringComparison.OrdinalIgnoreCase))) continue;
            cleaned.Add(p);
        }
        return cleaned;
    }

    // Replace a chat's special phrases with an explicit, cleaned list (the edit dialog's save path).
    // Persists + refreshes the list. Returns true if the set actually changed (order or membership).
    public async Task<bool> SetSpecialPhrasesAsync(ArchiveSession session, IEnumerable<string> phrases)
    {
        if (session is null) return false;
        var cleaned = CleanSpecialPhrases(phrases);
        var current = session.SpecialPhrases.ToList();
        var unchanged = current.Count == cleaned.Count
            && current.Zip(cleaned, (a, b) => string.Equals(a, b, StringComparison.Ordinal)).All(x => x);
        if (unchanged) return false;
        ReplacePhrases(session, cleaned);
        await SaveAsync();
        ReapplyList();
        return true;
    }

    // In memory only, so a caller that changes several things can save them together.
    private static void ReplacePhrases(ArchiveSession session, IEnumerable<string> phrases)
    {
        var cleaned = CleanSpecialPhrases(phrases);
        session.SpecialPhrases.Clear();
        foreach (var p in cleaned) session.SpecialPhrases.Add(p);
    }

    // Retire the OLD phrase scheme: every phrase a chat carries is parked in the legacy list along with
    // the chats that carried it, and the chats come out clean so the tier system starts from a blank
    // slate. Phrases the new generator could have produced are left alone, so running this after vetting
    // has begun never sweeps a fresh phrase. A timestamped copy of the store is taken first, because this
    // rewrites metadata for every chat at once. Returns (distinct phrases moved, chats cleared, backup
    // path or ""); groups a previous run already parked are merged into, so a second run never duplicates.
    public async Task<(int Phrases, int Chats, string Backup)> DetachLegacyPhrasesAsync()
    {
        // A bulk rewrite of every chat's phrase metadata, so it takes the store-swap gate and retries on a
        // generation conflict for the same reason a single-session change does: a sync that loads while this
        // runs replaces the store, and the save would then commit the replacement - reporting success for a
        // retirement that was thrown away. The rewrite itself is re-applied to the fresh store on the retry.
        var backup = "";
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                await _storeSwapGate.WaitAsync();
                try
                {
                    var byPhrase = CollectLegacyPhrases();
                    if (byPhrase.Count == 0) return (0, 0, backup);
                    if (attempt == 0) backup = BackupStoreBeforeLegacyDetach();
                    var chats = ClearAndParkLegacyPhrases(byPhrase);
                    await SaveAsync();
                    ReapplyList();
                    return (byPhrase.Count, chats, backup);
                }
                finally { _storeSwapGate.Release(); }
            }
            catch (StoreGenerationConflictException) when (attempt == 0)
            {
                await LoadAsync();
            }
        }
    }

    // The two halves of the rewrite, each over whatever Store currently holds, so the conflict retry above
    // re-applies them to the instance that won. Caller holds the swap gate.
    private Dictionary<string, LegacyPhraseGroup> CollectLegacyPhrases()
    {
        var byPhrase = new Dictionary<string, LegacyPhraseGroup>(StringComparer.OrdinalIgnoreCase);
        foreach (var session in Store.Sessions.Values)
        {
            foreach (var phrase in session.SpecialPhrases.Where(p => !string.IsNullOrWhiteSpace(p) && !PhraseGenerator.IsGenerated(p)))
            {
                if (!byPhrase.TryGetValue(phrase.Trim(), out var group))
                    byPhrase[phrase.Trim()] = group = new LegacyPhraseGroup { Phrase = phrase.Trim() };
                if (!group.SessionIds.Contains(session.Id, StringComparer.OrdinalIgnoreCase))
                    group.SessionIds.Add(session.Id);
            }
        }
        return byPhrase;
    }

    private int ClearAndParkLegacyPhrases(Dictionary<string, LegacyPhraseGroup> byPhrase)
    {
        var cleared = 0;
        var now = DateTime.UtcNow.ToString("O");
        foreach (var session in Store.Sessions.Values.Where(s => s.SpecialPhrases.Any(p => !PhraseGenerator.IsGenerated(p))))
        {
            foreach (var old in session.SpecialPhrases.Where(p => !PhraseGenerator.IsGenerated(p)).ToList())
                session.SpecialPhrases.Remove(old);
            cleared++;
        }
        foreach (var group in byPhrase.Values)
        {
            var existing = Store.LegacyPhrases.FirstOrDefault(g =>
                string.Equals(g.Phrase, group.Phrase, StringComparison.OrdinalIgnoreCase));
            if (existing is null)
            {
                group.DetachedAt = now;
                Store.LegacyPhrases.Add(group);
            }
            else
            {
                foreach (var id in group.SessionIds)
                    if (!existing.SessionIds.Contains(id, StringComparer.OrdinalIgnoreCase))
                        existing.SessionIds.Add(id);
            }
        }
        return cleared;
    }

    // Copy the store file before a bulk rewrite. Never throws and returns "" when no copy could be taken,
    // so the caller can say so plainly rather than detaching quietly without one.
    private string BackupStoreBeforeLegacyDetach()
    {
        try
        {
            if (string.IsNullOrEmpty(_storePath) || !File.Exists(_storePath)) return "";
            var directory = Path.GetDirectoryName(_storePath) ?? "";
            var target = Path.Combine(directory,
                $"{Path.GetFileNameWithoutExtension(_storePath)}.pre-legacy-phrases-{DateTime.Now:yyyyMMdd-HHmmss}.json");
            File.Copy(_storePath, target, overwrite: false);
            return target;
        }
        catch
        {
            return "";
        }
    }

    // Resolve a collection by the agent-supplied project name: first the deck-scoped id, then a
    // case-insensitive name match across decks. Null if no such collection exists.
    private string? ResolveCollectionIdByName(string name, string? deckRef)
    {
        var deck = ResolveDeckId(deckRef);
        var colId = DeckCollectionId(name, deck);
        if (Store.Collections.ContainsKey(colId)) return colId;
        var match = Store.Collections.Values.FirstOrDefault(c => string.Equals(c.Name, name, StringComparison.OrdinalIgnoreCase));
        return match?.Id;
    }

    public static string NormalizeAgentOp(string? op)
    {
        var value = (op ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "addtoproject" or "addtocollection" or "addselftoproject" or "addselftocollection" => "addselftoproject",
            "stash" or "stashme" or "stashself" => "stash",
            "info" or "get" or "status" or "whoami" or "check" or "whereami" => "info",
            "template" or "totemplate" or "totemplates" or "addtemplate" or "maketemplate" => "template",
            "setname" or "name" or "label" or "setlabel" => "rename",
            "handoff" or "agentcontext" or "brainhandoff" or "context" => "handoff",
            "tomux" or "tomultiplex" or "to-mux" or "to_mux" or "muxhandoff" or "movetomux" => "tomux",
            "pin" => "pin",
            _ => value
        };
    }

    // Optional app-LOCAL chat name (cmd.name, falling back to cmd.localName). Never touches the
    // agent's own global title - that's canonicalName's job. Returns true if a name was applied.
    private bool ApplyOptionalName(ArchiveSession session, AgentCommand cmd)
    {
        var name = !string.IsNullOrWhiteSpace(cmd.name) ? cmd.name : cmd.localName;
        if (string.IsNullOrWhiteSpace(name)) return false;
        session.CustomTitle = CleanTitle(name!);
        return true;
    }

    private void EnsureDefaultSources()
    {
        if (Store.Settings.Sources.Count == 0) Store.Settings.Sources.AddRange(DefaultSources());
    }

    // The id an agent supplied for a per-chat op, if any (cmd.id, or cmd.target when it is a concrete id).
    private static string? ExplicitId(AgentCommand cmd)
    {
        if (!string.IsNullOrWhiteSpace(cmd.id)) return cmd.id.Trim();
        if (!string.IsNullOrWhiteSpace(cmd.target) && !IsSelfTarget(cmd.target)) return cmd.target.Trim();
        return null;
    }

    private static bool IsSelfTarget(string? target) =>
        string.Equals(target, "self", StringComparison.OrdinalIgnoreCase)
        || string.Equals(target, "latest", StringComparison.OrdinalIgnoreCase);

    private static bool IsSelfOp(AgentCommand cmd) =>
        NormalizeAgentOp(cmd.op) is "addselftoproject" or "addselftocollection";

    // Resolve the target session, and if an exact id was given but isn't in the store yet, index just
    // that one file from disk (a brand-new session adding itself before a full sync has seen it).
    public async Task<ArchiveSession?> ResolveOrIndexTargetAsync(AgentCommand cmd)
    {
        var s = ResolveTargetSession(cmd);
        if (s is not null) return await RefreshIndexedSessionAsync(s, ExplicitId(cmd), cmd.tool);
        var id = ExplicitId(cmd);
        return string.IsNullOrWhiteSpace(id) ? null : await EnsureSessionIndexedAsync(id!, cmd.tool);
    }

    // Exact-id/self commands must not act on stale metadata. A long Claude session can keep the same
    // resumable id while new turns are appended far past the original indexed window, so refresh the
    // matched source file before filing/favoriting/naming it.
    private async Task<ArchiveSession?> RefreshIndexedSessionAsync(ArchiveSession existing, string? expectedId, string? tool)
    {
        try
        {
            var path = string.IsNullOrWhiteSpace(existing.SourcePath) ? ""
                : Path.IsPathRooted(existing.SourcePath) ? existing.SourcePath : Path.Combine(_rootPath, existing.SourcePath);
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return existing;

            var parsed = await ParseSessionAsync(path, string.IsNullOrWhiteSpace(tool) ? existing.Tool : tool!);
            if (parsed is null) return existing;

            var targetId = !string.IsNullOrWhiteSpace(expectedId) ? expectedId! : existing.Id;
            if (!SessionHasIdOrAlias(parsed, targetId) && !string.Equals(parsed.Id, existing.Id, StringComparison.OrdinalIgnoreCase))
                return existing;

            PreserveAppFields(existing, parsed);
            if (!string.Equals(parsed.Id, existing.Id, StringComparison.OrdinalIgnoreCase)) Store.Sessions.Remove(existing.Id);
            Store.Sessions[parsed.Id] = parsed;

            var info = new FileInfo(path);
            Store.FileStamps[path] = info.LastWriteTimeUtc.Ticks + ":" + info.Length;
            return parsed;
        }
        catch
        {
            return existing;
        }
    }

    // Find and index the single transcript whose id matches, across the configured sources, so an
    // exact-id command works for a session the store hasn't scanned yet. Returns null if no such file
    // exists (then the caller fails closed - never a different chat).
    private async Task<ArchiveSession?> EnsureSessionIndexedAsync(string id, string? tool)
    {
        if (ResolveSessionByIdOrAlias(id, tool) is { } existing) return existing;
        var sources = EffectiveSources();
        foreach (var src in sources)
        {
            if (!string.IsNullOrWhiteSpace(tool) && !string.Equals(src.Tool, tool, StringComparison.OrdinalIgnoreCase)) continue;
            if (string.IsNullOrWhiteSpace(src.Root) || !Directory.Exists(src.Root)) continue;
            string? file = null;
            try { file = Directory.EnumerateFiles(src.Root, "*" + id + "*.jsonl", SearchOption.AllDirectories).FirstOrDefault(); }
            catch { }
            if (file is null) continue;
            var parsed = await ParseSessionAsync(file, src.Tool);
            if (parsed is null || !SessionHasIdOrAlias(parsed, id)) continue;
            Store.Sessions[parsed.Id] = parsed;
            await SaveAsync();
            return parsed;
        }
        return null;
    }

    // Shown to an agent when nothing matched - steers it to its env-provided runtime id (fail closed).
    private static string ResolveFailureHelp(string op) =>
        $"Could not identify your chat for '{op}'. Send your runtime session id: Codex uses the CODEX_THREAD_ID " +
        "environment variable, Claude uses CLAUDE_CODE_SESSION_ID. The app resolves that id to its stored chat key. Example: " +
        $"{{\"op\":\"{op}\",\"project\":\"...\",\"id\":\"<that id>\",\"tool\":\"codex\"}}. " +
        "(target:\"self\" only matches an already-indexed chat in the exact same folder + tool, and never guesses another chat.)";

    // FAIL CLOSED. An agent's only strong identity is its runtime session id, which it gets from its
    // environment (Codex: CODEX_THREAD_ID, Claude: CLAUDE_CODE_SESSION_ID). The store may key a
    // resumed/forked chat by another canonical id, so id matching accepts exact aliases from the
    // transcript header/path. So:
    //   1. If an id is supplied, it must match an indexed session id/alias, or we return null. We never
    //      "fall through" to a heuristic - guessing is what filed a random old chat before.
    //   2. "self"/"latest" is a fallback only, and only with BOTH a tool and a cwd; it matches within
    //      that exact workspace+tool. There is NO global "most recent" fallback.
    // Returning null is correct - the caller turns it into an error so the agent re-sends an exact id,
    // rather than the app silently picking the wrong conversation.
    public ArchiveSession? ResolveTargetSession(AgentCommand cmd)
    {
        var explicitId = ExplicitId(cmd);
        if (!string.IsNullOrWhiteSpace(explicitId))
            return ResolveSessionByIdOrAlias(explicitId!, cmd.tool);   // strong id/alias or nothing

        var isSelf = IsSelfTarget(cmd.target) || IsSelfOp(cmd);
        if (!isSelf) return null;
        if (string.IsNullOrWhiteSpace(cmd.tool) || string.IsNullOrWhiteSpace(cmd.cwd)) return null; // self needs tool+cwd

        var norm = NormalizePath(cmd.cwd!);
        return Store.Sessions.Values
            .Where(s => string.Equals(s.Tool, cmd.tool, StringComparison.OrdinalIgnoreCase))
            .Where(s => NormalizePath(s.Workspace) == norm)
            .OrderByDescending(SourceFileWriteTimeUtc)
            .ThenByDescending(s => s.UpdatedAt)
            .FirstOrDefault();   // null if nothing in that exact workspace+tool
    }

    public ArchiveSession? ResolveSessionByIdOrAlias(string id, string? tool = null)
    {
        var input = id.Trim();
        if (Store.Sessions.TryGetValue(input, out var byKey) && ToolMatches(byKey, tool)) return byKey;

        var exact = Store.Sessions.Values
            .Where(s => ToolMatches(s, tool))
            .Where(s => string.Equals(s.Id, input, StringComparison.OrdinalIgnoreCase))
            .GroupBy(s => s.Id, StringComparer.OrdinalIgnoreCase)
            .Select(g => g.First())
            .ToList();
        if (exact.Count == 1) return exact[0];
        if (exact.Count > 1) return null;

        var aliases = Store.Sessions.Values
            .Where(s => ToolMatches(s, tool))
            .Where(s => SessionHasIdOrAlias(s, input))
            .GroupBy(s => s.Id, StringComparer.OrdinalIgnoreCase)
            .Select(g => g.First())
            .ToList();
        return aliases.Count == 1 ? aliases[0] : null;
    }

    // Resolve an id/alias for a caller that is about to ACT on the chat (copy its command, resume it,
    // kill it) rather than merely look it up. The resolver is the identity authority - it matches case
    // insensitively and accepts an alias or a source-path fragment - so the follow-up check must use the
    // SAME notion of identity. Requiring session.Id == requestedId (ordinal) here instead would resolve
    // a chat by alias or by differing case and then immediately refuse it, which is precisely the set of
    // chats this lookup exists to reach.
    //
    // What the guard genuinely has to exclude is a resolution that did NOT come from the store:
    // SessionHasIdOrAlias also matches a SourcePath fragment, so a string that merely appears in some
    // path could otherwise name a chat the store does not hold. Membership in Store.Sessions is that
    // check, and it is the one thing the old ordinal comparison was standing in for.
    public ArchiveSession? ResolveStoredSessionByIdOrAlias(string id, string? tool = null)
    {
        var session = ResolveSessionByIdOrAlias(id, tool);
        return session is not null && Store.Sessions.ContainsKey(session.Id) ? session : null;
    }

    private static bool ToolMatches(ArchiveSession session, string? tool) =>
        string.IsNullOrWhiteSpace(tool) || string.Equals(session.Tool, tool, StringComparison.OrdinalIgnoreCase);

    private static bool SessionHasIdOrAlias(ArchiveSession session, string id)
    {
        if (string.Equals(session.Id, id, StringComparison.OrdinalIgnoreCase)) return true;
        if (session.Aliases.Any(a => string.Equals(a, id, StringComparison.OrdinalIgnoreCase))) return true;
        return IsAliasToken(id)
               && !string.IsNullOrWhiteSpace(session.SourcePath)
               && session.SourcePath.Contains(id, StringComparison.OrdinalIgnoreCase);
    }

    public static bool SessionMatchesIdOrAlias(ArchiveSession session, string id) => SessionHasIdOrAlias(session, id);

    private static bool IsAliasToken(string id) => id.Length >= 8 && IsResumableId(id);

    // The last-write time of a session's source transcript on disk (resolving a stored relative path
    // against the root). This is what makes "self" pick the chat that's live right now; if the file
    // is gone we fall back to the parsed UpdatedAt so ordering still degrades sanely.
    private DateTime SourceFileWriteTimeUtc(ArchiveSession s)
    {
        try
        {
            var path = string.IsNullOrEmpty(s.SourcePath) ? ""
                : Path.IsPathRooted(s.SourcePath) ? s.SourcePath : Path.Combine(_rootPath, s.SourcePath);
            if (path.Length > 0 && File.Exists(path)) return File.GetLastWriteTimeUtc(path);
        }
        catch { }
        return DateTime.TryParse(s.UpdatedAt, out var d) ? d.ToUniversalTime() : DateTime.MinValue;
    }

    private static string NormalizePath(string p)
    {
        if (string.IsNullOrWhiteSpace(p)) return "";
        try { return Path.GetFullPath(p).Replace('/', '\\').TrimEnd('\\').ToLowerInvariant(); }
        catch { return p.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant(); }
    }

    private static bool SamePath(string a, string b) =>
        string.Equals(NormalizePath(a), NormalizePath(b), StringComparison.OrdinalIgnoreCase);

    // L11: write the canonical name back to the agent's own store so the rename shows up in
    // Codex/Claude's native resume picker too — not just inside this app.
    // Write the chat's NATIVE/canonical title — the tool's OWN name (what `codex resume` / Claude's
    // recent list show), distinct from the app-only CustomTitle. Codex: update threads.title in its
    // state DB. Claude: append a `custom-title` record to the transcript (exactly how Claude Code itself
    // renames — its resume picker reads customTitle first). Also updates session.Title so the app +
    // remote views reflect the new native name immediately. Returns a human status string.
    public async Task<string?> TryWriteCanonicalNameAsync(ArchiveSession session, string? canonicalName)
    {
        if (string.IsNullOrWhiteSpace(canonicalName)) return null;
        var clean = CleanTitle(canonicalName!);
        string status;
        if (string.Equals(session.Tool, "codex", StringComparison.OrdinalIgnoreCase))
            status = await Task.Run(() => WriteCodexThreadTitle(session.Id, clean));
        else
            status = await Task.Run(() => WriteClaudeCustomTitle(session, clean));
        // Reflect the new native name in the app's model (Title = native; DisplayTitle falls back to it).
        if (NativeRenameSucceeded(status)) session.Title = clean;
        return status;
    }

    public static bool NativeRenameSucceeded(string? status) => status is
        "Native name written to Claude (shows in claude --resume)." or
        "Renamed in Codex (app + remote views).";

    // Append a `custom-title` line to a Claude transcript — the same record Claude Code writes on rename,
    // and the first title its resume picker reads (customTitle wins over aiTitle). Returns a status string.
    private static string WriteClaudeCustomTitle(ArchiveSession session, string title, string? intentId = null, string? fingerprint = null, Action? beforeWrite = null,
        Action<CodexLocalRetrieval.Core.Remote.SessionLaunchLease, FileStream>? retainCustody = null)
    {
        var writeStarted = false;
        try
        {
            var path = session.SourcePath;
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return "Claude transcript not found; names unchanged.";
            // Don't append into a transcript a live agent is writing — a concurrent append can interleave
            // and corrupt its record. Defer the native rename until the session is idle.
            var verified = CodexLocalRetrieval.Core.Remote.RunningSessions.TryAllLiveSessionIds(
                out var live, out var unverifiable, out _, bypassCache: true);
            if (!verified || unverifiable.Count != 0 || live.Contains(session.Id) || session.Aliases.Any(live.Contains))
                return "Session ownership is live or unverified — native rename deferred; names unchanged.";
            var id = string.IsNullOrEmpty(session.Id) ? Path.GetFileNameWithoutExtension(path) : session.Id;
            if (!new CodexLocalRetrieval.Core.Remote.SessionLaunchGovernor().TryAcquire(
                new(id, session.Aliases, "claude", "native-rename", "native title write", "", "", ""),
                out var claim, out _))
                return "Session custody is busy or unverified — native rename deferred; names unchanged.";
            FileStream? fs = null;
            var custodyTransferred = false;
            try
            {
                fs = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.Read);
                if (retainCustody is not null)
                {
                    retainCustody(claim!, fs);
                    custodyTransferred = true;
                }
                var nativeTitle = ClaudeTailTitle(path, null);
                if (intentId is not null)
                {
                    string? custom = null, ai = null;
                    var clock = System.Diagnostics.Stopwatch.StartNew();
                    using var source = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                    using var reader = new StreamReader(source);
                    var lines = new BoundedTextLineReader(reader, MaxLineChars);
                    while (lines.ReadLine() is { } line)
                    {
                        if (clock.Elapsed > TimeSpan.FromSeconds(10))
                            return "Native title verification deadline exceeded; names unchanged.";
                        using var record = JsonDocument.Parse(line);
                        var row = record.RootElement;
                        if (row.ValueKind != JsonValueKind.Object) continue;
                        if (row.TryGetProperty("customTitle", out var customValue) && customValue.ValueKind == JsonValueKind.String)
                            custom = customValue.GetString();
                        else if (row.TryGetProperty("aiTitle", out var aiValue) && aiValue.ValueKind == JsonValueKind.String)
                            ai = aiValue.GetString();
                    }
                    nativeTitle = (custom, ai);
                }
                var explicitTitle = nativeTitle.custom ?? nativeTitle.ai;
                if (intentId is not null && explicitTitle is not null
                    && !string.Equals(CleanTitle(explicitTitle), session.Title, StringComparison.Ordinal))
                    return "Native title changed since archive refresh; names unchanged. Refresh and retry.";
                if (intentId is null && string.Equals(nativeTitle.custom, title, StringComparison.Ordinal))
                    return "Native name written to Claude (shows in claude --resume).";
                fs.Seek(0, SeekOrigin.End);
                var rec = intentId is null
                    ? JsonSerializer.Serialize(new { type = "custom-title", sessionId = id, customTitle = title })
                    : JsonSerializer.Serialize(new { type = "custom-title", sessionId = id, customTitle = title,
                        muxRenameIntent = intentId, muxRenameFingerprint = fingerprint });
                using var sw = new StreamWriter(fs, new UTF8Encoding(false), 1024, leaveOpen: true);
                beforeWrite?.Invoke();
                writeStarted = true;
                sw.Write(rec + "\n");
                sw.Flush();
                fs.Flush(flushToDisk: true);
                return "Native name written to Claude (shows in claude --resume).";
            }
            finally
            {
                if (!custodyTransferred)
                {
                    fs?.Dispose();
                    claim?.Dispose();
                }
            }
        }
        catch (Exception ex)
        {
            return "Claude native rename failed (" + ex.Message + "); "
                + (writeStarted ? "outcome unconfirmed; reconcile before retrying." : "names unchanged.");
        }
    }

    private static string WriteCodexThreadTitle(string id, string title)
    {
        try
        {
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex", "state_5.sqlite");
            if (!File.Exists(path)) return "Codex title DB not found; names unchanged.";
            var builder = new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWrite };
            using var connection = new SqliteConnection(builder.ToString());
            connection.Open();
            using (var busy = connection.CreateCommand()) { busy.CommandText = "PRAGMA busy_timeout=2000;"; busy.ExecuteNonQuery(); }
            using var command = connection.CreateCommand();
            command.CommandText = "update threads set title = $t where id = $id";
            command.Parameters.AddWithValue("$t", title);
            command.Parameters.AddWithValue("$id", id);
            // NB: this sets threads.title (what THIS app + the remote views read). `codex resume` shows
            // its OWN auto-generated title, which Codex computes from the conversation and exposes no
            // settable field for — so we don't claim it changes there.
            return command.ExecuteNonQuery() > 0 ? "Renamed in Codex (app + remote views)." : "No matching Codex thread; names unchanged.";
        }
        catch (Exception ex)
        {
            return "Codex canonical rename failed (" + ex.Message + "); names unchanged.";
        }
    }

    // "Bump": float a chat to the top of Codex/Claude's OWN resume picker (and RECOVER a chat that
    // fell off the picker entirely) without sending a message. ★ VERIFIED by driving the real pickers
    // (pyte over a pty) AND by disassembling claude.exe's enumeration:
    //   - CODEX: `codex resume` orders the rollout .jsonl files under ~/.codex/sessions by FILE mtime.
    //     It does NOT read threads.updated_at_ms in state_5.sqlite (changing any DB column, even
    //     `archived`, does not move the picker). Touching the rollout file mtime floats it to "0s ago"
    //     at #1 — confirmed on chats of any age (a May thread jumped to the top). No window cutoff.
    //   - CLAUDE: `claude --resume` enumerates EVERY .jsonl in the project dir (no time window),
    //     sorts survivors by transcript FILE mtime DESC, and shows a page. Touching the transcript
    //     mtime floats a *surfaced* chat to #1. BUT a session is silently DROPPED from the picker when
    //     its `entrypoint` is one of {sdk-cli, sdk-ts, sdk-py} (claude.exe treats SDK/headless sessions
    //     as third-party). Chats created by the Agent SDK — i.e. how Claude Code runs in automation —
    //     carry "sdk-cli", so they NEVER appear no matter how recent. ★ FIX/RECOVER (proven): rewrite
    //     the transcript's `entrypoint` to an interactive value ("cli") and the fallen-away chat
    //     surfaces in `claude --resume` (then mtime sorts it to #1). A session is also dropped if its
    //     first line is `isSidechain:true`, sessionKind is daemon/daemon-worker, or it has no summary
    //     (title || lastPrompt || summary || firstPrompt) in the 64KB head/tail window — those are
    //     genuine sub-agent/daemon transcripts and are left alone.
    // Codex also gets its state-DB updated_at_ms refreshed for the separate app-server thread/list path.
    // Returns (Touched: transcript/rollout mtime was bumped, Recovered: a hidden Claude chat's
    // entrypoint was rewritten so it re-appears in the picker).
    public async Task<(bool Touched, bool Recovered)> BumpSessionAsync(ArchiveSession session)
    {
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var result = await Task.Run(() =>
        {
            var touched = false;
            var recovered = false;
            try
            {
                var path = string.IsNullOrEmpty(session.SourcePath) ? ""
                    : Path.IsPathRooted(session.SourcePath) ? session.SourcePath : Path.Combine(_rootPath, session.SourcePath);
                if (path.Length > 0 && File.Exists(path))
                {
                    // Whether a live agent owns this transcript RIGHT NOW (ground truth: Claude's own
                    // registry / codex's open rollout handle / the resume id on a command line).
                    var live = IsSessionProcessLive(session);

                    // For Claude, un-hide an SDK-entrypoint chat so the picker shows it — but NEVER rewrite a
                    // LIVE agent's transcript (that clobbered whole conversations); back up any idle rewrite.
                    if (string.Equals(session.Tool, "claude", StringComparison.OrdinalIgnoreCase))
                        recovered = RecoverClaudeEntrypoint(path, sessionMayBeLive: live, backupDir: TranscriptBackupsDir);

                    // The app must NEVER touch a LIVE session's transcript — not even its mtime. Claude/Codex
                    // can treat an externally-modified transcript as a conflicting writer and STOP persisting
                    // the session (the session keeps running in memory but its turns never hit disk → lost on
                    // exit/fork). Only bump picker-recency when the agent is IDLE; a live one is already recent.
                    if (!live) { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); touched = true; }
                    else touched = true;   // reported as "found", but we deliberately left the live file untouched
                }
            }
            catch { }
            if (string.Equals(session.Tool, "codex", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    var dbPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex", "state_5.sqlite");
                    var ids = new List<string> { session.Id };
                    ids.AddRange(session.Aliases);
                    BumpCodexThreadUpdatedAt(dbPath, ids, nowMs);   // app-server thread/list path (not the TUI picker)
                }
                catch { }
            }
            return (touched, recovered);
        });

        session.UpdatedAt = DateTime.UtcNow.ToString("O");   // top of our list too
        await SaveAsync();
        ReapplyList();
        return result;
    }

    // Entrypoints claude.exe treats as third-party/headless and HIDES from the interactive
    // `claude --resume` picker (function BTs in the binary checks against this set).
    private static readonly string[] HiddenClaudeEntrypoints = { "sdk-cli", "sdk-ts", "sdk-py" };

    // True if this Claude transcript would be hidden from `claude --resume` because of its entrypoint.
    // Mirrors claude.exe's BTs/jV: it reads the FIRST 64KB and takes the FIRST `entrypoint` value it
    // finds (the first transcript line is often a meta/summary line with no entrypoint, so a line-1
    // check misses it). The session is hidden iff that first entrypoint is one of the SDK values.
    public static bool IsHiddenClaudeEntrypoint(string path)
    {
        if (string.IsNullOrEmpty(path) || !File.Exists(path)) return false;
        try
        {
            const int headBytes = 65536;   // Bw in the binary
            var buf = new char[headBytes];
            int read;
            // shared read (ReadWrite|Delete): this runs during indexing on EVERY claude transcript, incl.
            // live ones — the default deny-write share would block the agent's append and silently drop it.
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
                read = reader.Read(buf, 0, headBytes);
            var head = new string(buf, 0, read);
            var ep = FirstEntrypoint(head);
            return ep != null && Array.IndexOf(HiddenClaudeEntrypoints, ep) >= 0;
        }
        catch { return false; }
    }

    // Find the value of the first "entrypoint":"..." in the text (both compact and spaced spellings),
    // honoring backslash escapes — the same scan jV does in the binary.
    private static string? FirstEntrypoint(string s)
    {
        var best = -1; string? val = null;
        foreach (var pat in new[] { "\"entrypoint\":\"", "\"entrypoint\": \"" })
        {
            var a = s.IndexOf(pat, StringComparison.Ordinal);
            if (a < 0) continue;
            var l = a + pat.Length; var c = l;
            while (c < s.Length)
            {
                if (s[c] == '\\') { c += 2; continue; }
                if (s[c] == '"') break;
                c++;
            }
            if (best < 0 || a < best) { best = a; val = s.Substring(l, Math.Min(c, s.Length) - l); }
        }
        return val;
    }

    // Rewrite a Claude transcript's `entrypoint` from an SDK value ({sdk-cli,sdk-ts,sdk-py}) to the
    // interactive "cli" so the chat is no longer filtered out of `claude --resume`. Streams line by line
    // so multi-MB transcripts don't blow memory; only rewrites when a change is needed.
    //
    // A transcript is a LIVE, append-only file a running agent owns. Rewriting it destructively is what
    // silently ate whole conversations. This is now safe on THREE independent levels:
    //   1. sessionMayBeLive -> refuse outright (never touch a running agent's transcript).
    //   2. unchanged-file guard -> if the file grew/changed while we were rewriting (a writer appended),
    //      abort and keep the original — never clobber another process's writes.
    //   3. backup + atomic File.Replace -> keep a restorable copy, and NEVER File.Delete the original
    //      (deleting a file another process holds open orphans its future writes). File.Replace fails
    //      safely if the file is locked, leaving the original intact.
    // Returns true only if it actually rewrote the file.
    public static bool RecoverClaudeEntrypoint(string path, bool sessionMayBeLive = false, string? backupDir = null)
    {
        if (string.IsNullOrEmpty(path) || !File.Exists(path)) return false;
        if (sessionMayBeLive) return false;   // LEVEL 1: a live agent owns this file — hands off.

        // (needle -> replacement) for both compact and spaced JSON spellings.
        var swaps = new List<(string From, string To)>();
        foreach (var ep in HiddenClaudeEntrypoints)
        {
            swaps.Add(("\"entrypoint\":\"" + ep + "\"", "\"entrypoint\":\"cli\""));
            swaps.Add(("\"entrypoint\": \"" + ep + "\"", "\"entrypoint\": \"cli\""));
        }

        long len0; DateTime mt0;
        FileInfo info;
        try { info = new FileInfo(path); len0 = info.Length; mt0 = info.LastWriteTimeUtc; }
        catch { return false; }

        var tmp = path + ".bumptmp";
        try
        {
            var changed = false;
            using (var rfs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(rfs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
            using (var writer = new StreamWriter(tmp, false, new UTF8Encoding(false)))
            {
                changed = RewriteTextStreaming(reader, writer, swaps);
            }
            if (!changed) { TryDeleteFile(tmp); return false; }

            // LEVEL 2: someone wrote to the transcript while we were rewriting -> abort, don't clobber.
            info.Refresh();
            if (info.Length != len0 || info.LastWriteTimeUtc != mt0) { TryDeleteFile(tmp); return false; }

            // LEVEL 3a: keep a restorable backup of the original before we swap it out.
            if (!string.IsNullOrEmpty(backupDir))
            {
                try
                {
                    Directory.CreateDirectory(backupDir);
                    var dest = Path.Combine(backupDir,
                        $"{Path.GetFileNameWithoutExtension(path)}.{DateTime.UtcNow:yyyyMMdd-HHmmss}.entrypoint.bak.jsonl");
                    File.Copy(path, dest, overwrite: true);
                }
                catch { /* backup is best-effort; the swap below is already non-destructive */ }
            }

            // LEVEL 3b: atomic replace. NO File.Delete on the original (never unlink a file another
            // process may hold open). If the destination is locked, File.Replace throws -> we abort safely.
            File.Replace(tmp, path, null);
            return true;
        }
        catch
        {
            TryDeleteFile(tmp);
            return false;
        }
    }

    private static bool RewriteTextStreaming(
        TextReader reader,
        TextWriter writer,
        IReadOnlyList<(string From, string To)> swaps)
    {
        var maxPatternLength = swaps.Max(s => s.From.Length);
        var carry = "";
        var buffer = new char[64 * 1024];
        var changed = false;

        while (true)
        {
            var count = reader.Read(buffer, 0, buffer.Length);
            var eof = count == 0;
            var source = count == 0 ? carry : carry + new string(buffer, 0, count);
            var safeLimit = eof ? source.Length : Math.Max(0, source.Length - (maxPatternLength - 1));
            var cursor = 0;

            while (cursor < safeLimit)
            {
                var matchIndex = -1;
                (string From, string To)? match = null;
                foreach (var swap in swaps)
                {
                    var index = source.IndexOf(swap.From, cursor, StringComparison.Ordinal);
                    if (index >= 0 && (matchIndex < 0 || index < matchIndex))
                    {
                        matchIndex = index;
                        match = swap;
                    }
                }

                if (matchIndex < 0 || matchIndex >= safeLimit) break;
                writer.Write(source.AsSpan(cursor, matchIndex - cursor));
                writer.Write(match!.Value.To);
                cursor = matchIndex + match.Value.From.Length;
                changed = true;
            }

            if (cursor < safeLimit)
            {
                writer.Write(source.AsSpan(cursor, safeLimit - cursor));
                cursor = safeLimit;
            }
            carry = source[cursor..];
            if (eof)
            {
                if (carry.Length > 0) writer.Write(carry);
                return changed;
            }
        }
    }

    // Set updated_at_ms (+ updated_at seconds) = now for the given thread ids in Codex's state DB,
    // so `codex resume` shows the chat first. Returns rows changed. Takes an explicit path for tests.
    public static int BumpCodexThreadUpdatedAt(string dbPath, IEnumerable<string> ids, long nowMs)
    {
        if (!File.Exists(dbPath)) return 0;
        try
        {
            var builder = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadWrite };
            using var connection = new SqliteConnection(builder.ToString());
            connection.Open();
            using (var busy = connection.CreateCommand()) { busy.CommandText = "PRAGMA busy_timeout=2000;"; busy.ExecuteNonQuery(); }
            var changed = 0;
            foreach (var id in ids.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.OrdinalIgnoreCase))
            {
                using var cmd = connection.CreateCommand();
                cmd.CommandText = "update threads set updated_at_ms = $ms, updated_at = $s where id = $id";
                cmd.Parameters.AddWithValue("$ms", nowMs);
                cmd.Parameters.AddWithValue("$s", nowMs / 1000);
                cmd.Parameters.AddWithValue("$id", id);
                changed += cmd.ExecuteNonQuery();
            }
            return changed;
        }
        catch { return 0; }
    }

    // ---- Tagging & filtering -------------------------------------------------------------------
    // Reserved tags are auto-managed (archive = "lives in the archive", code = "has code blocks") and
    // are hidden from the tag UI/filters so user tags stay clean. Everything else is a user tag.
    public static readonly IReadOnlyCollection<string> ReservedTags =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "archive", "code" };

    public static bool IsReservedTag(string? tag) => !string.IsNullOrWhiteSpace(tag) && ReservedTags.Contains(tag.Trim());

    public static string NormalizeTag(string? tag)
    {
        var t = Regex.Replace((tag ?? "").Trim(), "\\s+", " ");
        return t.Length > 40 ? t[..40].Trim() : t;
    }

    // The user-facing tags on a chat (reserved tags removed), sorted, de-duped case-insensitively.
    public static IReadOnlyList<string> UserTags(ArchiveSession session) =>
        session.Tags
            .Where(t => !string.IsNullOrWhiteSpace(t) && !IsReservedTag(t))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(t => t, StringComparer.OrdinalIgnoreCase)
            .ToList();

    // Does this chat carry at least one DELIBERATE user tag? Exactly UserTags(session).Count != 0, but
    // without building the list: the caller below only asks the yes/no question, and it asks it once per
    // session on every filter pass, so materialising a List plus a Distinct set plus a sort per chat cost
    // thousands of allocations per keystroke to answer a question that short-circuits on the first hit.
    public static bool HasUserTags(ArchiveSession session)
    {
        var tags = session.Tags;
        for (var i = 0; i < tags.Count; i++)
        {
            var tag = tags[i];
            if (!string.IsNullOrWhiteSpace(tag) && !IsReservedTag(tag)) return true;
        }
        return false;
    }

    public async Task<bool> AddChatTagAsync(ArchiveSession session, string tag)
    {
        if (!AddTagTo(session.Tags, tag, reserved: true)) return false;
        await SaveAsync();
        ReapplyList();
        return true;
    }

    public async Task<bool> RemoveChatTagAsync(ArchiveSession session, string tag)
    {
        if (!RemoveTagFrom(session.Tags, tag)) return false;
        await SaveAsync();
        ReapplyList();
        return true;
    }

    public async Task<bool> AddCollectionTagAsync(string collectionId, string tag)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var c)) return false;
        if (!AddTagTo(c.Tags, tag, reserved: false)) return false;
        await SaveAsync();
        return true;
    }

    public async Task<bool> RemoveCollectionTagAsync(string collectionId, string tag)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var c)) return false;
        if (!RemoveTagFrom(c.Tags, tag)) return false;
        await SaveAsync();
        return true;
    }

    // These aggregates walk every chat in the store, and the filter strip asks for them on every
    // keystroke. They are cached against the session count and ArchiveSession.AggregateEpoch, which is
    // bumped by any mutation they depend on (tags, codenames, titles, first/last user messages, pinned,
    // archived, message counts). The session count covers chats being added or removed wholesale, which
    // no per-session setter sees.
    private (long Epoch, int Sessions) _aggregateKey = (-1, -1);
    private IReadOnlyList<TagCount>? _cachedAllChatTags;
    private int _cachedHiddenChatCount = -1;
    private int _cachedAutomationWorkerCount = -1;
    private int _cachedMuxNamedChatCount = -1;
    private (int Unvetted, int Active, int Archived)? _cachedScopeCounts;

    private bool AggregatesAreStale()
    {
        var key = (ArchiveSession.AggregateEpoch, Store.Sessions.Count);
        if (_aggregateKey == key && _cachedAllChatTags is not null && _cachedHiddenChatCount >= 0 && _cachedAutomationWorkerCount >= 0 && _cachedMuxNamedChatCount >= 0 && _cachedScopeCounts is not null) return false;
        if (_aggregateKey != key)
        {
            _aggregateKey = key;
            _cachedAllChatTags = null;
            _cachedHiddenChatCount = -1;
            _cachedAutomationWorkerCount = -1;
            _cachedMuxNamedChatCount = -1;
            _cachedScopeCounts = null;
        }
        return true;
    }

    // All user chat tags with counts (most-used first, then alpha) - drives the chat filter strip.
    public IReadOnlyList<TagCount> AllChatTags()
    {
        AggregatesAreStale();
        if (_cachedAllChatTags is not null) return _cachedAllChatTags;
        PerfCounters.TagAggregateScan();
        return _cachedAllChatTags = Store.Sessions.Values
            .Where(s => !s.Archived)
            .SelectMany(UserTags)
            .GroupBy(t => t, StringComparer.OrdinalIgnoreCase)
            .Select(g => new TagCount(g.Key, g.Count()))
            .OrderByDescending(x => x.Count).ThenBy(x => x.Tag, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public IReadOnlyList<TagCount> AllCollectionTags() =>
        Store.Collections.Values
            .SelectMany(c => c.Tags.Where(t => !string.IsNullOrWhiteSpace(t)))
            .GroupBy(t => t, StringComparer.OrdinalIgnoreCase)
            .Select(g => new TagCount(g.Key, g.Count()))
            .OrderByDescending(x => x.Count).ThenBy(x => x.Tag, StringComparer.OrdinalIgnoreCase)
            .ToList();

    // Back-compat thin wrapper: text + an ANY/ALL include-tag filter.
    public IReadOnlyList<ArchiveSession> Filter(string query, IReadOnlyCollection<string>? tags, bool matchAll = false)
        => FilterChats(new ChatFilter { Query = query ?? "", IncludeTags = (tags ?? Array.Empty<string>()).ToList(), MatchAllIncludes = matchAll });

    private static bool SessionHasTag(ArchiveSession s, string tag) =>
        s.Tags.Any(x => string.Equals(x, tag, StringComparison.OrdinalIgnoreCase));

    // The compound filter: text search, then restrict to a collection (if set), then keep chats that
    // satisfy the include set (ANY or ALL) and carry NONE of the exclude set.
    // Strong identity markers emitted by tandem/orchestration infrastructure. Deliberately avoid broad
    // words such as "orch", "engine", "builder", or "apex": those also appear in normal user chats.
    private static bool IdentityContains(ArchiveSession session, string marker)
        => session.DisplayTitle.Contains(marker, StringComparison.OrdinalIgnoreCase)
           || session.Title.Contains(marker, StringComparison.OrdinalIgnoreCase)
           || session.CustomTitle.Contains(marker, StringComparison.OrdinalIgnoreCase)
           || session.FirstUserMessage.Contains(marker, StringComparison.OrdinalIgnoreCase)
           || session.LastUserMessage.Contains(marker, StringComparison.OrdinalIgnoreCase);

    // An apex/controller is an automation session we intentionally keep in the normal list. The
    // explicit markers cover both tandem apex bodies and durable orchestration apex candidates without
    // treating every chat that merely discusses apex/orchestration as infrastructure noise.
    public static bool IsOrchestrationApex(ArchiveSession session)
        => IdentityContains(session, "[tandem apex")
           || IdentityContains(session, "orchestration apex seat")
           || IdentityContains(session, "fleet-apex")
           || IdentityContains(session, "active apex body");

    // True only for infrastructure worker/controller sessions, not ordinary discussions about those
    // systems. Apex/controller sessions are intentionally excluded so they remain visible by default.
    public static bool IsAutomationWorker(ArchiveSession session)
    {
        if (IsOrchestrationApex(session)) return false;

        return IdentityContains(session, "[tandem")
               || IdentityContains(session, "tandem-coupling:")
               || IdentityContains(session, "bridge-managed worker session")
               || IdentityContains(session, "[orch-worker")
               || IdentityContains(session, "[orch-builder")
               || IdentityContains(session, "[orch-headless")
               || IdentityContains(session, "[engine]")
               || IdentityContains(session, "worker brief")
               || IdentityContains(session, "builder brief")
               || IdentityContains(session, "headless worker")
               || IdentityContains(session, "background worker")
               || IdentityContains(session, "sealed junior lane");
    }

    // Pinned, vetted, user-tagged, codename-stashed, and project-scoped chats are deliberate user curation.
    // They stay visible unless the user explicitly asks to reveal all automation workers.
    public static bool ShouldAutoHideAutomationWorker(ArchiveSession session)
        => !session.Archived
           && !session.Vetted
           && IsAutomationWorker(session)
           && !session.Pinned
           && !HasUserTags(session)
           && session.SpecialPhrases.Count == 0;

    // A "one-off" / spam chat: exactly one (or zero) user prompt AND a tiny transcript — the hundreds
    // of spawned judge/probe/render sessions that each fire a single message. Pinned, vetted, tagged, and
    // collection-member chats are NEVER treated as spam (the user deliberately kept them). The tiny-
    // transcript guard (MessageCount) protects any genuinely large chat whose user-count hasn't been
    // backfilled yet from being hidden by accident. Reveal these with the "Show hidden chats" toggle.
    //
    // VETTING is its own keep, deliberately independent of the phrase: a vetted chat whose phrase was
    // retired under the old naming scheme would otherwise lose its only keep-guard and vanish from the
    // very tier it was promoted into, which is how a chat could count as Active and list nothing.
    //
    // The same toggle also covers harness chatter, which the one-off shape misses because the harness
    // replays its prompt several times in one session (a leaf liveness probe is 9 user turns, not 1).
    public static bool IsLowSignalChat(ArchiveSession s)
        => !s.Pinned
           && !s.Archived
           && !s.Vetted
           && !HasUserTags(s)   // reserved auto-tags ("archive"/"code") are on EVERY chat — only a DELIBERATE user tag counts as "kept"
           && s.SpecialPhrases.Count == 0   // a codename ("special phrase") is a deliberate keep — never auto-hide a stashed chat
           && ((s.UserMessageCount <= 1 && s.MessageCount <= 8) || IsHarnessChatter(s));

    // Session openings that are an INSTRUCTION to an agent rather than something a person says to one:
    // the leaf liveness probes ("Reply with LEAF_LOCAL_PROOF"), the tandem/bridge token probes ("Reply
    // with exactly: TANDEM-OK and the result of 7*8") and the fixtures the harness sends itself.
    private static readonly string[] HarnessOpenings =
    {
        "reply with ", "reply exactly", "shared_context", "queue probe step", "interrupt test fixture",
        "follow these steps in order and nothing else",
    };

    // A session whose opening turn is one of those instructions, or a stub the leaf harness left behind
    // ("Leaf 3: Original" with two turns in it, a chat containing nothing but "ping"). The instruction
    // identifies the first kind, so its guard only has to exclude a real chat that happens to START with
    // those words — over the live corpus the largest is 90 messages, and not one carries a pin, user tag
    // or codename. The second kind is identified by its tininess alone, so its guard is strict: a
    // "Leaf <n>:" title is NOT enough on its own, because "Leaf 4: ProductShape" is 2375 messages of
    // real work that has to stay in the list.
    private const int HarnessMaxMessages = 120;
    private const int HarnessMaxUserMessages = 12;
    private const int StubMaxMessages = 6;
    private const int StubMaxUserMessages = 2;
    private static readonly Regex LeafStubTitle = new(@"^leaf \d+:", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static bool IsHarnessChatter(ArchiveSession s)
    {
        var opening = s.FirstUserMessage.Trim();
        if (opening.Length > 0)
        {
            var instructed = opening.Contains("context return from leaf ", StringComparison.OrdinalIgnoreCase);
            if (!instructed)
                foreach (var prefix in HarnessOpenings)
                    if (opening.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) { instructed = true; break; }
            if (instructed) return s.MessageCount <= HarnessMaxMessages && s.UserMessageCount <= HarnessMaxUserMessages;
        }

        if (s.MessageCount > StubMaxMessages || s.UserMessageCount > StubMaxUserMessages) return false;
        return LeafStubTitle.IsMatch(s.DisplayTitle)
               || opening.Equals("ping", StringComparison.OrdinalIgnoreCase)
               || opening.Equals("ping.", StringComparison.OrdinalIgnoreCase);
    }

    // How many chats are currently auto-hidden as one-offs (for the "Show hidden (N)" label).
    public int HiddenChatCount()
    {
        AggregatesAreStale();
        if (_cachedHiddenChatCount >= 0) return _cachedHiddenChatCount;
        PerfCounters.TagAggregateScan();
        return _cachedHiddenChatCount = Store.Sessions.Values.Count(IsLowSignalChat);
    }

    // How many automation workers are hidden by the default list policy. The same deliberate-keep rules
    // as ShouldAutoHideAutomationWorker are used so the UI count matches what the toggle reveals.
    public int AutomationWorkerCount()
    {
        AggregatesAreStale();
        if (_cachedAutomationWorkerCount >= 0) return _cachedAutomationWorkerCount;
        PerfCounters.TagAggregateScan();
        return _cachedAutomationWorkerCount = Store.Sessions.Values.Count(ShouldAutoHideAutomationWorker);
    }

    // How many chats carry an app-assigned name — the "mux rename" override the list hides by default
    // (for the "Show MUX names (N)" label). Informational, so it counts without the display policy.
    public int MuxNamedChatCount()
    {
        AggregatesAreStale();
        if (_cachedMuxNamedChatCount >= 0) return _cachedMuxNamedChatCount;
        PerfCounters.TagAggregateScan();
        return _cachedMuxNamedChatCount = Store.Sessions.Values.Count(s => !string.IsNullOrWhiteSpace(s.CustomTitle));
    }

    // The three lifecycle tiers for the scope tabs, counted in one pass. Disjoint by construction (a chat
    // is counted once), so they sum to the whole store - which is the point of the tabs: the general
    // populace is the pile, Active is what has been vetted, Archived is what was retired.
    public (int Unvetted, int Active, int Archived) ChatScopeCounts()
    {
        AggregatesAreStale();
        if (_cachedScopeCounts is not null) return _cachedScopeCounts.Value;
        PerfCounters.TagAggregateScan();
        int unvetted = 0, active = 0, archived = 0;
        foreach (var session in Store.Sessions.Values)
        {
            if (session.Archived) archived++;
            else if (session.Vetted) active++;
            else unvetted++;
        }
        return (_cachedScopeCounts = (unvetted, active, archived)).Value;
    }

    // A stable copy of the store's sessions. The UI takes this on its own thread and hands it to
    // FilterChats on a worker: Store.Sessions is a plain Dictionary and must not be enumerated while the
    // UI thread is adding or replacing entries.
    public IReadOnlyList<ArchiveSession> SnapshotSessions() => new List<ArchiveSession>(Store.Sessions.Values);

    public IReadOnlyList<ArchiveSession> FilterChats(
        ChatFilter f, IReadOnlyList<ArchiveSession>? universe = null)
    {
        var all = universe ?? (IReadOnlyList<ArchiveSession>)new List<ArchiveSession>(Store.Sessions.Values);
        IEnumerable<ArchiveSession> baseSet = string.IsNullOrWhiteSpace(f.Query)
            ? all
            : f.Archived is "archived" or "all"
                ? SearchIncludingArchived(f.Query, all)
                : Search(f.Query, all);

        // Three DISJOINT tiers, one chat in exactly one of them: "unvetted" is the general populace (the
        // pile everything lands in), "active" is vetted and in play, "archived" is retired. "all" keeps
        // every tier, retired included, and "" (nothing chosen) keeps the whole live store - the meaning
        // this field has always had for the tag-filter wrapper and the remote discovery API.
        baseSet = f.Archived switch
        {
            "archived" => baseSet.Where(s => s.Archived),
            "unvetted" => baseSet.Where(s => !s.Archived && !s.Vetted),
            "active" => baseSet.Where(s => !s.Archived && s.Vetted),
            "all" => baseSet,
            _ => baseSet.Where(s => !s.Archived),
        };

        if (!string.IsNullOrEmpty(f.CollectionId) && Store.Collections.TryGetValue(f.CollectionId, out var col))
        {
            var ids = new HashSet<string>(col.SessionIds, StringComparer.OrdinalIgnoreCase);
            baseSet = baseSet.Where(s => ids.Contains(s.Id));
        }

        // Auto-hide one-off / spam chats unless the user asked to see them, or is browsing a specific
        // collection (those are deliberately-kept chats). Applies to the plain list AND text search.
        bool hideSpam = !f.ShowHidden && string.IsNullOrEmpty(f.CollectionId);
        bool hideAutomation = !f.ShowAutomationWorkers && string.IsNullOrEmpty(f.CollectionId);

        var result = baseSet
            .Where(s => string.IsNullOrEmpty(f.Tool) || string.Equals(s.Tool, f.Tool, StringComparison.OrdinalIgnoreCase))
            .Where(s => !hideSpam || !IsLowSignalChat(s))
            .Where(s => !hideAutomation || !ShouldAutoHideAutomationWorker(s))
            .Where(s => f.MinUserMessages <= 0 || s.UserMessageCount >= f.MinUserMessages)
            .Where(s => f.IncludeTags.Count == 0
                        || (f.MatchAllIncludes
                            ? f.IncludeTags.All(t => SessionHasTag(s, t))
                            : f.IncludeTags.Any(t => SessionHasTag(s, t))))
            .Where(s => f.ExcludeTags.Count == 0 || !f.ExcludeTags.Any(t => SessionHasTag(s, t)));

        static DateTimeOffset CreatedOf(ArchiveSession s) =>
            DateTimeOffset.TryParse(s.CreatedAt, null, System.Globalization.DateTimeStyles.AdjustToUniversal, out var c) ? c : DateTimeOffset.MinValue;

        // DATE-RANGE filter (combines with any sort): restrict to chats CREATED within the window.
        var range = (f.DateRange ?? "").ToLowerInvariant();
        if (range.Length > 0)
        {
            var today = DateTimeOffset.Now.Date;
            result = range switch
            {
                "today" => result.Where(s => CreatedOf(s).ToLocalTime().Date == today),
                "week"  => result.Where(s => CreatedOf(s).ToLocalTime().Date >= today.AddDays(-7)),
                "month" => result.Where(s => CreatedOf(s).ToLocalTime().Date >= today.AddDays(-30)),
                _ => result,
            };
        }

        // SORT (combines with the range filter above). "" keeps the incoming order (recent-activity when no
        // query; relevance when searching). last-user/first-user order by recency but flip the row TITLE.
        var mode = (f.DateMode ?? "").ToLowerInvariant();
        result = mode switch
        {
            "created-oldest" => result.OrderBy(s => CreatedOf(s) == DateTimeOffset.MinValue ? DateTimeOffset.MaxValue : CreatedOf(s)),  // unknown dates sink either way
            "created-newest" => result.OrderByDescending(CreatedOf),
            "last-user" or "first-user" => result.OrderByDescending(s => s.Pinned).ThenByDescending(s => s.UpdatedAt, StringComparer.Ordinal),
            _ => result,   // "" recent-activity / search relevance — leave as-is
        };
        return result.ToList();
    }

    // ---- Collection (project) filtering + demote ordering --------------------------------------
    private static bool CollectionHasTag(ArchiveCollection c, string tag) =>
        c.Tags.Any(x => string.Equals(x, tag, StringComparison.OrdinalIgnoreCase));

    // Filter collections by their own tags (compound): keep those satisfying the include set (ANY or
    // ALL) and carrying NONE of the exclude set. "active + graphics, not web-dev" -> include both, exclude web-dev.
    public IReadOnlyList<ArchiveCollection> FilterCollections(IReadOnlyCollection<string> include, IReadOnlyCollection<string> exclude, bool matchAll = false)
    {
        return Store.Collections.Values
            .Where(c => include.Count == 0
                        || (matchAll ? include.All(t => CollectionHasTag(c, t)) : include.Any(t => CollectionHasTag(c, t))))
            .Where(c => exclude.Count == 0 || !exclude.Any(t => CollectionHasTag(c, t)))
            .OrderBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    // Layer rules: a tag can be assigned a layer (LOWER number = HIGHER in the list). Unassigned tags
    // use DefaultLayer, so layered tags can float above (e.g. active=1) or sink below (e.g. context=900).
    public const int DefaultLayer = 100;

    public int TagLayer(string tag) =>
        Store.TagLayers.TryGetValue(TagColorKey(tag), out var n) ? n : DefaultLayer;

    // A chat's layer = the strongest (lowest) EXPLICITLY-assigned layer among its tags; DefaultLayer
    // if none of its tags has a layer rule. (Unlayered tags don't pull a context chat back to the middle.)
    public int SessionLayer(ArchiveSession s)
    {
        int? best = null;
        foreach (var t in UserTags(s))
            if (Store.TagLayers.TryGetValue(TagColorKey(t), out var l))
                best = best is null ? l : Math.Min(best.Value, l);
        return best ?? DefaultLayer;
    }

    public async Task SetTagLayerAsync(string tag, int? layer)
    {
        var key = TagColorKey(tag);
        if (key.Length == 0) return;
        if (layer is null || layer == DefaultLayer) Store.TagLayers.Remove(key);
        else Store.TagLayers[key] = layer.Value;
        await SaveAsync();
        ReapplyList();
    }

    // Order a collection's chats: pinned first, then by layer (active up / context down), then by the
    // collection's MANUAL order (its SessionIds sequence), then recency. So manual drags persist and
    // layer rules group on top of them.
    public IReadOnlyList<ArchiveSession> OrderCollectionChats(ArchiveCollection col, IEnumerable<ArchiveSession> sessions)
    {
        var manual = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < col.SessionIds.Count; i++) manual.TryAdd(col.SessionIds[i], i);
        return sessions
            .OrderByDescending(s => s.Pinned)
            .ThenBy(s => SessionLayer(s))
            .ThenBy(s => manual.TryGetValue(s.Id, out var i) ? i : int.MaxValue)
            .ThenByDescending(s => s.UpdatedAt)
            .ToList();
    }

    // Move a chat within a collection's manual order by delta (negative = up). toEnd jumps to top/bottom.
    public async Task ReorderInCollectionAsync(string collectionId, string sessionId, int delta, bool toEnd = false)
    {
        if (!Store.Collections.TryGetValue(collectionId, out var col)) return;
        var i = col.SessionIds.FindIndex(x => string.Equals(x, sessionId, StringComparison.OrdinalIgnoreCase));
        if (i < 0) return;
        var target = toEnd ? (delta < 0 ? 0 : col.SessionIds.Count - 1) : Math.Clamp(i + delta, 0, col.SessionIds.Count - 1);
        if (target == i) return;
        col.SessionIds.RemoveAt(i);
        col.SessionIds.Insert(target, sessionId);
        await SaveAsync();
    }

    // ---- Tag colors ----------------------------------------------------------------------------
    // A curated palette that reads on pure-black AMOLED and coexists with the rose accent (Tailwind-400
    // family). Tags get a deterministic auto-color from this by name hash; users can override per tag.
    // Rose (#FB7185) is deliberately excluded - it's reserved for the accent / active-filter state.
    public static readonly IReadOnlyList<string> TagPalette = new[]
    {
        "#60A5FA", "#38BDF8", "#22D3EE", "#2DD4BF", "#34D399",
        "#A3E635", "#FBBF24", "#FB923C", "#F87171", "#A78BFA"
    };

    private static string TagColorKey(string tag) => NormalizeTag(tag).ToLowerInvariant();

    // Stable across runs (string.GetHashCode is randomized in .NET, so use FNV-1a).
    private static uint Fnv1a(string s)
    {
        uint hash = 2166136261;
        foreach (var ch in s) { hash ^= ch; hash *= 16777619; }
        return hash;
    }

    public static string AutoTagColor(string tag)
    {
        var key = NormalizeTag(tag).ToLowerInvariant();
        if (key.Length == 0) return TagPalette[0];
        return TagPalette[(int)(Fnv1a(key) % (uint)TagPalette.Count)];
    }

    // The effective color for a tag: a user override if set, else the deterministic auto-color.
    public string TagColor(string tag)
    {
        var key = TagColorKey(tag);
        return Store.TagColors.TryGetValue(key, out var hex) && !string.IsNullOrWhiteSpace(hex)
            ? hex
            : AutoTagColor(tag);
    }

    public bool HasCustomTagColor(string tag) => Store.TagColors.ContainsKey(TagColorKey(tag));

    // Set (or clear, when hex is null/blank) a tag's color override; clearing returns it to auto.
    public async Task SetTagColorAsync(string tag, string? hex)
    {
        var key = TagColorKey(tag);
        if (key.Length == 0) return;
        if (string.IsNullOrWhiteSpace(hex)) Store.TagColors.Remove(key);
        else Store.TagColors[key] = hex.Trim();
        await SaveAsync();
        ReapplyList();
    }

    // Generic add/remove against either tag store (ObservableCollection for chats, List for collections).
    private static bool AddTagTo(ICollection<string> store, string tag, bool reserved)
    {
        var t = NormalizeTag(tag);
        if (t.Length == 0 || (reserved && IsReservedTag(t))) return false;
        if (store.Any(x => string.Equals(x, t, StringComparison.OrdinalIgnoreCase))) return false;
        store.Add(t);
        return true;
    }

    private static bool RemoveTagFrom(ICollection<string> store, string tag)
    {
        var match = store.FirstOrDefault(x => string.Equals(x, (tag ?? "").Trim(), StringComparison.OrdinalIgnoreCase));
        if (match is null) return false;
        store.Remove(match);
        return true;
    }

    public AiProviderSettings EnsureAiProvider(string name, string baseUrl, string model)
    {
        var id = Slug(name);
        if (!Store.Settings.AiProviders.Any(provider => provider.Id == id))
        {
            Store.Settings.AiProviders.Add(new AiProviderSettings
            {
                Id = id,
                Name = name,
                BaseUrl = baseUrl,
                Model = model,
                Models = string.IsNullOrWhiteSpace(model) ? new List<string>() : new List<string> { model },
                Kind = "openai-compatible",
                Enabled = true
            });
        }
        Store.Settings.ActiveAiProviderId = id;
        return Store.Settings.AiProviders.First(provider => provider.Id == id);
    }

    public AiProviderSettings? ActiveAiProvider()
    {
        return Store.Settings.AiProviders.FirstOrDefault(provider => provider.Id == Store.Settings.ActiveAiProviderId)
               ?? Store.Settings.AiProviders.FirstOrDefault();
    }

    public IReadOnlyList<ArchiveSearchHit> RetrieveForQuestion(string question, int limit = 10)
    {
        return DeepSearch(question, limit);
    }

    public string CopyPayload(
        ArchiveSession session,
        string mode,
        string? launchModeOverride = null)
    {
        // "command" is assembled from metadata alone (tool, id, workspace, launch mode) — the same facts
        // "path" needs — so it must not pay the lazy transcript load the other modes do. It is the most
        // used copy option, and a cold chat paid a full parse for it: measured 2085ms and 3419ms against
        // 103ms on a chat whose content happened to be resident.
        if (mode is not ("path" or "paths" or "command")) EnsureContent(session); // restore/code/resume need content (lazy)
        return BuildCopyPayload(session, mode, launchModeOverride);
    }

    public async Task<string> CopyPayloadAsync(
        ArchiveSession session,
        string mode,
        CancellationToken cancellationToken = default,
        string? launchModeOverride = null)
    {
        // "command" needs no transcript content — see CopyPayload. Without it here the web's most used
        // copy option lazy-loads the whole chat on a cold open (measured 2.1s and 3.4s).
        if (mode is "path" or "paths" or "command")
            return BuildCopyPayload(session, mode, launchModeOverride);

        var gate = _contentLoadGates.GetValue(session, static _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!session.ContentLoaded)
                await LoadContentCoreAsync(session).ConfigureAwait(false);
            return BuildCopyPayload(session, mode, launchModeOverride);
        }
        finally
        {
            gate.Release();
        }
    }

    private string BuildCopyPayload(
        ArchiveSession session,
        string mode,
        string? launchModeOverride = null)
    {
        return mode switch
        {
            "code" => session.CodeBlocks.Count == 0
                ? "No code blocks found."
                : string.Join("\n\n", session.CodeBlocks.Select(block => $"```{block.Language}\n{block.Code}\n```")),
            "path" => session.SourcePath,
            "paths" => $"Chat source: {session.SourcePath}\nWorkspace: {session.Workspace}",
            "restore" => BuildRestorePacket(session),
            "command" => ResumeCommandText(session, launchModeOverride),   // the actual CLI resume command (codex resume <id> / claude --resume <id>)
            _ => ResumePrompt(session)
        };
    }

    // The actual CLI resume command for a chat — `codex resume <id>` / `claude --resume <id>` (with any
    // configured launch args). What you paste into a terminal to bring the exact chat back.
    public string ResumeCommandText(ArchiveSession session, string? launchModeOverride = null)
    {
        var cmd = BuildMultiplexCommand(session, launchModeOverride: launchModeOverride);
        if (!string.IsNullOrWhiteSpace(cmd)) return cmd;
        var launch = BuildResumeLaunch(session, launchModeOverride: launchModeOverride);
        return string.IsNullOrWhiteSpace(launch.DisplayCommand)
            ? "No resume command for this chat (shell-only, or its session id couldn't be resolved)."
            : launch.DisplayCommand;
    }

    public string RestorePacket(ArchiveSession session)
    {
        EnsureContent(session);
        return BuildRestorePacket(session);
    }

    public Task<string> RestorePacketAsync(
        ArchiveSession session,
        CancellationToken cancellationToken = default) =>
        CopyPayloadAsync(session, "restore", cancellationToken);

    private string BuildRestorePacket(ArchiveSession session)
    {
        var firstUser = session.Messages.FirstOrDefault(m => m.Role == "user")?.Text ?? session.Title;
        return string.Join("\n\n", new[]
        {
            $"# Restore Packet: {session.DisplayTitle}",
            $"## Goal summary\n{firstUser}",
            $"## Current state\nLast archived activity: {session.UpdatedAt}",
            $"## Important paths\nChat source: {session.SourcePath}\nWorkspace: {session.Workspace}",
            $"## Code blocks\n{BuildCopyPayload(session, "code")}",
            "## Suggested first prompt\nContinue from this restore packet. Treat source paths as read-only and recover the relevant code, decisions, and next actions."
        });
    }

    // Index one folder as Codex rollouts (kept for callers/tests that target a single codex root).
    public async Task<int> IndexRootAsync(string rootPath, IProgress<string>? progress = null, bool refreshList = true)
    {
        if (!Directory.Exists(rootPath))
        {
            progress?.Report("Root does not exist.");
            return 0;
        }
        // Auto-detect per file so a root holding Claude transcripts (or a mix) is routed correctly
        // instead of being force-parsed as Codex — otherwise a Claude .jsonl yields zero messages and
        // is mis-tagged tool=codex (which then breaks ParseFullAsync / the brain source layer).
        var (parsed, stamps) = await ParseSourceAsync(new SessionSource { Tool = "auto", Root = rootPath },
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase), progress);
        return await MergeScanAsync(new DiskScan(parsed, new List<ArchiveSession>()) { Stamps = stamps }, refreshList);
    }

    // Default on-disk stores. Codex rollouts and Claude transcripts both land under the home dir.
    public static string DefaultCodexSessionsRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex", "sessions");
    public static string DefaultClaudeSessionsRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects");

    // The account manager keeps complete Codex homes here. Every account has its own credentials,
    // configuration, and sessions folder, so all homes must be scanned even when only one is active.
    public static string CodexAccountsRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex-accounts");

    private string EffectiveCodexAccountsRoot => _codexAccountsRootOverride ?? CodexAccountsRoot;

    public static List<SessionSource> DefaultSources() => new()
    {
        new SessionSource { Tool = "codex", Root = DefaultCodexSessionsRoot },
        new SessionSource { Tool = "claude", Root = DefaultClaudeSessionsRoot },
    };

    // Returns the owning CODEX_HOME only for a transcript inside
    // <accountsRoot>/<account>/sessions. Prefix checks stop at directory boundaries so sibling names
    // such as "sessions-backup" cannot be mistaken for the account's live transcript store.
    public bool TryGetCodexAccountHome(string? sourcePath, out string accountHome) =>
        TryGetCodexAccountHome(sourcePath, EffectiveCodexAccountsRoot, out accountHome);

    public static bool TryGetCodexAccountHome(string? sourcePath, string? accountsRoot, out string accountHome)
    {
        accountHome = "";
        if (string.IsNullOrWhiteSpace(sourcePath) || string.IsNullOrWhiteSpace(accountsRoot)) return false;

        var pathComparison = OperatingSystem.IsWindows()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        try
        {
            var fullSource = Path.GetFullPath(sourcePath);
            var fullAccountsRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(accountsRoot));
            if (fullAccountsRoot.Length == 0) return false;

            var relative = Path.GetRelativePath(fullAccountsRoot, fullSource);
            if (Path.IsPathRooted(relative)
                || relative.Equals("..", StringComparison.Ordinal)
                || relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                return false;

            var segments = relative.Split(
                new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar },
                StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length < 3 || !segments[1].Equals("sessions", pathComparison)) return false;

            accountHome = Path.Combine(fullAccountsRoot, segments[0]);
            return true;
        }
        catch (Exception ex) when (ex is ArgumentException or IOException or NotSupportedException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private List<SessionSource> CodexAccountSources()
    {
        var sources = new List<SessionSource>();
        try
        {
            var accountsRoot = EffectiveCodexAccountsRoot;
            if (!Directory.Exists(accountsRoot)) return sources;
            foreach (var accountHome in Directory.EnumerateDirectories(accountsRoot))
            {
                var sessionsRoot = Path.Combine(accountHome, "sessions");
                if (Directory.Exists(sessionsRoot))
                    sources.Add(new SessionSource { Tool = "codex", Root = sessionsRoot });
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // An unreadable account root contributes no sources this scan; other configured roots remain usable.
        }
        return sources;
    }

    // Explicit source overrides are an isolation boundary for tests and fixture profiles. Normal profiles
    // combine configured/default roots with account homes discovered live on each scan, without mutating
    // persisted settings and without returning duplicate roots.
    public IReadOnlyList<SessionSource> EffectiveSources()
    {
        if (_sourceOverride is not null) return _sourceOverride;

        // Restricted/isolated mode scans ONLY the explicit constructor roots: persisted user sources and
        // live account-home discovery are both ambient and must never widen an isolated consumer's surface.
        if (_restrictTranscriptSources)
        {
            var restricted = new List<SessionSource>
            {
                new() { Tool = "codex", Root = _codexSessionsRoot },
                new() { Tool = "claude", Root = _claudeSessionsRoot },
            };
            foreach (var source in restricted)
                for (var directory = new DirectoryInfo(source.Root); directory is not null; directory = directory.Parent)
                    if (directory.Exists && (directory.Attributes & FileAttributes.ReparsePoint) != 0)
                        throw new InvalidOperationException("Restricted transcript roots cannot traverse reparse points.");
            return restricted;
        }

        var configured = Store.Settings.Sources.Count > 0
            ? Store.Settings.Sources
            : DefaultSources();
        var sources = configured
            .Select(source => new SessionSource { Tool = source.Tool, Root = source.Root, Enabled = source.Enabled })
            .ToList();
        var seen = new HashSet<string>(
            sources.Select(source => source.Root),
            OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (var accountSource in CodexAccountSources())
            if (seen.Add(accountSource.Root)) sources.Add(accountSource);
        return sources;
    }

    // Resurface everything in one call (tests + simple callers). UI callers split this across
    // threads: ScanDiskAsync on a worker (no shared state) then MergeScanAsync on the UI thread.
    public async Task<int> SyncFromDiskAsync(IProgress<string>? progress = null, bool refreshList = true, CancellationToken cancellationToken = default)
    {
        var scan = await ScanDiskAsync(progress, cancellationToken);
        cancellationToken.ThrowIfCancellationRequested();
        return await MergeScanAsync(scan, refreshList, cancellationToken);
    }

    // OFF-THREAD SAFE: reads files only and returns parsed/changed sessions + current file stamps.
    // Iterates every configured source (codex + claude), skips files whose stamp is unchanged
    // (incremental), and routes parsing by the source's tool. Touches no shared mutable state.
    public async Task<DiskScan> ScanDiskAsync(IProgress<string>? progress = null, CancellationToken cancellationToken = default)
    {
        var scanWatch = System.Diagnostics.Stopwatch.StartNew();
        var bytesAtScanStart = PerfCounters.Snapshot()["transcriptBytesRead"];
        var sources = EffectiveSources()
            .Select(source => new SessionSource { Tool = source.Tool, Root = source.Root, Enabled = source.Enabled })
            .ToList();
        var bundledAbsorbed = Store.Settings.BundledHistoryAbsorbed;
        var fullRescan = Store.Settings.IndexVersion != CurrentIndexVersion;
        var known = fullRescan
            ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            : new Dictionary<string, string>(Store.FileStamps, StringComparer.OrdinalIgnoreCase);
        var bundled = (_restrictTranscriptSources || bundledAbsorbed)
            ? new List<ArchiveSession>()
            : LoadBundledHistory(progress);
        var disk = new List<ArchiveSession>();
        var stamps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var anyRoot = false;
        foreach (var src in sources)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!src.Enabled || string.IsNullOrWhiteSpace(src.Root) || !Directory.Exists(src.Root)) continue;
            anyRoot = true;
            var (parsed, srcStamps) = await ParseSourceAsync(src, known, progress, cancellationToken);
            disk.AddRange(parsed);
            foreach (var kv in srcStamps) stamps[kv.Key] = kv.Value;
        }
        if (!anyRoot) progress?.Report("No session folders found.");
        var bytesRead = PerfCounters.Snapshot()["transcriptBytesRead"] - bytesAtScanStart;
        PerfCounters.Trace?.Invoke(
            $"scan files={disk.Count} bundled={bundled.Count} fullRescan={fullRescan}"
            + $" transcriptMB={bytesRead / 1048576.0:F0} ms={scanWatch.ElapsedMilliseconds}");
        return new DiskScan(disk, bundled) { Stamps = stamps, FullRescan = fullRescan };
    }

    // OFF-THREAD SAFE: the same scan as ScanDiskAsync, but over an explicit set of paths the watcher
    // reported instead of a walk of every source tree. It applies the identical stamp skip, sidechain
    // exclusion and incomplete-tail rule, so an unchanged or half-written file behaves exactly as it
    // would in a full walk; only the enumeration is skipped. Callers must treat the result as a PARTIAL
    // view: it carries no bundled history and no stamps for files it did not look at, and the merge
    // already merges stamps rather than replacing them, so untouched files keep their entries.
    public async Task<DiskScan> ScanPathsAsync(IReadOnlyCollection<string> paths, CancellationToken cancellationToken = default)
    {
        var scanWatch = System.Diagnostics.Stopwatch.StartNew();
        var bytesAtScanStart = PerfCounters.Snapshot()["transcriptBytesRead"];
        var sources = EffectiveSources()
            .Select(source => new SessionSource { Tool = source.Tool, Root = source.Root, Enabled = source.Enabled })
            .ToList();
        var fullRescan = Store.Settings.IndexVersion != CurrentIndexVersion;
        var known = fullRescan
            ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            : new Dictionary<string, string>(Store.FileStamps, StringComparer.OrdinalIgnoreCase);
        var disk = new List<ArchiveSession>();
        var stamps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var scanned = 0;
        var changedPaths = paths.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        foreach (var path in changedPaths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var src = SourceForPath(sources, path);
            if (src is null) continue;   // not under any configured root: not ours to index
            FileInfo file;
            try { file = new FileInfo(path); } catch { continue; }
            if (!file.Exists) continue;  // a delete: the full walk drops it the same way (stamp carried out of the set only by a rescan)
            scanned++;
            try
            {
                var stamp = file.LastWriteTimeUtc.Ticks + ":" + file.Length;
                if (src.Tool == "claude" && (file.Name == "journal.jsonl"
                    || file.FullName.Contains("\\subagents\\", StringComparison.OrdinalIgnoreCase)))
                {
                    stamps[file.FullName] = stamp;
                    continue;
                }
                if (known.TryGetValue(file.FullName, out var old) && old == stamp)
                {
                    stamps[file.FullName] = stamp; // unchanged between the event and the scan
                    continue;
                }
                var session = await ParseSessionAsync(file.FullName, src.Tool);
                var complete = session is null || FinalRecordIsComplete(file.FullName);
                if (session is not null)
                {
                    ReleaseIndexedContent(session);
                    disk.Add(session);
                }
                if (complete) stamps[file.FullName] = stamp;
                // An incomplete tail is deliberately NOT stamped, exactly as in the full walk: the file is
                // mid-append, so the next event on it retries rather than freezing a half turn.
            }
            catch (Exception ex)
            {
                PerfCounters.Trace?.Invoke($"scan path skipped {Path.GetFileName(path)}: {ex.Message}");
            }
        }
        var bytesRead = PerfCounters.Snapshot()["transcriptBytesRead"] - bytesAtScanStart;
        PerfCounters.Trace?.Invoke(
            $"scan paths={paths.Count} scanned={scanned} parsed={disk.Count}"
            + $" transcriptMB={bytesRead / 1048576.0:F0} ms={scanWatch.ElapsedMilliseconds}");
        return new DiskScan(disk, new List<ArchiveSession>())
        {
            Stamps = stamps,
            FullRescan = fullRescan,
            ChangedPaths = changedPaths,
        };
    }

    // Longest-root match, so a nested source (an account sessions dir inside the codex home) wins over
    // its parent and the file is parsed with the tool that owns it.
    private static SessionSource? SourceForPath(IReadOnlyList<SessionSource> sources, string path)
    {
        SessionSource? best = null;
        var bestLength = -1;
        foreach (var source in sources)
        {
            if (!source.Enabled || string.IsNullOrWhiteSpace(source.Root)) continue;
            var root = source.Root.TrimEnd('\\', '/');
            if (root.Length == 0 || path.Length <= root.Length || bestLength >= root.Length) continue;
            if (path[root.Length] is not ('\\' or '/')) continue;
            if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;
            best = source;
            bestLength = root.Length;
        }
        return best;
    }

    // Enumerate one source, skip unchanged files (incremental), parse the rest by tool.
    private async Task<(List<ArchiveSession> Parsed, Dictionary<string, string> Stamps)> ParseSourceAsync(
        SessionSource src, IReadOnlyDictionary<string, string> known, IProgress<string>? progress,
        CancellationToken cancellationToken = default)
    {
        var files = new List<(FileInfo File, DateTime LastWriteUtc)>();
        try
        {
            foreach (var path in Directory.EnumerateFiles(src.Root, "*.jsonl", TranscriptEnumerationOptions()))
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    var file = new FileInfo(path);
                    files.Add((file, file.LastWriteTimeUtc));
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    progress?.Report($"Skipped {Path.GetFileName(path)}: {ex.Message}");
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            progress?.Report($"Skipped source {src.Root}: {ex.Message}");
        }
        var newestFiles = files
            .OrderByDescending(entry => entry.LastWriteUtc)
            .ToList();
        var parsed = new List<ArchiveSession>();
        var stamps = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        long unchanged = 0;
        foreach (var entry in newestFiles)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var file = entry.File;
            try
            {
                var stamp = file.LastWriteTimeUtc.Ticks + ":" + file.Length;

                // Claude workflow/subagent journals collide on the filename "journal" and aren't chats.
                // Stamp them (so they're "scanned" -> any old orphan entry prunes + we skip them next
                // time) but don't parse them into a session.
                if (src.Tool == "claude" && (file.Name == "journal.jsonl"
                    || file.FullName.Contains("\\subagents\\", StringComparison.OrdinalIgnoreCase)))
                {
                    stamps[file.FullName] = stamp;
                    continue;
                }

                if (known.TryGetValue(file.FullName, out var old) && old == stamp)
                {
                    stamps[file.FullName] = stamp; // unchanged: carry the stamp forward, skip the parse
                    unchanged++;
                    continue;
                }

                var fileWatch = System.Diagnostics.Stopwatch.StartNew();
                var heapBefore = GC.GetTotalMemory(false);
                var session = await ParseSessionAsync(file.FullName, src.Tool);
                var parseMs = fileWatch.ElapsedMilliseconds;
                var complete = session is null || FinalRecordIsComplete(file.FullName); // valid JSON is enough for non-message records; message records require their text field.
                if (session is not null)
                {
                    ReleaseIndexedContent(session);
                    parsed.Add(session);
                }
                if (complete)
                    stamps[file.FullName] = stamp; // an incomplete transcript must be retried on the next scan
                else
                    progress?.Report($"Deferred {file.Name}: incomplete transcript");
                // Only files big enough to matter are traced; a small chat's parse is not interesting and
                // the trace itself is not free.
                if (file.Length >= 1_000_000)
                    PerfCounters.Trace?.Invoke(
                        $"parse {file.Name} size={file.Length} parseMs={parseMs} verifyMs={fileWatch.ElapsedMilliseconds - parseMs}"
                        + $" heapDeltaMB={(GC.GetTotalMemory(false) - heapBefore) / 1048576.0:F1} heapNowMB={GC.GetTotalMemory(false) / 1048576.0:F0}");
            }
            catch (Exception ex)
            {
                // Do NOT stamp a failed parse, so a transient/locked read is retried next scan.
                progress?.Report($"Skipped {file.Name}: {ex.Message}");
            }
        }
        progress?.Report($"{src.Tool}: {parsed.Count} new/changed of {newestFiles.Count}");
        PerfCounters.Trace?.Invoke(
            $"source {src.Tool} {src.Root} files={newestFiles.Count} unchanged={unchanged} parsed={parsed.Count}");
        return (parsed, stamps);
    }

    // Whether the FINAL record of a transcript is complete, so an in-progress rollout is retried on the
    // next scan rather than stamped forever from a half-written turn. Only the tail can answer this: the
    // previous implementation drained the whole enumeration for its last element, which re-read every byte
    // of a live transcript (hundreds of MB here) on each scan purely to examine its own last line.
    private bool FinalRecordIsComplete(string path)
    {
        try
        {
            // The parse that just ran may already hold the file's tail in memory (the capped-transcript
            // path reads and caches it). When that cached window ends exactly at the file's current
            // length, the final record can be judged from bytes already counted against the read budget,
            // with no second read at all.
            if (_tailWindowCache.TryGetValue(path, out var cached)
                && cached.Window.Length > 0
                && cached.EndOffset == new FileInfo(path).Length)
            {
                var cachedLast = LastNonEmptyLine(Encoding.UTF8.GetString(cached.Window));
                return cachedLast is null || IsCompleteJsonRecord(cachedLast);
            }

            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var length = fs.Length;
            var window = (int)Math.Min(length, FinalRecordProbeBytes);
            if (window <= 0) return true;
            var offset = length - window;
            fs.Seek(offset, SeekOrigin.Begin);
            var buf = new byte[window];
            var read = fs.Read(buf, 0, window);
            PerfCounters.TranscriptBytesRead(read);
            var text = Encoding.UTF8.GetString(buf, 0, read);

            var lastNewline = text.LastIndexOf('\n');
            if (lastNewline < 0)
            {
                // The file is shorter than the window and holds a single line: nothing was truncated, so
                // it is the final record outright.
                return IsCompleteJsonRecord(text.Trim());
            }

            var tail = text[(lastNewline + 1)..].Trim();
            if (tail.Length == 0)
            {
                // The file ends on a newline; the record is the line before it.
                var prior = text[..lastNewline];
                var priorNewline = prior.LastIndexOf('\n');
                tail = (priorNewline < 0 ? prior : prior[(priorNewline + 1)..]).Trim();
            }

            // A line at or past the reader's cap is dropped by the streaming reader and the previous line is
            // tested instead; a window this size cannot rule out truncation of such a line, so defer to the
            // streaming read rather than guess.
            if (tail.Length >= MaxLineChars || (offset > 0 && tail.Length >= window)) return FinalRecordIsCompleteSlow(path);
            return IsCompleteJsonRecord(tail);
        }
        catch { return false; }
    }

    private static bool FinalRecordIsCompleteSlow(string path)
    {
        try
        {
            var last = LastNonEmptyLineBounded(path, FinalRecordSlowBudgetBytes);
            return last is null || IsCompleteJsonRecord(last);
        }
        catch { return false; }
    }

    // The last non-whitespace line of a block of text. The text is expected to end at the file's end, so
    // only its first line can be a fragment; every line from the second onward is whole.
    private static string? LastNonEmptyLine(string text)
    {
        var end = text.Length;
        while (end > 0)
        {
            var nl = text.LastIndexOf('\n', end - 1);
            if (nl < 0)
            {
                var head = text[..end].Trim();
                return head.Length == 0 ? null : head;
            }
            var trimmed = text[(nl + 1)..end].Trim();
            if (trimmed.Length > 0) return trimmed;
            end = nl;
        }
        return null;
    }

    // The last non-whitespace line of a file, read backward within a bounded budget so a live transcript
    // is never drained just to inspect its own final line. Returns null when the file holds no non-empty
    // line, or when the final line alone runs past the budget (an oversized record the streaming reader
    // drops anyway), in which case there is nothing testable at the tail.
    private static string? LastNonEmptyLineBounded(string path, int budgetBytes)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var length = fs.Length;
        if (length == 0) return null;
        var budget = (int)Math.Min(length, budgetBytes);
        var start = length - budget;
        var buf = new byte[budget];
        fs.Seek(start, SeekOrigin.Begin);
        var read = 0;
        while (read < budget)
        {
            var n = fs.Read(buf, read, budget - read);
            if (n <= 0) break;
            read += n;
        }
        PerfCounters.TranscriptBytesRead(read);
        if (read == 0) return null;
        var text = Encoding.UTF8.GetString(buf, 0, read);
        var end = text.Length;
        while (end > 0)
        {
            var nl = text.LastIndexOf('\n', end - 1);
            if (nl < 0)
            {
                // No newline in the window. Only a window that reached the file's start can test its
                // leading line; a window that began mid-line holds a fragment whose true end is unknown.
                if (start > 0) return null;
                var head = text[..end].Trim();
                return head.Length == 0 ? null : head;
            }
            var trimmed = text[(nl + 1)..end].Trim();
            if (trimmed.Length > 0) return trimmed;
            end = nl;
        }
        return null;
    }

    private static bool IsValidJsonRecord(string line)
    {
        try { using var doc = JsonDocument.Parse(line); return doc.RootElement.ValueKind == JsonValueKind.Object; }
        catch { return false; }
    }

    private static bool IsCompleteJsonRecord(string line)
    {
        if (!IsValidJsonRecord(line)) return false;
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (!root.TryGetProperty("type", out var type)) return true;
            if (type.GetString() is not ("event_msg" or "response_item" or "assistant" or "user")) return true;
            if (!root.TryGetProperty("payload", out var payload)
                || payload.ValueKind != JsonValueKind.Object
                || !payload.TryGetProperty("type", out var payloadType)) return true;
            if (payloadType.GetString() is not ("user_message" or "agent_message")) return true;
            return payload.TryGetProperty("message", out var message)
                && message.ValueKind == JsonValueKind.String;
        }
        catch (JsonException) { return false; }
    }


    private static void ReleaseIndexedContent(ArchiveSession session)
    {
        session.Messages = new ObservableCollection<ArchiveMessage>();
        session.CodeBlocks = new ObservableCollection<CodeBlock>();
        session.ContentLoaded = false;
    }

    internal static EnumerationOptions TranscriptEnumerationOptions() => new()
    {
        RecurseSubdirectories = true,
        IgnoreInaccessible = true,
        ReturnSpecialDirectories = false,
        AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint,
    };

    // Route by tool; auto-detect when a source's tool is unknown.
    private async Task<ArchiveSession?> ParseSessionAsync(string path, string tool)
    {
        var resolved = string.IsNullOrWhiteSpace(tool) || tool == "auto" ? DetectTool(path) : tool;
        return resolved == "claude" ? await ParseClaudeSessionAsync(path) : await ParseJsonlAsync(path);
    }

    // The shared, FULL-history result of parsing one transcript, BEFORE the recent-message window is
    // applied. The normal indexing path (ParseJsonlAsync/ParseClaudeSessionAsync) wraps this and trims
    // to the window; the brain wants the untrimmed list for stable anchoring. ONE source of truth for
    // message extraction — a drift-guard test asserts the windowed tail equals this list's tail.
    private sealed record ParsedTranscript(
        ObservableCollection<ArchiveMessage> Messages,
        ObservableCollection<CodeBlock> CodeBlocks,
        string Id, string Title, string Created, string Updated,
        string Cwd, HashSet<string> Aliases, int Total, string Tool,
        // The first user prompt, captured from the transcript HEAD before any tail swap — so a huge chat
        // whose reader window shows only recent turns still reports the correct opening prompt / count.
        string FirstUser = "");

    // Brain source layer: re-parse a session's raw transcript WITHOUT the 600-message window, yielding
    // the full ordered message list with a stable per-message Index (0-based over the whole transcript)
    // — the basis for source blocks and anchors. Reuses the exact same extraction core as indexing.
    public async Task<IReadOnlyList<FullMessage>> ParseFullAsync(ArchiveSession session)
    {
        if (session is null || string.IsNullOrWhiteSpace(session.SourcePath) || !File.Exists(session.SourcePath))
            return Array.Empty<FullMessage>();
        var tool = string.IsNullOrWhiteSpace(session.Tool) || session.Tool == "auto"
            ? DetectTool(session.SourcePath) : session.Tool;
        var core = tool == "claude"
            ? await ParseClaudeCoreAsync(session.SourcePath)
            : await ParseCodexCoreAsync(session.SourcePath);
        if (core is null) return Array.Empty<FullMessage>();
        var list = new List<FullMessage>(core.Messages.Count);
        for (var i = 0; i < core.Messages.Count; i++)
        {
            var m = core.Messages[i];
            list.Add(new FullMessage(i, m.Role, m.Text, m.Timestamp, m.EffectiveKind == "tool" ? m.ToolName : null));
        }
        return list;
    }

    // The FULL transcript as reader messages (no 600-message window). The reader uses this for the
    // "your messages" / "agent only" toggles, so a long agent run whose recent window has no user prompt
    // still shows every user message instead of "No messages of this kind" (the old window-only bug).
    public async Task<List<ArchiveMessage>> FullReaderMessagesAsync(ArchiveSession session)
    {
        var full = await ParseFullAsync(session);
        return full.Select(m => new ArchiveMessage
        {
            Role = m.Role,
            Text = m.Text,
            Timestamp = m.Timestamp,
            Kind = string.IsNullOrEmpty(m.ToolName) ? "" : "tool",
            ToolName = m.ToolName ?? "",
        }).ToList();
    }

    // Role-filtered local views scan the whole transcript; "all" captures both roles in file order
    // for remote transfer and propagates I/O failures instead of publishing a partial successful read.
    public async Task<List<ArchiveMessage>> ExtractReaderMessagesAsync(ArchiveSession session, string kind,
        CancellationToken cancellationToken = default)
    {
        var allRoles = string.Equals(kind, "all", StringComparison.OrdinalIgnoreCase);
        var wantUser = string.Equals(kind, "user", StringComparison.OrdinalIgnoreCase);
        var isClaude = string.Equals(session.Tool, "claude", StringComparison.OrdinalIgnoreCase);
        var list = new List<ArchiveMessage>();
        var path = session.SourcePath;
        if (string.IsNullOrEmpty(path) || !File.Exists(path)) return list;
        await Task.Run(() =>
        {
            try
            {
                long lineOrdinal = -1;
                foreach (var line in SafeReadLines(path, captureOpeningLength: allRoles))
                {
                    lineOrdinal++;
                    cancellationToken.ThrowIfCancellationRequested();
                    if (line.Length < 8 || line.Length > MaxLineChars) continue;
                    try
                    {
                        using var doc = JsonDocument.Parse(line);
                        var root = doc.RootElement;
                        var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                        string? text = null;
                        bool isUser;
                        bool isCompactSummary = false;
                        if (isClaude)
                        {
                            var type = root.TryGetProperty("type", out var tp) ? tp.GetString() : null;
                            // A compaction boundary is a real source event (type=system, subtype=compact_boundary);
                            // carry it as its own kind instead of letting clients infer it from text alone.
                            if (type == "system" && allRoles && root.TryGetProperty("subtype", out var subtype)
                                && subtype.GetString() == "compact_boundary")
                            {
                                var boundary = root.TryGetProperty("content", out var bc)
                                    && bc.ValueKind == JsonValueKind.String ? bc.GetString() ?? "" : "";
                                if (string.IsNullOrWhiteSpace(boundary)) boundary = "Conversation compacted";
                                list.Add(new ArchiveMessage
                                {
                                    Role = "system", Kind = "compaction_boundary", Text = boundary,
                                    Timestamp = timestamp, Ordinal = lineOrdinal,
                                });
                                continue;
                            }
                            if (type != "user" && type != "assistant") continue;
                            isUser = type == "user";
                            if (!allRoles && isUser != wantUser) continue;
                            if (!root.TryGetProperty("message", out var msg)) continue;
                            isCompactSummary = isUser && root.TryGetProperty("isCompactSummary", out var cs)
                                && cs.ValueKind == JsonValueKind.True;
                            if (isUser && !isCompactSummary)
                            {
                                if (line.Contains("\"tool_result\"", StringComparison.Ordinal)) continue;   // tool results are role=user but not prompts
                                if (!ClaudeContentIsRealText(msg)) continue;
                            }
                            text = ClaudeMessageText(msg);
                        }
                        else
                        {
                            if (!root.TryGetProperty("payload", out var payload)) continue;
                            var rtype = root.TryGetProperty("type", out var rtp) ? rtp.GetString() : null;
                            if (rtype == "compacted")
                            {
                                if (!allRoles) continue;
                                var summary = Field(payload, "message");
                                if (!string.IsNullOrWhiteSpace(summary))
                                    list.Add(new ArchiveMessage
                                    {
                                        Role = "user", Kind = "compaction_summary", Text = summary,
                                        Timestamp = timestamp, Ordinal = lineOrdinal,
                                    });
                                continue;
                            }
                            if (rtype != "event_msg") continue;
                            var pt = payload.TryGetProperty("type", out var ptp) ? ptp.GetString() : null;
                            if (pt == "context_compacted")
                            {
                                if (!allRoles) continue;
                                var boundaryText = Field(payload, "message");
                                if (string.IsNullOrWhiteSpace(boundaryText)) boundaryText = "Conversation compacted";
                                list.Add(new ArchiveMessage
                                {
                                    Role = "system", Kind = "compaction_boundary", Text = boundaryText,
                                    Timestamp = timestamp, Ordinal = lineOrdinal,
                                });
                                continue;
                            }
                            if (pt != "user_message" && pt != "agent_message") continue;
                            isUser = pt == "user_message";
                            if (!allRoles && isUser != wantUser) continue;
                            text = Field(payload, "message");
                        }
                        if (!string.IsNullOrWhiteSpace(text))
                            list.Add(new ArchiveMessage
                            {
                                Role = isUser ? "user" : "assistant",
                                Kind = isCompactSummary ? "compaction_summary" : (isUser ? "user" : "assistant"),
                                Text = text!, Timestamp = timestamp, Ordinal = lineOrdinal,
                            });
                    }
                    catch (JsonException) { }
                    catch (InvalidOperationException) { }
                }
            }
            catch (Exception ex) when (!allRoles && ex is not OperationCanceledException) { }
        }, cancellationToken);
        return list;
    }

    private static string ClaudeMessageText(JsonElement msg)
    {
        if (!msg.TryGetProperty("content", out var c)) return "";
        if (c.ValueKind == JsonValueKind.String) return c.GetString() ?? "";
        if (c.ValueKind == JsonValueKind.Array)
        {
            var sb = new StringBuilder();
            foreach (var item in c.EnumerateArray())
                if (item.ValueKind == JsonValueKind.Object && item.TryGetProperty("type", out var it) && it.GetString() == "text"
                    && item.TryGetProperty("text", out var tx)) sb.AppendLine(tx.GetString());
            return sb.ToString().Trim();
        }
        return "";
    }

    // Brain "open source span": the messages of a transcript in the inclusive index range a card's
    // anchor points at (optionally with N messages of context on each side). Indices are over the FULL
    // history, matching the anchors SourceBlocker produced. Clamped, so a stale anchor never throws.
    public async Task<IReadOnlyList<FullMessage>> ParseFullRangeAsync(ArchiveSession session, int startIndex, int endIndex, int context = 0)
    {
        var full = await ParseFullAsync(session);
        if (full.Count == 0) return full;
        var lo = Math.Max(0, Math.Min(startIndex, endIndex) - Math.Max(0, context));
        var hi = Math.Min(full.Count - 1, Math.Max(startIndex, endIndex) + Math.Max(0, context));
        var slice = new List<FullMessage>(Math.Max(0, hi - lo + 1));
        for (var i = lo; i <= hi; i++) slice.Add(full[i]);
        return slice;
    }

    // Peek the first useful line: claude transcripts carry a sessionId; codex rollouts carry a payload.
    private static string DetectTool(string path)
    {
        try
        {
            foreach (var line in SafeReadLines(path))   // shared read: never block a live agent's append
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                if (line.Contains("\"sessionId\"")) return "claude";
                if (line.Contains("\"payload\"") || line.Contains("session_meta")) return "codex";
                break;
            }
        }
        catch { }
        return "codex";
    }

    // UI-THREAD: merge scanned sessions into the store. Disk content always refreshes a session,
    // but app-owned organization (custom title, pin, archive, review, star, user tags) is preserved
    // so a re-sync never wipes how you've filed your chats. Bundled history only fills genuine gaps.
    // The always-on server and the desktop app share one store, so the save at the end of a merge
    // can lose the generation race to another process's write (the exact failure the sync button
    // surfaced as "Sync failed — see log"). The scan itself stays valid regardless of who wrote:
    // adopt the other writer's store (LoadAsync) and re-merge the same scan onto it — the merge
    // reads app-owned fields from the CURRENT store, so re-running it against the fresh one is the
    // designed operation, same recovery idiom as the small ops above. Bounded: three writers
    // interleaving that fast means something is genuinely wrong, and the conflict should surface.
    public async Task<int> MergeScanAsync(
        DiskScan scan,
        bool refreshList = true,
        CancellationToken cancellationToken = default,
        bool buildSearchIndex = true,
        bool deferSave = false)
    {
        for (var attempt = 0; ; attempt++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try { return await MergeScanOnceAsync(scan, refreshList, cancellationToken, buildSearchIndex, deferSave); }
            catch (StoreGenerationConflictException) when (attempt < 2)
            {
                LastMergeLoadRetries = attempt + 1;
                await LoadAsync(cancellationToken);
            }
        }
    }

    private async Task<int> MergeScanOnceAsync(
        DiskScan scan,
        bool refreshList,
        CancellationToken cancellationToken,
        bool buildSearchIndex,
        bool deferSave)
    {
        cancellationToken.ThrowIfCancellationRequested();
        // Before the no-change short circuit, so a family that moved - a patriarch that left while no
        // transcript changed - is re-read on this beat rather than on the next real scan.
        ReloadLeafFamilies();
        if (!scan.FullRescan && scan.Disk.Count == 0 && scan.Bundled.Count == 0)
        {
            if (refreshList) ReapplyList();
            return 0;
        }
        var imported = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var sourceRekeys = FindSourcePathRekeys(scan.Disk);
        var idsRekeyedFrom = new HashSet<string>(sourceRekeys.Values.Select(s => s.Id), StringComparer.OrdinalIgnoreCase);
        foreach (var incoming in scan.Disk)
        {
            if (sourceRekeys.TryGetValue(incoming.Id, out var existingBySource))
            {
                PreserveAppFields(existingBySource, incoming);
                AddAlias(incoming.Aliases, existingBySource.Id);
                ReassignSessionReferences(existingBySource.Id, incoming.Id);
                if (Store.Sessions.TryGetValue(existingBySource.Id, out var current)
                    && SamePath(current.SourcePath, existingBySource.SourcePath))
                    Store.Sessions.Remove(existingBySource.Id);
            }
            else if (Store.Sessions.TryGetValue(incoming.Id, out var existing)
                     && (!idsRekeyedFrom.Contains(existing.Id) || SamePath(existing.SourcePath, incoming.SourcePath)))
            {
                PreserveAppFields(existing, incoming);
            }
            NormalizeBranchIdentityAliases(incoming);
            Store.Sessions[incoming.Id] = incoming;
            imported.Add(incoming.Id);
        }
        var recovered = 0;
        foreach (var bundled in scan.Bundled)
        {
            if (string.IsNullOrWhiteSpace(bundled.Id) || Store.Sessions.ContainsKey(bundled.Id)) continue;
            Store.Sessions[bundled.Id] = bundled;
            imported.Add(bundled.Id);
            recovered++;
        }
        if (imported.Count > 0)
        {
            RemoveBundledSampleSessions(imported);
            // Read the (slow) sqlite/jsonl titles OFF the UI thread; apply on this (UI) thread so the
            // INotifyPropertyChanged raised by ApplyThreadTitles never fires from a worker. The final
            // RefreshSessions below repaints the list, so we don't refresh here.
            var titleWatch = System.Diagnostics.Stopwatch.StartNew();
            var rowsBefore = ThreadTitleRowsRead;
            // Only the imported ids: a merge must not re-read the whole `threads` table (see
            // LoadSqliteThreadTitles). Title/updated_at changes for a codex thread only accompany an
            // append, and an appended thread is imported here.
            var titles = await Task.Run(() => LoadThreadTitles(imported), cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            var loadTitlesMs = titleWatch.ElapsedMilliseconds;
            ApplyThreadTitles(titles);
            PerfCounters.Trace?.Invoke(
                $"merge titles loadMs={loadTitlesMs} applyMs={titleWatch.ElapsedMilliseconds - loadTitlesMs}"
                + $" count={titles.Count} rows={ThreadTitleRowsRead - rowsBefore}");
        }
        // On a parser-version migration every file was re-parsed: prune sessions whose file WAS
        // scanned but no longer yields that id (old id scheme, or the file is now a skipped sidechain).
        if (scan.FullRescan)
        {
            var scannedPaths = new HashSet<string>(scan.Stamps.Keys, StringComparer.OrdinalIgnoreCase);
            var orphans = Store.Sessions.Values
                .Where(s => scannedPaths.Contains(s.SourcePath) && !imported.Contains(s.Id))
                .Select(s => s.Id)
                .ToList();
            foreach (var id in orphans) Store.Sessions.Remove(id);
        }
        foreach (var kv in scan.Stamps) Store.FileStamps[kv.Key] = kv.Value;
        ReconcilePendingNewChats();   // file freshly-started chats into their target collection (folder-diff identity)
        Store.Settings.BundledHistoryAbsorbed = true;
        if (scan.FullRescan)
        {
            await BackfillUserCountsAsync(cancellationToken);
        }
        Store.Settings.IndexVersion = CurrentIndexVersion;
        RefreshTemplateSnapshotCounts();
        PruneSessionText(Store.Sessions.Values);
        await SaveMergeResultAsync(deferSave, cancellationToken);
        if (refreshList) ReapplyList();
        // A full-walk scan (ChangedPaths null) hands the index a full pass; a dirty-set scan hands it the
        // exact files it looked at, so the index never re-enumerates the tree to follow the watcher.
        if (buildSearchIndex) QueueTranscriptSearchIndexBuild(scan.ChangedPaths, cancellationToken);
        LastMergeSearchIndexQueued = buildSearchIndex && _transcriptSearchIndex is not null;
        return scan.Disk.Count + recovered;
    }

    // Refresh a session's content from disk while keeping the user's organization intact.
    private static void PreserveAppFields(ArchiveSession existing, ArchiveSession incoming)
    {
        // A re-parse hands the store a FRESH instance for a chat that may be open in the reader right now,
        // and a fresh instance has no content (the scan releases it - see ReleaseIndexedContent). The
        // loaded transcript window is the reader's state, not transcript metadata, so carry it across:
        // dropping it empties the model behind the on-screen messages (the render becomes a fossil whose
        // scroll-up paging, which needs ContentLoaded, can never load another page). The live watch and
        // FreshenOpenChatAsync re-parse the OPEN chat in place, so nothing goes stale from this.
        if (existing.ContentLoaded && !incoming.ContentLoaded)
        {
            incoming.Messages = existing.Messages;
            incoming.CodeBlocks = existing.CodeBlocks;
            incoming.ContentLoaded = true;
        }
        incoming.CustomTitle = existing.CustomTitle;
        incoming.Pinned = existing.Pinned;
        incoming.Archived = existing.Archived;
        // Vetted is the other half of the lifecycle tier, and it is app-only - no transcript carries it.
        // Leaving it out here meant a re-parse of a chat silently dropped it back to the general populace
        // (seen live: a vet that reported success was undone by the next sync of the same chat, because
        // appending the chat's own name had made its transcript dirty and so re-parsed it).
        incoming.Vetted = existing.Vetted;
        incoming.Reviewed = existing.Reviewed;
        incoming.Starred = existing.Starred;
        foreach (var alias in existing.Aliases)
        {
            if (!string.Equals(alias, incoming.Id, StringComparison.OrdinalIgnoreCase)) AddAlias(incoming.Aliases, alias);
        }
        foreach (var tag in existing.Tags)
        {
            if (!incoming.Tags.Contains(tag, StringComparer.OrdinalIgnoreCase)) incoming.Tags.Add(tag);
        }
        foreach (var phrase in existing.SpecialPhrases)
        {
            if (!incoming.SpecialPhrases.Contains(phrase, StringComparer.OrdinalIgnoreCase)) incoming.SpecialPhrases.Add(phrase);
        }
        // Branch linkage is app-only metadata (the transcript's forkedFrom marker is a fallback, not the
        // source of truth) — carry it across re-parses so a rescan never orphans a branch from its parent.
        if (string.IsNullOrWhiteSpace(incoming.BranchOfId) && !string.IsNullOrWhiteSpace(existing.BranchOfId))
            incoming.BranchOfId = existing.BranchOfId;
        if (string.IsNullOrWhiteSpace(incoming.FromSnapshotId) && !string.IsNullOrWhiteSpace(existing.FromSnapshotId))
            incoming.FromSnapshotId = existing.FromSnapshotId;
        if (string.IsNullOrWhiteSpace(incoming.BranchedAt) && !string.IsNullOrWhiteSpace(existing.BranchedAt))
            incoming.BranchedAt = existing.BranchedAt;
        if (string.IsNullOrWhiteSpace(incoming.HandoffFromId) && !string.IsNullOrWhiteSpace(existing.HandoffFromId))
            incoming.HandoffFromId = existing.HandoffFromId;
        if (IsDeepSeekLaunchMode(existing.LaunchMode))
            incoming.LaunchMode = DeepSeekLaunchMode;
        else if (IsLunaLaunchMode(existing.LaunchMode))
            incoming.LaunchMode = LunaLaunchMode;
        else if (IsGatewayLaunchMode(existing.LaunchMode))
            incoming.LaunchMode = GatewayLaunchMode;
        NormalizeBranchIdentityAliases(incoming);
        if (existing.IsTemplate) incoming.IsTemplate = true;
    }

    private void NormalizeBranchIdentityAliases()
    {
        foreach (var session in Store.Sessions.Values)
            NormalizeBranchIdentityAliases(session);
    }

    private static void NormalizeBranchIdentityAliases(ArchiveSession session)
    {
        var parentId = (session.BranchOfId ?? "").Trim();
        if (parentId.Length == 0) return;
        for (var index = session.Aliases.Count - 1; index >= 0; index--)
            if (string.Equals(session.Aliases[index], parentId, StringComparison.OrdinalIgnoreCase))
                session.Aliases.RemoveAt(index);
    }

    private Dictionary<string, ArchiveSession> FindSourcePathRekeys(IEnumerable<ArchiveSession> incoming)
    {
        var byPath = Store.Sessions.Values
            .Where(s => !string.IsNullOrWhiteSpace(s.SourcePath))
            .GroupBy(s => NormalizePath(s.SourcePath), StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);
        var result = new Dictionary<string, ArchiveSession>(StringComparer.OrdinalIgnoreCase);
        foreach (var session in incoming)
        {
            if (string.IsNullOrWhiteSpace(session.Id) || string.IsNullOrWhiteSpace(session.SourcePath)) continue;
            if (!byPath.TryGetValue(NormalizePath(session.SourcePath), out var existing)) continue;
            if (string.Equals(existing.Id, session.Id, StringComparison.OrdinalIgnoreCase)) continue;
            result[session.Id] = existing;
        }
        return result;
    }

    private void ReassignSessionReferences(string oldId, string newId)
    {
        if (string.IsNullOrWhiteSpace(oldId) || string.IsNullOrWhiteSpace(newId)
            || string.Equals(oldId, newId, StringComparison.OrdinalIgnoreCase)) return;
        void Replace(List<string> ids)
        {
            var hasNew = ids.Any(id => string.Equals(id, newId, StringComparison.OrdinalIgnoreCase));
            for (var i = ids.Count - 1; i >= 0; i--)
            {
                if (!string.Equals(ids[i], oldId, StringComparison.OrdinalIgnoreCase)) continue;
                if (hasNew) ids.RemoveAt(i);
                else
                {
                    ids[i] = newId;
                    hasNew = true;
                }
            }
        }
        foreach (var collection in Store.Collections.Values) Replace(collection.SessionIds);
        foreach (var deleted in Store.DeletedCollections) Replace(deleted.Collection.SessionIds);
        foreach (var snapshot in Store.TemplateSnapshots.Values)
            if (string.Equals(snapshot.SourceSessionId, oldId, StringComparison.OrdinalIgnoreCase))
                snapshot.SourceSessionId = newId;
        foreach (var session in Store.Sessions.Values)
            if (string.Equals(session.HandoffFromId, oldId, StringComparison.OrdinalIgnoreCase))
                session.HandoffFromId = newId;
        foreach (var pending in Store.PendingNewChats)
            if (string.Equals(pending.HandoffFromId, oldId, StringComparison.OrdinalIgnoreCase))
                pending.HandoffFromId = newId;
    }

    private List<ArchiveSession> LoadBundledHistory(IProgress<string>? progress)
    {
        var list = new List<ArchiveSession>();
        try
        {
            if (string.Equals(_storePath, _bundledStorePath, StringComparison.OrdinalIgnoreCase)) return list;
            if (!File.Exists(_bundledStorePath)) return list;
            var bundled = JsonSerializer.Deserialize<AppStoreData>(File.ReadAllText(_bundledStorePath), _jsonOptions);
            if (bundled is null) return list;
            foreach (var pair in bundled.Sessions)
            {
                if (IsSampleSource(pair.Value.SourcePath)) continue;
                list.Add(pair.Value);
            }
            if (list.Count > 0) progress?.Report($"Recovering {list.Count} archived chats from local history...");
        }
        catch
        {
            // History recovery is best-effort; a missing or partial snapshot must not block a sync.
        }
        return list;
    }

    private static bool IsSampleSource(string sourcePath) =>
        sourcePath.Contains("sample-sessions", StringComparison.OrdinalIgnoreCase)
        || sourcePath.Contains("data\\fixtures", StringComparison.OrdinalIgnoreCase)
        || sourcePath.Contains("data/fixtures", StringComparison.OrdinalIgnoreCase);

    // Everything the UI needs to actually resume a chat in a terminal, routed by which agent owns
    // it: Claude uses `claude --resume <id>`; Codex uses `codex resume --include-non-interactive
    // <id>` (options before the positional id; include-non-interactive so exec rollouts qualify).
    // Both start in the chat's original workspace cwd.
    // A session id is only ever a UUID or a rollout/file token. Anything else (e.g. a crafted
    // filename `x & calc` from a malicious source root) is refused so it can't be injected into the
    // terminal command line.
    public static bool IsResumableId(string id) =>
        !string.IsNullOrWhiteSpace(id)
        && id.Length <= 200
        && char.IsAsciiLetterOrDigit(id[0])
        && Regex.IsMatch(id, "^[A-Za-z0-9._-]+$");

    public ResumeLaunch BuildResumeLaunch(
        ArchiveSession session,
        string? exeOverride = null,
        string? extraArgsOverride = null,
        string? launchModeOverride = null,
        string? gatewayCliScriptOverride = null)
    {
        var id = ResumeSessionId(session);
        var isClaude = string.Equals(session.Tool, "claude", StringComparison.OrdinalIgnoreCase);
        var launchMode = NormalizeLaunchMode(launchModeOverride ?? session.LaunchMode);
        // Claude resume is directory-scoped (it only finds the session under the launch dir's encoded
        // project folder), so it needs the recovered launch dir — not the recorded workspace subdir.
        var cwd = isClaude ? ResolveClaudeResumeDirectory(session) : ResolveWorkingDirectory(session);
        if (session.IsReadOnlySnapshot)
            return new ResumeLaunch("", "", cwd, "Refused: checkpoints are read-only and cannot be resumed.");
        if (!IsResumableId(id))
            return new ResumeLaunch("", "", cwd, "Refused: session id is not a safe token.");

        var isGateway = launchMode == GatewayLaunchMode;
        if (isGateway && !CanResumeThroughGateway(session.Tool))
            return new ResumeLaunch(
                "",
                "",
                cwd,
                "Refused: Gateway (cc) can resume Claude transcripts only; use Resume for this Codex chat.");
        var exe = !string.IsNullOrWhiteSpace(exeOverride)
            ? exeOverride!
            : isGateway
                ? ResolveCmdExe()
                : isClaude ? ResolveClaudeExe() : ResolveCodexExe();

        // The terminal opens in the chat's workspace, and cmd resolves a bare command against the
        // current directory before PATH — so a workspace that contains a planted codex.exe/claude.bat
        // could be run. Require a trusted ABSOLUTE existing exe (overrides are caller-trusted, e.g. tests).
        if (string.IsNullOrWhiteSpace(exeOverride) && (!Path.IsPathRooted(exe) || !File.Exists(exe)))
        {
            var missingLabel = isGateway
                ? "the Gateway cmd launcher"
                : $"the {(isClaude ? "claude" : "codex")} CLI";
            return new ResumeLaunch("", "", cwd, $"Refused: {missingLabel} was not found at a trusted path.");
        }

        if (isGateway)
        {
            var cc = string.IsNullOrWhiteSpace(gatewayCliScriptOverride)
                ? ResolveGatewayCliScript()
                : gatewayCliScriptOverride!;
            if (string.IsNullOrWhiteSpace(exeOverride) && !File.Exists(cc))
                return new ResumeLaunch("", "", cwd, $"Refused: the Gateway launcher was not found at a trusted path: {cc}");
            var gatewayArgs = $"/c {QuoteWindowsArgument(cc)} --resume {id}";
            return new ResumeLaunch(exe, gatewayArgs, cwd, $"\"{exe}\" {gatewayArgs}")
            {
                ArgumentList = new[] { "/c", cc, "--resume", id }
            };
        }

        var baseArgs = isClaude ? $"--resume {id}" : $"resume --include-non-interactive {id}";
        // Optional user-configured launch args (e.g. "--profile http_sse" for Codex) go in the PREFIX
        // position — right after the exe, before the subcommand — so global flags apply (Codex requires
        // --profile before `resume`). Empty leaves the default command exactly as it was. Newlines are
        // stripped so a stray paste can't break the cmd line; this is the user's own local config.
        var extra = NormalizeLaunchArgs(extraArgsOverride ?? (isClaude ? Store.Settings.ClaudeLaunchArgs : Store.Settings.CodexLaunchArgs));
        if (!string.IsNullOrEmpty(ParseResumedSessionId(extra)))
            return new ResumeLaunch("", "", cwd, "Refused: configured launch args must not contain a resume/session id.");
        var args = string.IsNullOrEmpty(extra) ? baseArgs : $"{extra} {baseArgs}";
        IReadOnlyDictionary<string, string>? environment =
            !isClaude && TryGetCodexAccountHome(session.SourcePath, out var accountHome)
                ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["CODEX_HOME"] = accountHome,
                }
                : null;
        return new ResumeLaunch(exe, args, cwd, $"\"{exe}\" {args}")
        {
            Environment = environment,
        };
    }

    public bool CanBuildTrustedResumeLaunch(ArchiveSession session)
    {
        if (session.IsReadOnlySnapshot) return false;
        var id = ResumeSessionId(session);
        if (!IsResumableId(id)) return false;

        var isClaude = string.Equals(session.Tool, "claude", StringComparison.OrdinalIgnoreCase);
        var launchMode = NormalizeLaunchMode(session.LaunchMode);
        var isGateway = launchMode == GatewayLaunchMode;
        if (isGateway && !CanResumeThroughGateway(session.Tool)) return false;
        var exe = isGateway ? ResolveCmdExe() : isClaude ? ResolveClaudeExe() : ResolveCodexExe();
        if (!Path.IsPathRooted(exe) || !File.Exists(exe)) return false;
        if (isGateway) return File.Exists(ResolveGatewayCliScript());

        var extra = NormalizeLaunchArgs(isClaude ? Store.Settings.ClaudeLaunchArgs : Store.Settings.CodexLaunchArgs);
        return string.IsNullOrEmpty(ParseResumedSessionId(extra));
    }

    // Build a launch for a NEW (un-resumed) chat of `tool` in `cwd`. Resolves a trusted CLI exe exactly
    // like the resume path (so a planted codex.exe in the cwd can't run); "shell" opens a plain terminal.
    // Returns Exe="" with a human reason if the CLI isn't found. DisplayCommand is "" for a shell.
    public ResumeLaunch BuildStartLaunch(
        string tool,
        string cwd,
        string? exeOverride = null,
        string? extraArgsOverride = null,
        string? launchModeOverride = null,
        string? gatewayCliScriptOverride = null)
    {
        cwd = Directory.Exists(cwd) ? cwd : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (string.Equals(tool, "shell", StringComparison.OrdinalIgnoreCase))
            return new ResumeLaunch("cmd.exe", "", cwd, "");
        var isClaude = string.Equals(tool, "claude", StringComparison.OrdinalIgnoreCase);
        var launchMode = NormalizeLaunchMode(launchModeOverride);
        var isGateway = launchMode == GatewayLaunchMode;
        if (isGateway && !CanResumeThroughGateway(tool))
            return new ResumeLaunch(
                "",
                "",
                cwd,
                "Gateway (cc) starts Claude sessions only; choose Claude for the native launcher.");
        var extra = NormalizeLaunchArgs(extraArgsOverride ?? (isClaude ? Store.Settings.ClaudeLaunchArgs : Store.Settings.CodexLaunchArgs));
        if (!string.IsNullOrEmpty(ParseResumedSessionId(extra)))
            return new ResumeLaunch("", "", cwd, "Fresh chat launch args must not contain a resume/session id; use Resume for an existing chat.");
        var exe = !string.IsNullOrWhiteSpace(exeOverride)
            ? exeOverride!
            : isGateway ? ResolveCmdExe() : isClaude ? ResolveClaudeExe() : ResolveCodexExe();
        if (string.IsNullOrWhiteSpace(exeOverride) && (!Path.IsPathRooted(exe) || !File.Exists(exe)))
            return new ResumeLaunch("", "", cwd, $"The {(isGateway ? "Gateway cmd launcher" : isClaude ? "claude" : "codex")} CLI was not found at a trusted path.");
        if (isGateway)
        {
            var cc = string.IsNullOrWhiteSpace(gatewayCliScriptOverride)
                ? ResolveGatewayCliScript()
                : gatewayCliScriptOverride!;
            if (string.IsNullOrWhiteSpace(exeOverride) && !File.Exists(cc))
                return new ResumeLaunch("", "", cwd, $"The Gateway launcher was not found at a trusted path: {cc}");
            var args = $"/c {QuoteWindowsArgument(cc)}";
            return new ResumeLaunch(exe, args, cwd, $"\"{exe}\" {args}")
            {
                ArgumentList = new[] { "/c", cc }
            };
        }
        return new ResumeLaunch(exe, extra, cwd, string.IsNullOrEmpty(extra) ? $"\"{exe}\"" : $"\"{exe}\" {extra}");
    }

    public ResumeLaunch BuildGatewayHandoffLaunch(
        ArchiveSession source,
        string? exeOverride = null,
        string? gatewayCliScriptOverride = null)
    {
        if (!string.Equals(source.Tool, "codex", StringComparison.OrdinalIgnoreCase))
            return new ResumeLaunch("", "", ResolveWorkingDirectory(source), "Gateway handoff is only needed for Codex chats.");
        return BuildStartLaunch(
            "claude",
            ResolveWorkingDirectory(source),
            exeOverride: exeOverride,
            launchModeOverride: GatewayLaunchMode,
            gatewayCliScriptOverride: gatewayCliScriptOverride);
    }

    // The command muxd types into the PC-local terminal session to resume THIS chat: cd into the
    // recovered launch dir, then invoke the trusted resolved CLI path. Forward slashes in the cd/exe
    // paths sidestep JSON/backslash escaping when this travels through the relay API. Returns "" if the
    // session id isn't a safe token or the CLI cannot be resolved to a trusted path.
    public string BuildMultiplexCommand(
        ArchiveSession session,
        string? exeOverride = null,
        string? extraArgsOverride = null,
        string? launchModeOverride = null)
    {
        var launch = BuildResumeLaunch(session, exeOverride, extraArgsOverride, launchModeOverride);
        if (string.IsNullOrWhiteSpace(launch.Exe) || string.IsNullOrWhiteSpace(launch.Arguments)) return "";
        return BuildMultiplexCommand(launch);
    }

    public string BuildMultiplexStartCommand(
        string tool,
        string? cwd = null,
        string? exeOverride = null,
        string? extraArgsOverride = null,
        string? launchModeOverride = null,
        string? gatewayCliScriptOverride = null)
    {
        var launch = BuildStartLaunch(
            tool,
            string.IsNullOrWhiteSpace(cwd)
                ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                : cwd,
            exeOverride,
            extraArgsOverride,
            launchModeOverride,
            gatewayCliScriptOverride);
        if (string.IsNullOrWhiteSpace(launch.Exe)) return "";
        return BuildMultiplexCommand(launch);
    }

    private static string BuildMultiplexCommand(ResumeLaunch launch)
    {
        var cwd = QuotePowerShellSingle(launch.WorkingDirectory.Replace('\\', '/'));
        var exe = QuotePowerShellSingle(launch.Exe.Replace('\\', '/'));
        return string.IsNullOrWhiteSpace(launch.Arguments)
            ? $"cd {cwd}; & {exe}"
            : $"cd {cwd}; & {exe} {launch.Arguments}";
    }

    private static string ResumeSessionId(ArchiveSession session)
        => string.IsNullOrWhiteSpace(session.Id) ? Path.GetFileNameWithoutExtension(session.SourcePath) : session.Id;

    private static string NormalizeLaunchArgs(string? args)
        => (args ?? "").Replace("\r", " ").Replace("\n", " ").Trim();

    public static string NormalizeLaunchMode(string? launchMode)
        => IsGatewayLaunchMode(launchMode) ? GatewayLaunchMode : NativeLaunchMode;

    public static bool IsGatewayLaunchMode(string? launchMode)
        => string.Equals(launchMode, GatewayLaunchMode, StringComparison.OrdinalIgnoreCase)
           || string.Equals(launchMode, DeepSeekLaunchMode, StringComparison.OrdinalIgnoreCase)
           || string.Equals(launchMode, LunaLaunchMode, StringComparison.OrdinalIgnoreCase);

    public static bool CanResumeThroughGateway(string? tool)
        => string.Equals(tool, "claude", StringComparison.OrdinalIgnoreCase);

    public static bool CanContinueInGateway(string? tool)
        => CanResumeThroughGateway(tool)
           || string.Equals(tool, "codex", StringComparison.OrdinalIgnoreCase);

    public static bool IsDeepSeekLaunchMode(string? launchMode)
        => string.Equals(launchMode, DeepSeekLaunchMode, StringComparison.OrdinalIgnoreCase);

    public static bool IsLunaLaunchMode(string? launchMode)
        => string.Equals(launchMode, LunaLaunchMode, StringComparison.OrdinalIgnoreCase);

    public static string LaunchModeLabel(string? launchMode)
        => IsGatewayLaunchMode(launchMode) ? "Gateway" : "native";

    private static string QuoteWindowsArgument(string value)
        => "\"" + (value ?? "").Replace("\"", "\\\"") + "\"";

    // A readable, collision-resistant mux session name for a chat: a slug of its title plus a short
    // id tail so two chats that happen to share a title still get distinct sessions/tabs. The server
    // re-sanitizes to [A-Za-z0-9_.-]; we pre-shape it here so the tab label is legible on a phone.
    public static string MultiplexSessionName(ArchiveSession session)
    {
        var id = string.IsNullOrWhiteSpace(session.Id) ? Path.GetFileNameWithoutExtension(session.SourcePath) : session.Id;
        var slug = Regex.Replace((session.DisplayTitle ?? "").ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
        if (slug.Length > 28) slug = slug.Substring(0, 28).Trim('-');
        var tail = Regex.Replace(id ?? "", "[^A-Za-z0-9]", "");
        tail = tail.Length > 8 ? tail.Substring(0, 4) + tail.Substring(tail.Length - 4, 4) : tail;
        var tool = string.Equals(session.Tool, "claude", StringComparison.OrdinalIgnoreCase) ? "cl" : "cx";
        var name = string.IsNullOrEmpty(slug)
            ? (string.IsNullOrEmpty(tail) ? tool : $"{tool}-{tail}")
            : (string.IsNullOrEmpty(tail) ? slug : $"{slug}-{tail}");
        return string.IsNullOrEmpty(name) ? tool : name;
    }

    // Extract the resumed session id from a claude/codex process command line (or "" if it isn't a
    // resume). Mirrors BuildMultiplexCommand's shapes — `claude --resume <id>` and `codex [--profile
    // ..] resume [--include-non-interactive] <id>` — so we can detect which chats are already running
    // (locally OR inside a multiplex, which runs the agent on this PC too) before launching a second
    // copy. Two runs of one chat fight over the same transcript/rollout, so this is the guard.
    public static string ParseResumedSessionId(string commandLine)
    {
        if (string.IsNullOrWhiteSpace(commandLine)) return "";
        return ResumedSessionIds(commandLine).FirstOrDefault() ?? "";
    }

    public static bool TryParseSingleResumedSessionId(string commandLine, out string sessionId, out string detail)
    {
        sessionId = "";
        if (string.IsNullOrWhiteSpace(commandLine))
        {
            detail = "command does not resume a stored session";
            return false;
        }
        if (ContainsUnsafeResumeCommandOperator(commandLine))
        {
            detail = "command contains shell control operators; refusing to treat it as a launch authority";
            return false;
        }
        var ids = ResumedSessionIds(commandLine).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (ids.Count == 0)
        {
            detail = "command does not resume a stored session";
            return false;
        }
        if (ids.Count > 1)
        {
            detail = "command references multiple resume ids; refusing ambiguous launch authority";
            return false;
        }
        sessionId = ids[0];
        detail = "ok";
        return true;
    }

    private static IReadOnlyList<string> ResumedSessionIds(string commandLine)
    {
        var ids = new List<string>();
        static string IdFrom(Match match)
        {
            foreach (var name in new[] { "dq", "sq", "bare" })
                if (match.Groups[name].Success) return match.Groups[name].Value;
            return "";
        }

        var token = @"(?:""(?<dq>[A-Za-z0-9._-]+)""|'(?<sq>[A-Za-z0-9._-]+)'|(?<bare>[A-Za-z0-9._-]+))";
        foreach (Match m in Regex.Matches(commandLine, @"--resume\s+" + token))
        {
            var id = IdFrom(m);
            if (!string.IsNullOrEmpty(id) && IsResumableId(id)) ids.Add(id);
        }
        foreach (Match m in Regex.Matches(commandLine, @"\bresume\b(?:\s+--[A-Za-z-]+)*\s+" + token))
        {
            var id = IdFrom(m);
            if (!string.IsNullOrEmpty(id) && IsResumableId(id)) ids.Add(id);
        }
        return ids;
    }

    private static bool ContainsUnsafeResumeCommandOperator(string commandLine)
        => commandLine.Contains('\r')
           || commandLine.Contains('\n')
           || commandLine.Contains("&&", StringComparison.Ordinal)
           || commandLine.Contains("||", StringComparison.Ordinal)
           || commandLine.Contains("$(", StringComparison.Ordinal)
           || commandLine.Contains('`');

    private static string QuotePowerShellSingle(string value)
        => "'" + (value ?? "").Replace("'", "''") + "'";

    // Interactive GUI terminals use /k, while server/live/mux launches use the raw /c vector. Keeping this
    // conversion structured avoids wrapping a complete quoted cmd.exe command inside another shell string.
    public static IReadOnlyList<string> BuildGatewayTerminalArgumentList(ResumeLaunch launch)
    {
        if (launch.ArgumentList.Count == 0
            || !string.Equals(launch.ArgumentList[0], "/c", StringComparison.OrdinalIgnoreCase))
            return Array.Empty<string>();

        var args = launch.ArgumentList.ToArray();
        args[0] = "/k";
        return args;
    }

    public sealed record RemoteMuxLaunch(
        string SessionId,
        string Tool,
        string Command,
        IReadOnlyList<string> Aliases,
        string Title,
        string Workspace,
        string LaunchMode);

    public sealed record PendingMuxBinding(string MuxName, RemoteMuxLaunch Launch, string Generation);

    public bool TryBuildRemoteMuxLaunch(
        string? sessionId,
        string? tool,
        out RemoteMuxLaunch? launch,
        out string detail,
        Func<ArchiveSession, string>? multiplexCommandFactory = null,
        string? launchMode = null,
        Func<string, string, string>? multiplexStartCommandFactory = null,
        string? gatewayCliScriptOverride = null)
    {
        launch = null;
        var requestedId = (sessionId ?? "").Trim();
        var requestedTool = (tool ?? "").Trim().ToLowerInvariant();
        var requestedLaunchMode = NormalizeLaunchMode(launchMode);
        if (string.IsNullOrWhiteSpace(requestedId))
        {
            if (requestedTool is not ("claude" or "codex"))
            {
                detail = "remote mux start refused: tool must be claude or codex";
                return false;
            }
            // A blank claude start with no stated launch mode goes through the trusted Gateway launcher
            // (cc.cmd), which supplies the model and credentials; the bare native claude would inherit
            // ~/.claude/settings.json (an unrecognized model) and no login (HAR-46). An explicit mode,
            // including "native", stays authoritative; a missing launcher falls back to native.
            if (string.IsNullOrWhiteSpace(launchMode)
                && requestedTool == "claude"
                && File.Exists(string.IsNullOrWhiteSpace(gatewayCliScriptOverride)
                    ? ResolveGatewayCliScript()
                    : gatewayCliScriptOverride!))
                requestedLaunchMode = GatewayLaunchMode;
            var startCommand = multiplexStartCommandFactory is null
                ? BuildMultiplexStartCommand(
                    requestedTool,
                    launchModeOverride: requestedLaunchMode,
                    gatewayCliScriptOverride: gatewayCliScriptOverride)
                : multiplexStartCommandFactory(requestedTool, requestedLaunchMode);
            if (string.IsNullOrWhiteSpace(startCommand))
            {
                detail = $"remote mux start refused: no trusted {requestedTool} launch is available";
                return false;
            }
            launch = new RemoteMuxLaunch(
                "",
                requestedTool,
                startCommand,
                Array.Empty<string>(),
                requestedTool,
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                requestedLaunchMode);
            detail = "ok";
            return true;
        }

        var session = ResolveSessionByIdOrAlias(requestedId, requestedTool);
        if (session is null)
        {
            detail = "remote mux launch refused: session id is not in this app's archive";
            return false;
        }

        var effectiveLaunchMode = string.IsNullOrWhiteSpace(launchMode)
            ? NormalizeLaunchMode(session.LaunchMode)
            : requestedLaunchMode;
        var buildCommand = multiplexCommandFactory
            ?? (s => BuildMultiplexCommand(s, launchModeOverride: effectiveLaunchMode));
        var command = buildCommand(session);
        if (string.IsNullOrWhiteSpace(command))
        {
            detail = "remote mux launch refused: this chat has no trusted safe resume command";
            return false;
        }

        launch = new RemoteMuxLaunch(
            session.Id,
            session.Tool,
            command,
            session.Aliases.Where(a => !string.IsNullOrWhiteSpace(a)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
            session.DisplayTitle,
            session.Workspace,
            effectiveLaunchMode);
        detail = "ok";
        return true;
    }

    // One live claude/codex agent process on this PC, as seen by the Native process scan. The web's
    // "Running on PC" view lists these so you can SEE what's actually running (incl. forgotten/background
    // VS Code sessions) and kill any of them remotely. SessionId is the chat it's resuming (if any);
    // Core enriches Title/Collection by matching it to the archive.
    public sealed record RunningSessionInfo(
        int Pid, string Tool, string SessionId, string Parent, string StartedAt, string Cwd,
        string RealTitle = "", string Preview = "", IReadOnlyList<string>? SessionAliases = null,
        string IdentitySource = "", string IdentityStatus = "resolved")
    {
        public IReadOnlyList<string> AllSessionIds
        {
            get
            {
                var ids = new List<string>();
                if (!string.IsNullOrWhiteSpace(SessionId)) ids.Add(SessionId);
                foreach (var alias in SessionAliases ?? Array.Empty<string>())
                    if (!string.IsNullOrWhiteSpace(alias)
                        && !ids.Contains(alias, StringComparer.OrdinalIgnoreCase))
                        ids.Add(alias);
                return ids;
            }
        }
    }

    // The chat's REAL claude/codex name (and a one-line preview), read from the tool's own store — so a
    // session that isn't in our archive (no app title) still shows what it actually is. Codex keeps a
    // `title` + `first_user_message` per thread in state_5.sqlite; returns (title, firstUserMessage).
    public static (string Title, string Preview) ReadCodexThreadTitle(string dbPath, string id)
    {
        if (string.IsNullOrWhiteSpace(id) || !File.Exists(dbPath)) return ("", "");
        try
        {
            var builder = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly };
            using var connection = new SqliteConnection(builder.ToString());
            connection.Open();
            using var cmd = connection.CreateCommand();
            cmd.CommandText = "select title, first_user_message from threads where id = $id limit 1";
            cmd.Parameters.AddWithValue("$id", id);
            using var r = cmd.ExecuteReader();
            if (r.Read())
            {
                var title = r.IsDBNull(0) ? "" : r.GetString(0);
                var fum = r.IsDBNull(1) ? "" : r.GetString(1);
                return (title.Trim(), fum.Trim());
            }
        }
        catch { }
        return ("", "");
    }

    // The on-disk rollout (.jsonl) path Codex records for a thread — used to open its transcript.
    public static string? ReadCodexRolloutPath(string dbPath, string id)
    {
        if (string.IsNullOrWhiteSpace(id) || !File.Exists(dbPath)) return null;
        try
        {
            var builder = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly };
            using var connection = new SqliteConnection(builder.ToString());
            connection.Open();
            using var cmd = connection.CreateCommand();
            cmd.CommandText = "select rollout_path from threads where id = $id limit 1";
            cmd.Parameters.AddWithValue("$id", id);
            return cmd.ExecuteScalar() as string;
        }
        catch { return null; }
    }

    // A compact JSON projection of every collection + a bounded all-chat archive, pushed to the VPS so the
    // web (harmonizerlabs.cc/multiplex → Projects) can list your projects and request a PC-hosted mux
    // resume by id. Each chat carries intent only (id/tool/muxName) plus a `running` flag; the local app
    // rebuilds the trusted command from its archive before launching. Only chats with a safe, locally
    // launchable resume intent are included.
    // `runningSessions` is the full list of live agent processes (for the web's "Running on PC" view),
    // each enriched here with the matched chat title + collection name when the session id is known.
    public string BuildProjectsProjectionJson(
        ISet<string>? runningIds = null,
        IEnumerable<RunningSessionInfo>? runningSessions = null,
        bool runningVerified = true,
        string runningVerificationDetail = "")
    {
        EnsureDecks();
        var deckNames = Store.Decks.ToDictionary(d => d.Id, d => d.Name, StringComparer.OrdinalIgnoreCase);
        var deckOrder = Store.Decks.Select((d, i) => new { d.Id, Order = i })
            .ToDictionary(d => d.Id, d => d.Order, StringComparer.OrdinalIgnoreCase);
        var decks = Store.Decks
            .Select(d => new
            {
                id = d.Id,
                name = d.Name,
                collections = CollectionCountInDeck(d.Id),
            })
            .ToList();
        var collectionBySession = new Dictionary<string, (string Collection, string DeckId, string Deck)>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in Store.Collections.Values
                     .OrderBy(c => deckOrder.TryGetValue(CollectionDeck(c), out var order) ? order : int.MaxValue)
                     .ThenBy(c => c.Name, StringComparer.OrdinalIgnoreCase))
        {
            var deckId = CollectionDeck(col);
            var deck = deckNames.TryGetValue(deckId, out var dn) ? dn : "Main";
            foreach (var sid in col.SessionIds)
                if (!string.IsNullOrWhiteSpace(sid) && !collectionBySession.ContainsKey(sid))
                    collectionBySession[sid] = (col.Name, deckId, deck);
        }
        object? ChatProjection(ArchiveSession s)
        {
            if (!CanBuildTrustedResumeLaunch(s)) return null;
            collectionBySession.TryGetValue(s.Id, out var col);
            return new
                {
                    id = s.Id,
                    aliases = s.Aliases
                        .Where(a => !string.IsNullOrWhiteSpace(a) && !string.Equals(a, s.Id, StringComparison.OrdinalIgnoreCase))
                        .Distinct(StringComparer.OrdinalIgnoreCase)
                        .ToList(),
                    title = s.DisplayTitle,
                    nativeTitle = s.Title,       // the tool's own name (Codex thread title / Claude title)
                    appTitle = s.CustomTitle,    // this app's optional override (empty = falls back to nativeTitle)
                    tool = s.Tool,
                    muxName = MultiplexSessionName(s),
                    running = runningIds is not null
                        && new[] { s.Id }.Concat(s.Aliases)
                            .Any(id => !string.IsNullOrWhiteSpace(id) && runningIds.Contains(id)),
                    updatedAt = s.UpdatedAt,
                    workspaceLabel = s.WorkspaceName,
                collection = string.IsNullOrEmpty(col.Collection) ? null : col.Collection,
                collectionDeckId = string.IsNullOrEmpty(col.DeckId) ? null : col.DeckId,
                collectionDeck = string.IsNullOrEmpty(col.Deck) ? null : col.Deck,
            };
        }
        var collections = Store.Collections.Values
            .OrderBy(c => deckOrder.TryGetValue(CollectionDeck(c), out var order) ? order : int.MaxValue)
            .ThenBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
            .Select(col => new
            {
                id = col.Id,
                name = col.Name,
                deckId = CollectionDeck(col),
                deckName = deckNames.TryGetValue(CollectionDeck(col), out var deckName) ? deckName : "Main",
                chats = col.SessionIds
                    .Select(sid => Store.Sessions.TryGetValue(sid, out var s) ? s : null)
                    .Where(s => s is not null)
                    .Select(s => ChatProjection(s!))
                    .Where(c => c is not null)
                    .ToList(),
            })
            .Where(c => c.chats.Count > 0)
            .ToList();
        var allChats = OrderedVisibleSessions(Store.Sessions.Values)
            .Select(ChatProjection)
            .Where(c => c is not null)
            .Take(500)
            .ToList();

        // Map every known chat's id + aliases -> (title, collection, deck) so a running process can be named.
        var byId = new Dictionary<string, (string Title, string Collection, string DeckId, string Deck)>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in Store.Sessions.Values)
        {
            collectionBySession.TryGetValue(s.Id, out var col);
            if (!string.IsNullOrEmpty(s.Id)) byId[s.Id] = (s.DisplayTitle, col.Collection, col.DeckId, col.Deck);
            foreach (var a in s.Aliases)
                if (!string.IsNullOrEmpty(a)) byId[a] = (s.DisplayTitle, col.Collection, col.DeckId, col.Deck);
        }
        foreach (var col in Store.Collections.Values)
            foreach (var sid in col.SessionIds)
                if (Store.Sessions.TryGetValue(sid, out var s) && s is not null)
                {
                    var deckId = CollectionDeck(col);
                    var deck = deckNames.TryGetValue(deckId, out var dn) ? dn : "Main";
                    if (!string.IsNullOrEmpty(s.Id)) byId[s.Id] = (s.DisplayTitle, col.Name, deckId, deck);
                    foreach (var a in s.Aliases) if (!string.IsNullOrEmpty(a)) byId[a] = (s.DisplayTitle, col.Name, deckId, deck);
                }

        var running = (runningSessions ?? Enumerable.Empty<RunningSessionInfo>())
            .Select(r =>
            {
                byId.TryGetValue(r.SessionId ?? "", out var hit);
                return new
                {
                    pid = r.Pid,
                    tool = r.Tool,
                    sessionId = r.SessionId,
                    // The identity evidence must ride every lane that publishes a running row. The web
                    // recomputes liveness from these rows (aliases included) and prints "identity
                    // unresolved/unverifiable" for any row that is not resolved, so a full projection that
                    // omitted them would silently upgrade an unidentified process into an identified one
                    // whenever the desktop app was the freshest pusher. Same shape as the light /api/running
                    // push in RemoteBridge.PushRunningAsync.
                    sessionAliases = r.SessionAliases ?? Array.Empty<string>(),
                    identityStatus = r.IdentityStatus,
                    identitySource = r.IdentitySource,
                    parent = r.Parent,
                    startedAt = r.StartedAt,
                    title = hit.Title,             // null when the running session isn't in any collection
                    collection = hit.Collection,
                    collectionDeckId = hit.DeckId,
                    collectionDeck = hit.Deck,
                    realTitle = string.IsNullOrEmpty(r.RealTitle) ? null : r.RealTitle,   // the tool's OWN name
                };
            })
            .OrderByDescending(r => r.startedAt, StringComparer.Ordinal)
            .ToList();

        var muxTabChats = ResolveMuxTabChats();
        var muxTabMeta = Store.MuxTabMeta.ToDictionary(
            kv => kv.Key, kv => (object)new { color = kv.Value.Color, kind = kv.Value.Kind }, StringComparer.OrdinalIgnoreCase);
        return JsonSerializer.Serialize(new
        {
            schemaVersion = 3,
            host = Environment.MachineName,
            decks,
            collections,
            allChats,
            runningSessions = running,
            runningVerified,
            runningVerificationDetail,
            muxTabChats,
            muxTabMeta
        });
    }

    // The two per-tab sections of the projects projection, WITHOUT the collections/running halves the
    // heavy projection carries. They are pure store reads, so the always-on headless bridge can project
    // them on its light push after it performed a settabcolor/cleartabhistory — the web then re-tints or
    // drops a tab's history while the desktop app is closed, instead of waiting for it to open.
    public (Dictionary<string, object> Chats, Dictionary<string, object> Meta) BuildMuxTabProjection()
    {
        var chats = ResolveMuxTabChats();
        var meta = Store.MuxTabMeta.ToDictionary(
            kv => kv.Key, kv => (object)new { color = kv.Value.Color, kind = kv.Value.Kind }, StringComparer.OrdinalIgnoreCase);
        return (chats, meta);
    }

    // Set a tab's color (hex like "#e879f9", or "" to clear) — the web tab-color picker.
    public async Task SetTabColorAsync(string tabName, string? color)
    {
        if (string.IsNullOrWhiteSpace(tabName)) return;
        if (!Store.MuxTabMeta.TryGetValue(tabName, out var m)) { m = new MuxTabMeta(); Store.MuxTabMeta[tabName] = m; }
        m.Color = (color ?? "").Trim();
        if (string.IsNullOrEmpty(m.Color) && string.IsNullOrEmpty(m.Kind)) Store.MuxTabMeta.Remove(tabName);
        await SaveAsync();
    }

    // Flag a tab's kind (e.g. "remote-resumed") + optional default color. Set when /tomux hands a local
    // session off to multiplex, so the web tints it as a resumed-remote by default.
    public void SetTabKind(string tabName, string kind, string? defaultColor = null)
    {
        if (string.IsNullOrWhiteSpace(tabName)) return;
        if (!Store.MuxTabMeta.TryGetValue(tabName, out var m)) { m = new MuxTabMeta(); Store.MuxTabMeta[tabName] = m; }
        m.Kind = kind ?? "";
        if (!string.IsNullOrEmpty(defaultColor) && string.IsNullOrEmpty(m.Color)) m.Color = defaultColor;
    }

    private readonly object _resolvedMuxBindingsGate = new();
    private Dictionary<string, (string Id, string Tool, string Cwd, string Generation)> _resolvedMuxBindings =
        new(StringComparer.OrdinalIgnoreCase);

    // Deterministically link each unresolved mux tab (a shell-started agent or a fresh trusted CLI launch)
    // to its live chat. Once identified, callers bind the trusted resume command into muxd. muxd writes
    // {tab:{pid,cwd}} to live-tabs.json; we match a running Claude/Codex/Gateway process to its tab by walking
    // process ancestry to that exact shell pid, then take the id from its resume command or Claude's PID-keyed
    // live-session registry. No cwd, transcript timestamp, or newest-session fallback is accepted.
    private Dictionary<string, object> ResolveMuxTabChats()
    {
        var result = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
        var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "muxd-runtime", "live-tabs.json");
        Dictionary<string, JsonElement>? tabs = null;
        try { if (File.Exists(path)) tabs = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(File.ReadAllText(path)); }
        catch { }
        if (tabs is null || tabs.Count == 0)
        {
            lock (_resolvedMuxBindingsGate)
                _resolvedMuxBindings = new(StringComparer.OrdinalIgnoreCase);
            return result;
        }

        var shellPidToTab = new Dictionary<int, string>();
        var tabCwd = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var tabGeneration = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, el) in tabs)
        {
            try
            {
                if (el.ValueKind != JsonValueKind.Object) continue;
                var alive = el.TryGetProperty("alive", out var a) && a.ValueKind == JsonValueKind.True;
                var hasCmd = el.TryGetProperty("hasCommand", out var h) && h.ValueKind == JsonValueKind.True;
                var pid = el.TryGetProperty("pid", out var p) && p.TryGetInt32(out var pv) ? pv : 0;
                var cwd = el.TryGetProperty("cwd", out var c) ? (c.GetString() ?? "") : "";
                var sessionId = el.TryGetProperty("sessionId", out var sid) ? sid.GetString() ?? "" : "";
                var identityPending = el.TryGetProperty("identityPending", out var pending)
                                      && pending.ValueKind == JsonValueKind.True;
                if (alive && pid > 0 && (!hasCmd || identityPending || string.IsNullOrWhiteSpace(sessionId)))
                {
                    shellPidToTab[pid] = name;
                    tabCwd[name] = cwd;
                    tabGeneration[name] = el.TryGetProperty("generationId", out var generation)
                        && generation.ValueKind == JsonValueKind.String ? generation.GetString() ?? "" : "";
                }
            }
            catch { }
        }
        if (shellPidToTab.Count == 0)
        {
            lock (_resolvedMuxBindingsGate)
                _resolvedMuxBindings = new(StringComparer.OrdinalIgnoreCase);
            return result;
        }

        var ppid = RunningSessions.ProcessParentMap();
        var agents = RunningSessions.ScanAgentsWithPpid();

        bool AncestorTab(int startPid, out string tab)
        {
            tab = "";
            var cur = startPid;
            for (var i = 0; i < 6 && cur > 0; i++)
            {
                if (shellPidToTab.TryGetValue(cur, out var t)) { tab = t; return true; }
                if (!ppid.TryGetValue(cur, out var np) || np == cur) break;
                cur = np;
            }
            return false;
        }

        // PASS 1 — propose only identities bound to a live process under the exact tab shell. Native resumed
        // sessions expose --resume; fresh Claude and Gateway sessions expose the PID-keyed Claude registry.
        // If neither signal exists, leave the tab identityPending rather than guessing by cwd or file time.
        var proposals = new List<(string tab, string id, string tool, double delta)>();
        foreach (var ag in agents)
        {
            if (!AncestorTab(ag.Ppid, out var tab) && !AncestorTab(ag.Pid, out tab)) continue;
            if (!string.IsNullOrEmpty(ag.SessionId))
                proposals.Add((tab, ag.SessionId, ag.Tool, -1));
        }

        // PASS 2 — greedy best-match assignment: no TAB or CHAT id is used twice, so two tabs can NEVER bind
        // the same chat (a contested fresh chat goes to the tab whose start-time matches best).
        var assignments = AssignTabChats(proposals).ToList();
        var resolvedBindings = new Dictionary<string, (string Id, string Tool, string Cwd, string Generation)>(StringComparer.OrdinalIgnoreCase);
        foreach (var (tab, id, tool) in assignments)
        {
            Store.Sessions.TryGetValue(id, out var chat);
            var title = chat?.DisplayTitle ?? tab;
            RecordTabChat(tab, id, tool, title);   // rotate the tab's session history
            resolvedBindings[tab] = (id, tool, tabCwd.TryGetValue(tab, out var cwd) ? cwd : "", tabGeneration.GetValueOrDefault(tab, ""));
        }
        lock (_resolvedMuxBindingsGate) _resolvedMuxBindings = resolvedBindings;

        // PER-SHELL, always: a tab's ledger is built ONLY from agents whose process tree traces to THAT
        // shell's pid (above) — never from the folder. So two shells in the same folder keep completely
        // independent ledgers, and a shell never picks up chats another shell or a background job created.

        // Emit a row for EVERY alive shell tab that has a ledger — built from the (now fully updated) record.
        // This includes tabs whose agent has EXITED (a bare shell now): without it the history vanished the
        // moment you closed claude/codex; now the tab keeps its full ordered session history until deleted.
        foreach (var tab in shellPidToTab.Values.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!Store.MuxTabHistory.TryGetValue(tab, out var rec) || (rec.Current is null && rec.History.Count == 0)) continue;
            var cur = rec.Current;
            result[tab] = new
            {
                id = cur?.Id ?? "", tool = cur?.Tool ?? "", title = cur?.Title ?? tab,
                history = rec.History.Select(h => new { id = h.Id, tool = h.Tool, title = h.Title, at = h.At }).ToList(),
            };
        }
        return result;
    }

    public IReadOnlyList<PendingMuxBinding> ResolvePendingMuxBindings()
    {
        ResolveMuxTabChats();
        Dictionary<string, (string Id, string Tool, string Cwd, string Generation)> snapshot;
        lock (_resolvedMuxBindingsGate)
            snapshot = new(_resolvedMuxBindings, StringComparer.OrdinalIgnoreCase);

        var bindings = new List<PendingMuxBinding>();
        foreach (var (muxName, resolved) in snapshot)
        {
            if (string.IsNullOrWhiteSpace(resolved.Generation)) continue;
            var session = ResolveSessionByIdOrAlias(resolved.Id, resolved.Tool)
                          ?? new ArchiveSession
                          {
                              Id = resolved.Id,
                              Tool = resolved.Tool,
                              Title = muxName,
                              Workspace = resolved.Cwd,
                          };
            var command = BuildMultiplexCommand(session);
            if (string.IsNullOrWhiteSpace(command)) continue;
            bindings.Add(new PendingMuxBinding(
                muxName,
                new RemoteMuxLaunch(
                    session.Id,
                    session.Tool,
                    command,
                    session.Aliases.ToArray(),
                    session.DisplayTitle,
                    session.Workspace,
                    NormalizeLaunchMode(session.LaunchMode)), resolved.Generation));
        }
        return bindings;
    }

    // Greedy assignment of process-owned identities to tabs. Each tab and chat id is used at most once.
    // GUARANTEE: two tabs can never be bound to the same chat; unresolved or contested identities stay pending.
    public static IEnumerable<(string tab, string id, string tool)> AssignTabChats(
        IEnumerable<(string tab, string id, string tool, double delta)> proposals)
    {
        var winners = new List<(string, string, string)>();
        var usedTab = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var usedId = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in proposals.OrderBy(p => p.delta))
        {
            if (string.IsNullOrEmpty(p.tab) || string.IsNullOrEmpty(p.id)) continue;
            if (usedTab.Contains(p.tab) || usedId.Contains(p.id)) continue;
            usedTab.Add(p.tab); usedId.Add(p.id);
            winners.Add((p.tab, p.id, p.tool));
        }
        return winners;
    }

    // Refresh tab→chat links + rotate each tab's session history NOW (for the fast tab-tracking tick), so a
    // brief `claude` → `codex` → exit is captured even between the slower projection pushes. In-memory only;
    // the next projects push persists it and sends it to the web.
    public void TrackMuxTabsNow()
    {
        try { ResolveMuxTabChats(); } catch { }
    }


    private long _muxHistoryVersion;
    private long _muxHistorySavedVersion;
    // Note the chat currently in a tab; when it CHANGES, the previous chat rotates into that tab's history
    // (dedup by id, most-recent first, capped) so no session a tab ever hosted is lost. Persisted lazily.
    private void RecordTabChat(string tab, string id, string tool, string title)
    {
        if (string.IsNullOrEmpty(tab) || string.IsNullOrEmpty(id)) return;
        if (!Store.MuxTabHistory.TryGetValue(tab, out var rec)) { rec = new MuxTabRecord { FirstSeen = DateTime.UtcNow.ToString("O") }; Store.MuxTabHistory[tab] = rec; }
        if (rec.Current is not null && string.Equals(rec.Current.Id, id, StringComparison.OrdinalIgnoreCase))
        {
            rec.Current.Title = title; rec.Current.At = DateTime.UtcNow.ToString("O");
            return;   // same chat still current — refresh, no rotation
        }
        if (rec.Current is not null)
        {
            rec.History.RemoveAll(h => string.Equals(h.Id, rec.Current.Id, StringComparison.OrdinalIgnoreCase));
            rec.History.Insert(0, rec.Current);
        }
        rec.History.RemoveAll(h => string.Equals(h.Id, id, StringComparison.OrdinalIgnoreCase));   // new current shouldn't also sit in history
        if (rec.History.Count > 30) rec.History.RemoveRange(30, rec.History.Count - 30);
        rec.Current = new MuxTabChat { Id = id, Tool = tool, Title = title, At = DateTime.UtcNow.ToString("O") };
        _muxHistoryVersion++;
    }

    // Clear a tab's session history — or ALL tabs' when tabName is empty (the web "delete all tabs / start
    // fresh"). Returns how many tab records were cleared. Persists immediately.
    public async Task<int> ClearMuxTabHistoryAsync(string? tabName = null)
    {
        int n;
        if (string.IsNullOrWhiteSpace(tabName)) { n = Store.MuxTabHistory.Count; Store.MuxTabHistory.Clear(); }
        else { n = Store.MuxTabHistory.Remove(tabName!) ? 1 : 0; }
        if (n > 0)
        {
            var version = ++_muxHistoryVersion;
            await SaveAsync();
            _muxHistorySavedVersion = Math.Max(_muxHistorySavedVersion, version);
        }
        return n;
    }

    // Persist tab history if the resolver rotated anything (called from the projects push, off the hot path).
    public async Task SaveMuxHistoryIfDirtyAsync()
    {
        var version = _muxHistoryVersion;
        if (version <= _muxHistorySavedVersion) return;
        await SaveAsync();
        _muxHistorySavedVersion = Math.Max(_muxHistorySavedVersion, version);
    }

    public static string ResolveClaudeExe()
    {
        var local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "bin", "claude.exe");
        return File.Exists(local) ? local : "claude";
    }

    public static string ResolveGatewayCliScript() =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".local",
            "bin",
            "cc.cmd");

    public static string ResolveCmdExe()
    {
        var cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        return File.Exists(cmd) ? cmd : "cmd.exe";
    }

    private static string ResolveWorkingDirectory(ArchiveSession session)
    {
        if (!string.IsNullOrWhiteSpace(session.Workspace) && Directory.Exists(session.Workspace)) return session.Workspace;
        var sourceDir = Path.GetDirectoryName(session.SourcePath);
        if (!string.IsNullOrWhiteSpace(sourceDir) && Directory.Exists(sourceDir)) return sourceDir;
        return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    // Claude Code files a transcript under a project folder named by DASH-ENCODING the directory that
    // `claude` was launched from (each \ / : . and whitespace becomes '-'). `claude --resume <id>`
    // only finds the session when run from THAT directory. The cwd recorded inside the transcript can
    // be a SUBDIR of the launch dir (e.g. launched in …\301, cwd later moved to …\301\graphics), so
    // resuming from the recorded workspace fails with "No conversation found with session ID". Recover
    // the real launch dir by climbing from the transcript's own origin cwd until a directory's encoding
    // matches the transcript's project-folder name. The recorded Workspace is NOT the launch dir: it is
    // a project/worktree field, and it can be on an entirely different drive (e.g. a Z:\ worktree for a
    // session launched from C:\Users\Ahmed), so climbing only the workspace can never reach the origin.
    // Falls back to the recorded workspace if nothing matches.
    private static string ResolveClaudeResumeDirectory(ArchiveSession session)
    {
        var fallback = ResolveWorkingDirectory(session);
        var projectFolder = Path.GetFileName(Path.GetDirectoryName(session.SourcePath) ?? "");
        if (string.IsNullOrWhiteSpace(projectFolder)) return fallback;

        foreach (var start in new[] { TranscriptOriginCwd(session.SourcePath), session.Workspace, fallback })
        {
            var dir = string.IsNullOrWhiteSpace(start) ? null : start;
            for (var guard = 0; guard < 64 && !string.IsNullOrWhiteSpace(dir); guard++)
            {
                try
                {
                    if (string.Equals(EncodeClaudeProjectFolder(dir!), projectFolder, StringComparison.OrdinalIgnoreCase)
                        && Directory.Exists(dir!))
                        return dir!;
                    dir = Path.GetDirectoryName(dir!.TrimEnd('\\', '/'));
                }
                catch (Exception)
                {
                    // A malformed candidate (e.g. a transcript cwd with invalid path characters) must not
                    // abort resolution: skip this start and let the next candidate (Workspace, fallback)
                    // still be tried. These candidates used to be app-controlled; the transcript cwd is not.
                    break;
                }
            }
        }
        return fallback;
    }

    // The directory the session was launched from, as recorded in the transcript itself. The first
    // JSONL entry is sometimes a summary without a cwd, so scan the first few lines for the first
    // object that carries one. This is the origin the harness recorded; the live tool cwd can drift to
    // a subdir (or a worktree) afterwards, which is why the caller climbs from here rather than trusting
    // any single recorded cwd verbatim. Best-effort: any read/parse failure returns null.
    //
    // Bounds: at most OriginScanByteBudget bytes are read from disk at all (a hard I/O/allocation
    // budget, independent of line count), and within that prefix BoundedTextLineReader discards any
    // single record over MaxLineChars in bounded chunks instead of allocating it. Only a fully-qualified
    // (Path.IsPathFullyQualified), NUL-free cwd is accepted: on Windows Path.IsPathRooted also admits
    // drive-relative ("C:Users\...") and current-drive-relative ("\Users\...") paths, which do not
    // identify the launch directory. The per-candidate climb is also guarded above, so a malformed
    // transcript value can never prevent Workspace/fallback from being tried.
    private const int OriginScanByteBudget = 1 << 20;   // 1 MiB prefix

    private static string? TranscriptOriginCwd(string sourcePath)
    {
        if (string.IsNullOrWhiteSpace(sourcePath) || !File.Exists(sourcePath)) return null;
        try
        {
            using var stream = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var budget = (int)Math.Min(OriginScanByteBudget, Math.Min(stream.Length, int.MaxValue));
            var bytes = new byte[budget];
            var filled = 0;
            while (filled < budget)
            {
                var read = stream.Read(bytes, filled, budget - filled);
                if (read <= 0) break;
                filled += read;
            }
            if (filled == 0) return null;
            using var text = new StreamReader(new MemoryStream(bytes, 0, filled), Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            var reader = new BoundedTextLineReader(text, MaxLineChars, discardOversizedLine: true);
            for (var scanned = 0; scanned < 32; scanned++)
            {
                string? line;
                try { line = reader.ReadLine(); }
                catch (InvalidDataException) { continue; }   // oversized record discarded; keep scanning
                if (line is null) break;
                if (line.Length == 0) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object
                        && doc.RootElement.TryGetProperty("cwd", out var cwdElement)
                        && cwdElement.ValueKind == JsonValueKind.String)
                    {
                        var cwd = cwdElement.GetString();
                        if (!string.IsNullOrWhiteSpace(cwd) && cwd.IndexOf('\0') < 0 && Path.IsPathFullyQualified(cwd))
                            return cwd;
                    }
                }
                catch (JsonException) { }
            }
        }
        catch (Exception)
        {
            // A transcript that is locked, deleted mid-read, or malformed must never block a resume;
            // the workspace/folder-name fallbacks below still apply.
        }
        return null;
    }

    // Mirror Claude Code's project-folder encoding: every path separator, drive colon, dot, or
    // whitespace char becomes '-', preserving case and any literal dashes already in the path.
    private static string EncodeClaudeProjectFolder(string path) =>
        Regex.Replace(path.TrimEnd('\\', '/'), @"[\\/:.\s]", "-");

    public static string ResolveCodexExe()
    {
        var local = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OpenAI", "Codex", "bin", "codex.exe");
        return File.Exists(local) ? local : "codex";
    }

    // The raw rollout timeline: one entry per recorded event (messages, tool/function calls,
    // command runs, reasoning) so the Source inspector shows what actually happened, not a path.
    // Off-thread variant: the Source inspector reads + JSON-parses up to `limit` lines, which must
    // not happen on the UI thread for a large rollout.
    public Task<IReadOnlyList<RawEvent>> ReadEventsAsync(ArchiveSession session, int limit = 400)
        => Task.Run(() => ReadEvents(session, limit));

    public IReadOnlyList<RawEvent> ReadEvents(ArchiveSession session, int limit = 400)
    {
        var events = new List<RawEvent>();
        if (string.IsNullOrWhiteSpace(session.SourcePath) || !File.Exists(session.SourcePath)) return events;
        try
        {
            using var stream = new FileStream(session.SourcePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var text = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            var reader = new BoundedTextLineReader(
                text,
                MaxLineChars,
                discardOversizedLine: true);
            var scanned = 0;
            while (events.Count < limit && scanned++ < MaxLinesPerSession)
            {
                string? line;
                try { line = reader.ReadLine(); }
                catch (InvalidDataException) { continue; }
                if (line is null) break;
                if (string.IsNullOrWhiteSpace(line) || line.Length > MaxLineChars) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(line); } catch { continue; }
                using (doc)
                {
                    try
                    {
                        var root = doc.RootElement;
                        var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                        if (!root.TryGetProperty("payload", out var payload)) continue;
                        // Prefer payload.type; fall back to the line's root type (e.g. session_meta).
                        var kind =
                            payload.TryGetProperty("type", out var typeProp) && typeProp.GetString() is { Length: > 0 } pt ? pt :
                            root.TryGetProperty("type", out var rootType) ? rootType.GetString() ?? "event" : "event";
                        if (kind == "message" && payload.TryGetProperty("role", out var roleProp))
                            kind = "message:" + (roleProp.GetString() ?? "");
                        events.Add(new RawEvent(kind, timestamp, EventPreview(kind, payload)));
                    }
                    catch
                    {
                        // One malformed event must not abort the rest of the timeline.
                    }
                }
            }
        }
        catch
        {
            // Source files are read-only previews; a locked or partial file just yields fewer events.
        }
        return events;
    }

    // Best-effort human preview across the many rollout payload shapes (messages, tool calls,
    // command runs, patch/mcp results). Never throws and never returns raw JSON for the common cases.
    private static string EventPreview(string kind, JsonElement payload)
    {
        string raw =
            Field(payload, "message") is { Length: > 0 } msg ? msg :
            payload.TryGetProperty("content", out _) ? ExtractContent(payload) :
            CommandText(payload) is { Length: > 0 } cmd ? cmd :
            Field(payload, "output") is { Length: > 0 } outp ? outp :
            Field(payload, "stdout") is { Length: > 0 } so ? so :
            Field(payload, "stderr") is { Length: > 0 } se ? se :
            Field(payload, "input") is { Length: > 0 } inp ? inp :
            Field(payload, "arguments") is { Length: > 0 } argp ? argp :
            Field(payload, "result") is { Length: > 0 } res ? res :
            Field(payload, "last_agent_message") is { Length: > 0 } lam ? lam :
            Field(payload, "name") is { Length: > 0 } nm ? nm :
            Field(payload, "text") is { Length: > 0 } tx ? tx :
            "";
        raw = Regex.Replace(raw.Trim(), "\\s+", " ");
        return raw.Length > 200 ? raw[..200] + "..." : raw;
    }

    private static string Field(JsonElement payload, string prop)
    {
        if (!payload.TryGetProperty(prop, out var v)) return "";
        return ElementText(v);
    }

    private static string ElementText(JsonElement v) =>
        v.ValueKind switch
        {
            JsonValueKind.String => v.GetString() ?? "",
            JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False => v.ToString(),
            JsonValueKind.Object or JsonValueKind.Array => v.ToString(),
            _ => ""
        };

    private static string ElementString(JsonElement v) =>
        v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

    private static string CommandText(JsonElement payload)
    {
        if (!payload.TryGetProperty("command", out var c)) return "";
        return c.ValueKind == JsonValueKind.Array
            ? string.Join(" ", c.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.String ? e.GetString() : e.ToString()))
            : c.ToString();
    }

    private async Task<ParsedTranscript> ParseCodexCoreAsync(string filePath)
    {
        var messages = new ObservableCollection<ArchiveMessage>();
        var codeBlocks = new ObservableCollection<CodeBlock>();
        var fallbackMessages = new ObservableCollection<ArchiveMessage>();
        var fallbackCodeBlocks = new ObservableCollection<CodeBlock>();
        var fileId = CodexRolloutFileId(filePath);
        var id = fileId ?? Path.GetFileNameWithoutExtension(filePath);
        var cwd = "";
        var created = "";
        var updated = "";

        var aliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        AddAlias(aliases, fileId);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var fallbackSeen = new HashSet<string>(StringComparer.Ordinal);
        var sawEventMessages = false;
        var sessionMetaAssigned = false;
        var info = new FileInfo(filePath);
        updated = info.LastWriteTimeUtc.ToString("O");
        ArchiveMessage? lastTool = null;   // the function_call awaiting its function_call_output

        // C1: reuse the frozen head result of an already-capped rollout when its capped prefix is provably
        // unchanged, so a growing rollout costs only its tail read. Same guard as Claude's S1 path - a
        // boundary hash at the prefix edge, with the whole prefix re-hashed every FullForwardVerifyEvery
        // cycles to bound how long a middle-of-prefix edit could hide.
        if (_codexForwardCache.TryGetValue(filePath, out var cachedForward)
            && cachedForward.CreationUtc == info.CreationTimeUtc
            && info.Length >= cachedForward.ReadBytes)
        {
            var verifyDue = cachedForward.VerifyCountdown <= 0;
            var verifyFull = verifyDue && cachedForward.ReadBytes <= FullForwardVerifyMaxBytes;
            var guardOk = verifyFull
                ? PrefixMatches(filePath, cachedForward.ReadBytes, cachedForward.PrefixHash)
                : BoundaryMatches(filePath, cachedForward.ReadBytes, cachedForward.BoundaryHash);
            if (guardOk)
            {
                var reused = FinishCappedCodex(filePath, info, cachedForward);
                if (reused is not null)
                {
                    CodexForwardCacheHits++;
                    _codexForwardCache[filePath] = cachedForward with
                    {
                        VerifyCountdown = verifyDue
                            ? FullForwardVerifyEvery
                            : cachedForward.VerifyCountdown - 1,
                    };
                    return reused;
                }
            }
        }

        using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var streamReader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var reader = new BoundedTextLineReader(
            streamReader,
            MaxLineChars,
            discardOversizedLine: true);
        var lineCount = 0;
        var hitLineCap = false;
        while (true)
        {
            // Stop on lines OR bytes, exactly like the Claude forward pass: a live Codex rollout can hold
            // fewer than MaxLinesPerSession lines and still be tens of MB, and such a file was re-read in
            // full on every cycle because it never tripped the line cap. stream.Position is the underlying
            // file position (a few KB ahead of the decoded line, immaterial against a multi-MB budget).
            if (++lineCount > MaxLinesPerSession || stream.Position > CodexForwardReadBudgetBytes)
            {
                hitLineCap = true;
                break;
            }
            string? line;
            try { line = await reader.ReadLineAsync(); }
            catch (InvalidDataException) { continue; }
            if (line is null) break;
            if (string.IsNullOrWhiteSpace(line)) continue;
            if (line.Length > MaxLineChars) { continue; }
            JsonDocument doc;
            // A partial/malformed line — common at the tail of an in-progress rollout, i.e. the
            // very session you most want to resume — must not discard the whole file. Skip the line,
            // but keep the source unstamped when that bad line is the tail so the next scan retries it.
            try { doc = JsonDocument.Parse(line); } catch { continue; }
            using (doc)
            {
                var root = doc.RootElement;
                var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                if (string.IsNullOrWhiteSpace(created)) created = timestamp;
                if (!string.IsNullOrWhiteSpace(timestamp)) updated = timestamp;

                if (root.TryGetProperty("payload", out var payload))
                {
                    // The resumable Codex thread id comes from the first session_meta header. In
                    // fork/subagent rollouts, payload.id and the rollout filename can be the current
                    // child while session_id is the parent; later embedded parent metas are aliases only.
                    var rootType = root.TryGetProperty("type", out var rtProp) ? ElementString(rtProp) : null;
                    if (rootType == "session_meta")
                    {
                        var sid = payload.TryGetProperty("session_id", out var sidProp) ? ElementString(sidProp) : null;
                        var mid = payload.TryGetProperty("id", out var midProp) ? ElementString(midProp) : null;
                        AddAlias(aliases, sid);
                        AddAlias(aliases, mid);
                        if (!sessionMetaAssigned)
                        {
                            var canonical = CodexCanonicalSessionId(fileId, sid, mid);
                            if (!string.IsNullOrWhiteSpace(canonical))
                            {
                                id = canonical!;
                                sessionMetaAssigned = true;
                            }
                            if (sessionMetaAssigned
                                && payload.TryGetProperty("cwd", out var metaCwdProp)
                                && ElementString(metaCwdProp) is { Length: > 0 } metaCwd)
                                cwd = metaCwd;
                        }
                        if (payload.TryGetProperty("forked_from_id", out var forkProp) && ElementString(forkProp) is { Length: > 0 } fork)
                        {
                            AddAlias(aliases, fork);
                        }
                    }
                    if (string.IsNullOrWhiteSpace(cwd)
                        && payload.TryGetProperty("cwd", out var cwdProp)
                        && ElementString(cwdProp) is { Length: > 0 } cw) cwd = cw;

                    var pType = payload.TryGetProperty("type", out var typeProp) ? ElementString(typeProp) : null;
                    if (rootType == "event_msg")
                    {
                        // Clean turn-level text. We take user/assistant text ONLY from event_msg; the
                        // parallel response_item "message" lines are the same text again (different
                        // timestamps) and are what made every turn show up twice.
                        if (pType is "user_message" or "agent_message")
                        {
                            sawEventMessages = true;
                            var role = pType == "agent_message" ? "assistant" : "user";
                            var text = Field(payload, "message");
                            AddMessage(messages, codeBlocks, role, text, timestamp, seen);
                        }
                    }
                    else if (rootType == "response_item")
                    {
                        // Tool calls become one compact, collapsible step (command + its output), not a
                        // wall of separate bubbles. response_item "message"/"reasoning" are skipped.
                        if (pType == "function_call")
                        {
                            var name = Field(payload, "name");
                            if (string.IsNullOrWhiteSpace(name)) name = "tool";
                            lastTool = AddToolStep(messages, name, ExtractToolCommand(payload), timestamp);
                        }
                        else if (pType == "function_call_output" && lastTool is not null)
                        {
                            var output = Field(payload, "output");
                            lastTool.ToolOutput = CapDisplayText(output, 4000);
                        }
                        else if (pType == "message")
                        {
                            var role = Field(payload, "role");
                            if (string.IsNullOrWhiteSpace(role)) role = "message";
                            if (IsIndexedRole(role)) AddMessage(fallbackMessages, fallbackCodeBlocks, role, ExtractContent(payload), timestamp, fallbackSeen);
                        }
                    }
                }
            }
        }

        try { PerfCounters.TranscriptBytesRead(stream.Position); } catch { }

        if (!sawEventMessages && fallbackMessages.Count > 0)
        {
            var merged = fallbackMessages
                .Concat(messages.Where(m => m.EffectiveKind == "tool"))
                .OrderBy(m => m.Timestamp, StringComparer.Ordinal)
                .ToList();
            messages = new ObservableCollection<ArchiveMessage>(merged);
            codeBlocks = new ObservableCollection<CodeBlock>(fallbackCodeBlocks.Concat(merged.SelectMany(m => m.CodeBlocks)));
        }

        // Title + first-user come from the HEAD (captured before any tail swap) so a long chat keeps its
        // real opening prompt even when we show its recent tail.
        var titleSeed = messages.FirstOrDefault(m => m.Role == "user" && IsTitleCandidate(m.Text))?.Text;
        var firstUser = FirstUserText(messages);
        var totalMessages = messages.Count;

        // Forward-pass snapshot for the C1 cache, taken BEFORE the tail read overrides cwd/updated - the
        // cache stores the values frozen once the rollout is capped.
        var fwdCreated = created;
        var fwdCwd = cwd;
        var fwdUpdated = updated;
        var forwardReadBytes = stream.Position;

        // A huge rollout was truncated at the head cap — the reader would then show the OLDEST turns, not
        // the recent ones (the "transcript stale from 3 days ago" bug). Re-read the FILE TAIL and swap in
        // the recent messages, exactly like the Claude parser does. Head-derived meta/title stay put.
        if (hitLineCap)
        {
            var tail = ParseCodexTail(filePath, info);
            if (tail.messages.Count > 0)
            {
                messages = tail.messages;
                codeBlocks = tail.codeBlocks;
                if (string.IsNullOrWhiteSpace(cwd) && !string.IsNullOrWhiteSpace(tail.cwd)) cwd = tail.cwd;
                if (!string.IsNullOrWhiteSpace(tail.updated)) updated = tail.updated;
                _codexForwardCache[filePath] = new CodexCappedForward(
                    id, fwdCreated, fwdCwd, fwdUpdated,
                    new HashSet<string>(aliases, StringComparer.OrdinalIgnoreCase),
                    totalMessages, firstUser, titleSeed,
                    info.CreationTimeUtc, forwardReadBytes, HashPrefix(filePath, forwardReadBytes),
                    HashBoundary(filePath, forwardReadBytes), FullForwardVerifyEvery);
                CodexForwardCacheStores++;
            }
        }

        if (string.IsNullOrWhiteSpace(created)) created = info.CreationTimeUtc.ToString("O");
        if (string.IsNullOrWhiteSpace(updated)) updated = info.LastWriteTimeUtc.ToString("O");

        // Title comes from the first prompt, captured from the HEAD before any tail swap (so a long chat
        // keeps its real opening title).
        var title = CleanFallbackTitle(titleSeed ?? Path.GetFileNameWithoutExtension(filePath));
        return new ParsedTranscript(messages, codeBlocks, id, title, created, updated, cwd, aliases, totalMessages, "codex", firstUser);
    }

    // Thin wrapper: full Codex parse, then trim to the recent-message window for the in-app reader.
    private async Task<ArchiveSession> ParseJsonlAsync(string filePath)
    {
        var p = await ParseCodexCoreAsync(filePath);
        var (messages, codeBlocks) = KeepRecentWindow(p.Messages, p.CodeBlocks);
        return new ArchiveSession
        {
            Id = p.Id,
            Title = p.Title,
            SourcePath = filePath,
            Aliases = new ObservableCollection<string>(p.Aliases.Where(a => !string.Equals(a, p.Id, StringComparison.OrdinalIgnoreCase))),
            CreatedAt = p.Created,
            UpdatedAt = p.Updated,
            Workspace = string.IsNullOrWhiteSpace(p.Cwd) ? "Unknown workspace" : p.Cwd,
            WorkspaceName = string.IsNullOrWhiteSpace(p.Cwd) ? "Unknown" : Path.GetFileName(p.Cwd.TrimEnd('\\', '/')),
            Model = "codex",
            Tool = "codex",
            Messages = messages,
            CodeBlocks = codeBlocks,
            MessageCount = p.Total,
            ContentLoaded = true,
            Text = CapText(string.Join("\n\n", messages.Select(m => m.Text))),
            LastUserMessage = LastUserText(p.Messages),
            FirstUserMessage = p.FirstUser,
            UserMessageCount = CountUserPrompts(filePath, p.Tool),
            Tags = new ObservableCollection<string>(codeBlocks.Count > 0 ? new[] { "archive", "code" } : new[] { "archive" })
        };
    }

    private static void AddAlias(HashSet<string> aliases, string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return;
        var trimmed = value.Trim();
        if (IsAliasToken(trimmed)) aliases.Add(trimmed);
    }

    private static void AddAlias(ObservableCollection<string> aliases, string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return;
        var trimmed = value.Trim();
        if (IsAliasToken(trimmed) && !aliases.Contains(trimmed, StringComparer.OrdinalIgnoreCase)) aliases.Add(trimmed);
    }

    private static string? CodexRolloutFileId(string filePath)
    {
        var stem = Path.GetFileNameWithoutExtension(filePath);
        var match = Regex.Match(stem, @"(?:^|-)(" + UuidPattern + @")$");
        return match.Success ? match.Groups[1].Value : null;
    }

    private const string UuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

    private static string? CodexCanonicalSessionId(string? fileId, string? sessionId, string? metaId)
    {
        if (!string.IsNullOrWhiteSpace(fileId))
        {
            if (string.Equals(metaId, fileId, StringComparison.OrdinalIgnoreCase)) return metaId;
            if (string.Equals(sessionId, fileId, StringComparison.OrdinalIgnoreCase)) return sessionId;
            return fileId;
        }
        return !string.IsNullOrWhiteSpace(metaId) ? metaId : sessionId;
    }

    // Incremental parse for a capped Claude transcript. A live gateway transcript grows to hundreds of
    // MB, but the forward pass stops after MaxLinesPerSession lines and the tail read only ever needs the
    // newest lines - and those first lines never change under append. So we cache the forward result and
    // the tail window and, while the regions they depend on are provably unchanged, pay only for the
    // bytes appended since the last cycle instead of re-reading tens of MB per sync.
    //
    // The guard is a boundary hash at each cached region's edge (a few KB), plus an unchanged creation time
    // and a length that never shrank. The forward prefix is hashed in full once, at cold; a boundary hash
    // cannot see a surgical edit to the middle of an already-verified region, so every
    // FullForwardVerifyEvery cycles the whole prefix is re-hashed to bound how long such an edit hides.
    private const int BoundaryHashBytes = 2 * 1024;
    private const int FullForwardVerifyEvery = 30;

    private sealed record ClaudeCappedForward(
        string Created, string Cwd, string Summary, string Updated,
        string ForwardCustom, string ForwardAi,
        int Total, string FirstUser, string? TitleSeed,
        DateTime CreationUtc, long ReadBytes, byte[] PrefixHash, byte[] BoundaryHash, int VerifyCountdown);

    private sealed record TailWindowCache(
        DateTime CreationUtc, DateTime CachedUtc, long EndOffset, byte[] Window, byte[] Boundary);

    // The tail-window cache lets a later cycle re-read only the bytes a transcript appended instead of
    // its last several MB. That is a real win, but each entry holds up to 8 MB of raw window and the
    // dictionary used to be unbounded - one entry per distinct file ever parsed, retained for the life
    // of the process. Measured live: ~68 MB of windows for eight files, all of which had already stopped
    // changing. It is a cache for files being written RIGHT NOW, so it is now bounded both by age (a
    // changed-then-quiet file falls out after ten minutes) and by total bytes.
    // 20 MB is chosen against what the budget is FOR: two 8 MB windows for the two giant live transcripts
    // plus their boundaries and a tail of small files. 32 MB retained a third cold window for a file that
    // had already stopped changing, which is 12 MB of resident memory no read ever paid back.
    internal const long TailWindowCacheBudgetBytes = 20L * 1024 * 1024;
    private const int TailWindowCacheMaxEntries = 48;
    private static readonly TimeSpan TailWindowCacheTtl = TimeSpan.FromMinutes(10);
    private readonly object _tailWindowGate = new();
    private long _tailWindowBytes;

    private static long TailWindowSize(TailWindowCache cache) => cache.Window.Length + cache.Boundary.Length;

    private void RememberTailWindow(string path, TailWindowCache value)
    {
        var now = DateTime.UtcNow;
        lock (_tailWindowGate)
        {
            if (_tailWindowCache.TryRemove(path, out var previous))
                _tailWindowBytes -= TailWindowSize(previous);
            _tailWindowCache[path] = value;
            _tailWindowBytes += TailWindowSize(value);

            var overBudget = _tailWindowCache.Count > TailWindowCacheMaxEntries
                             || _tailWindowBytes > TailWindowCacheBudgetBytes;
            if (!overBudget) return;

            // Oldest first. Expired windows always go (they are for files that stopped being written);
            // beyond that, evict until the byte and entry bounds hold again.
            foreach (var entry in _tailWindowCache.ToArray().OrderBy(e => e.Value.CachedUtc))
            {
                overBudget = _tailWindowCache.Count > TailWindowCacheMaxEntries
                             || _tailWindowBytes > TailWindowCacheBudgetBytes;
                var expired = now - entry.Value.CachedUtc >= TailWindowCacheTtl;
                if (!overBudget && !expired) continue;
                if (_tailWindowCache.TryRemove(entry.Key, out var removed))
                    _tailWindowBytes -= TailWindowSize(removed);
            }
            if (_tailWindowBytes < 0) _tailWindowBytes = 0;
        }
    }

    private readonly ConcurrentDictionary<string, ClaudeCappedForward> _claudeForwardCache =
        new(StringComparer.OrdinalIgnoreCase);
    // The Codex equivalent. Its frozen values are the head-derived identity: the canonical id and its
    // aliases (from session_meta), cwd, created, the head message count, the first user prompt and the
    // title seed. The tail swap only ever replaces the message window and (when the head found none) cwd
    // and updated, so everything else is captured before the swap and reused verbatim.
    private sealed record CodexCappedForward(
        string Id, string Created, string Cwd, string Updated, HashSet<string> Aliases,
        int Total, string FirstUser, string? TitleSeed,
        DateTime CreationUtc, long ReadBytes, byte[] PrefixHash, byte[] BoundaryHash, int VerifyCountdown);

    private readonly ConcurrentDictionary<string, CodexCappedForward> _codexForwardCache =
        new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, TailWindowCache> _tailWindowCache =
        new(StringComparer.OrdinalIgnoreCase);

    // Test seams: how often the S1 fast path was taken vs a capped result stored, so a test can prove
    // the incremental path actually ran (and that the guard rejected a rewritten file).
    internal int ClaudeForwardCacheHits;
    internal int ClaudeForwardCacheStores;
    internal int CodexForwardCacheHits;
    internal int CodexForwardCacheStores;
    // Bytes the tail window reader actually pulled off disk, and how often a previous window was reused.
    // Test seams so a test can prove a small append costs a small read.
    internal static long TailBytesRead;
    internal static long TailWindowCacheHits;
    // How many rows, and how much title payload, a title load materialised from the codex state db's
    // `threads` table. A merge only needs the titles of the sessions it imported, so both must stay
    // proportional to that set - not to the table. (The live table is ~63 MB across ~3,600 rows; reading
    // it whole on every merge was a ~45 MB read burst every ~14 s.)
    internal int ThreadTitleRowsRead;
    internal long ThreadTitleBytesRead;
    // Test seam: how many frozen repair-backup index files a title load actually parsed. They are
    // immutable, so this must stay flat across merge cycles rather than grow with them.
    internal int BackupIndexFilesRead;

    private static byte[] HashRange(string path, long start, int count)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(1 << 20);
        try
        {
            fs.Seek(Math.Max(0, start), SeekOrigin.Begin);
            var remaining = count;
            var total = 0;
            while (remaining > 0)
            {
                var got = fs.Read(buffer, 0, Math.Min(buffer.Length, remaining));
                if (got <= 0) break;
                sha.AppendData(buffer, 0, got);
                remaining -= got;
                total += got;
            }
            PerfCounters.TranscriptBytesRead(total);
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
        return sha.GetHashAndReset();
    }

    private static byte[] HashPrefix(string path, long bytes) =>
        HashRange(path, 0, (int)Math.Min(Math.Max(0, bytes), int.MaxValue));

    private static byte[] HashBoundary(string path, long endOffset)
    {
        var start = Math.Max(0, endOffset - BoundaryHashBytes);
        return HashRange(path, start, (int)Math.Min(endOffset - start, BoundaryHashBytes));
    }

    private static bool PrefixMatches(string path, long bytes, byte[] expected)
    {
        try { return HashPrefix(path, bytes).AsSpan().SequenceEqual(expected); }
        catch { return false; }
    }

    private static bool BoundaryMatches(string path, long endOffset, byte[] expected)
    {
        try { return HashBoundary(path, endOffset).AsSpan().SequenceEqual(expected); }
        catch { return false; }
    }

    // Rebuild the ParsedTranscript from cached forward values plus a fresh tail read, mirroring the
    // tail branch of ParseClaudeCoreAsync exactly. Null when the tail is unreadable this cycle, so the
    // caller falls back to a full parse rather than publish a message-less session.
    private ParsedTranscript? FinishCappedClaude(string filePath, FileInfo info, ClaudeCappedForward cached)
    {
        var tail = ParseClaudeTail(filePath, info);
        if (tail.messages.Count == 0) return null;

        var cwd = cached.Cwd;
        var summary = cached.Summary;
        var updated = cached.Updated;
        if (!string.IsNullOrWhiteSpace(tail.cwd)) cwd = tail.cwd;
        if (!string.IsNullOrWhiteSpace(tail.summary)) summary = tail.summary;
        if (!string.IsNullOrWhiteSpace(tail.updated)) updated = tail.updated;

        var created = string.IsNullOrWhiteSpace(cached.Created) ? info.CreationTimeUtc.ToString("O") : cached.Created;
        var titleSeed = FirstMeaningfulUserText(tail.messages);
        var (tailCustom, tailAi) = ClaudeTailTitle(filePath, tail.window);
        var customName = !string.IsNullOrWhiteSpace(tailCustom) ? tailCustom : cached.ForwardCustom;
        var aiName = UsableTitle(tailAi) ? tailAi! : cached.ForwardAi;
        var titleSource =
            !string.IsNullOrWhiteSpace(customName) ? customName! :
            UsableTitle(aiName) ? aiName :
            UsableTitle(summary) ? summary :
            cached.TitleSeed ?? titleSeed ?? Path.GetFileNameWithoutExtension(filePath);
        return new ParsedTranscript(tail.messages, tail.codeBlocks,
            Path.GetFileNameWithoutExtension(filePath), CleanTitle(titleSource), created, updated, cwd,
            new HashSet<string>(StringComparer.OrdinalIgnoreCase), cached.Total, "claude", cached.FirstUser);
    }

    // The Codex counterpart of FinishCappedClaude. Rebuilds the transcript from the frozen head values
    // plus a fresh tail read, mirroring the tail branch of ParseCodexCoreAsync exactly - so a reused
    // forward result is byte-for-byte what a cold full parse would have produced. Null when the tail is
    // unreadable this cycle, so the caller falls back to a full parse rather than lose the session.
    private ParsedTranscript? FinishCappedCodex(string filePath, FileInfo info, CodexCappedForward cached)
    {
        var tail = ParseCodexTail(filePath, info);
        if (tail.messages.Count == 0) return null;

        var cwd = cached.Cwd;
        var updated = cached.Updated;
        if (string.IsNullOrWhiteSpace(cwd) && !string.IsNullOrWhiteSpace(tail.cwd)) cwd = tail.cwd;
        if (!string.IsNullOrWhiteSpace(tail.updated)) updated = tail.updated;

        var created = string.IsNullOrWhiteSpace(cached.Created) ? info.CreationTimeUtc.ToString("O") : cached.Created;
        var title = CleanFallbackTitle(cached.TitleSeed ?? Path.GetFileNameWithoutExtension(filePath));
        return new ParsedTranscript(tail.messages, tail.codeBlocks, cached.Id, title, created, updated, cwd,
            cached.Aliases, cached.Total, "codex", cached.FirstUser);
    }

    // Claude Code transcript: one JSON object per line with sessionId/cwd/timestamp and a
    // message{role,content[]}. content is an array of {type:"text",text} blocks (plus tool_use/
    // tool_result we skip for the reader). Mirrors ParseJsonlAsync but for Claude's shape.
    private async Task<ParsedTranscript?> ParseClaudeCoreAsync(string filePath)
    {
        var messages = new ObservableCollection<ArchiveMessage>();
        var codeBlocks = new ObservableCollection<CodeBlock>();
        // The filename IS Claude's resumable session id; the in-line sessionId is shared by a
        // session's sidechain (subagent) files, so we never key off it.
        var id = Path.GetFileNameWithoutExtension(filePath);
        var cwd = "";
        var created = "";
        var summary = "";
        // The chat's own name lives in a custom-title (a rename) or ai-title record, which can sit
        // anywhere in the file. Capture it on this pass, latest wins - the bytes are already being read.
        var forwardCustom = "";
        var forwardAi = "";
        var isSidechain = false;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var toolUseById = new Dictionary<string, ArchiveMessage>(StringComparer.Ordinal);  // tool_use id -> step (output attached from the later tool_result)
        var info = new FileInfo(filePath);
        var updated = info.LastWriteTimeUtc.ToString("O");

        // S1: reuse the frozen forward-pass result of an already-capped transcript when its capped
        // prefix is provably unchanged, so a growing file costs only its tail read. The cheap guard is a
        // boundary hash at the prefix's edge; the whole prefix is re-hashed every FullForwardVerifyEvery
        // cycles to bound how long an edit to the middle of the prefix could go unnoticed.
        if (_claudeForwardCache.TryGetValue(filePath, out var cachedForward)
            && cachedForward.CreationUtc == info.CreationTimeUtc
            && info.Length >= cachedForward.ReadBytes)
        {
            var verifyDue = cachedForward.VerifyCountdown <= 0;
            var verifyFull = verifyDue && cachedForward.ReadBytes <= FullForwardVerifyMaxBytes;
            var guardOk = verifyFull
                ? PrefixMatches(filePath, cachedForward.ReadBytes, cachedForward.PrefixHash)
                : BoundaryMatches(filePath, cachedForward.ReadBytes, cachedForward.BoundaryHash);
            if (guardOk)
            {
                var reused = FinishCappedClaude(filePath, info, cachedForward);
                if (reused is not null)
                {
                    ClaudeForwardCacheHits++;
                    _claudeForwardCache[filePath] = cachedForward with
                    {
                        VerifyCountdown = verifyDue
                            ? FullForwardVerifyEvery
                            : cachedForward.VerifyCountdown - 1,
                    };
                    return reused;
                }
            }
        }

        using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var streamReader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var reader = new BoundedTextLineReader(
            streamReader,
            MaxLineChars,
            discardOversizedLine: true);
        var lineCount = 0;
        var capped = false;
        while (true)
        {
            // Stop on lines OR bytes. The line cap alone never bounded the read: a transcript can hold
            // fewer than MaxLinesPerSession lines and still be tens of MB, and such a file used to be
            // re-parsed in full on every cycle because it never entered the S1 forward cache. stream.Position
            // is the underlying file position, which the reader buffer keeps a few KB ahead of the line
            // being decoded - immaterial against a multi-MB budget.
            if (++lineCount > MaxLinesPerSession || stream.Position > ClaudeForwardReadBudgetBytes)
            {
                capped = true;
                break;
            }
            string? line;
            try { line = await reader.ReadLineAsync(); }
            catch (InvalidDataException) { continue; }
            if (line is null) break;
            if (string.IsNullOrWhiteSpace(line)) continue;
            if (line.Length > MaxLineChars) continue;
            JsonDocument doc;
            try { doc = JsonDocument.Parse(line); } catch { continue; }
            using (doc)
            {
                try
                {
                    var root = doc.RootElement;
                    if (root.TryGetProperty("isSidechain", out var scProp) && scProp.ValueKind == JsonValueKind.True) isSidechain = true;
                    if (root.TryGetProperty("cwd", out var cwdProp) && cwdProp.GetString() is { Length: > 0 } cw) cwd = cw;
                    var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                    if (string.IsNullOrWhiteSpace(created) && !string.IsNullOrWhiteSpace(timestamp)) created = timestamp;
                    if (!string.IsNullOrWhiteSpace(timestamp)) updated = timestamp;

                    var type = root.TryGetProperty("type", out var typeProp) ? typeProp.GetString() : null;
                    // Names are read here, where the whole file streams past, so a rename that a live
                    // session has since buried under output is still seen - the 96KB tail read below
                    // cannot reach one that far back.
                    if (root.TryGetProperty("customTitle", out var ctProp) && ctProp.GetString() is { Length: > 0 } ctValue)
                        forwardCustom = ctValue;
                    else if (root.TryGetProperty("aiTitle", out var aiProp) && aiProp.GetString() is { Length: > 0 } aiValue)
                        forwardAi = aiValue;
                    if (type == "summary" && root.TryGetProperty("summary", out var sumProp))
                    {
                        summary = sumProp.GetString() ?? summary;
                        continue;
                    }
                    if (type != "user" && type != "assistant") continue;
                    if (!root.TryGetProperty("message", out var message)) continue;
                    var role = message.TryGetProperty("role", out var roleProp) ? roleProp.GetString() ?? type : type;
                    if (!IsIndexedRole(role)) continue;
                    ProcessClaudeMessage(message, role, timestamp, messages, codeBlocks, seen, toolUseById);
                }
                catch
                {
                    // One bad line never discards the session.
                }
            }
        }

        try { PerfCounters.TranscriptBytesRead(stream.Position); } catch { }

        // Sidechain (subagent) transcripts aren't independently resumable conversations — skip them
        // so the list shows one entry per real chat instead of hundreds of subagent fragments.
        if (isSidechain) return null;

        var titleSeed = FirstMeaningfulUserText(messages);
        var firstUserClaude = FirstUserText(messages);   // from the HEAD, before any tail swap
        var totalClaude = messages.Count;
        // Forward-pass snapshot for the S1 cache, taken BEFORE the tail read overrides cwd/summary/
        // updated - the cache stores the forward values (the ones frozen once the file is capped).
        var fwdCreated = created;
        var fwdCwd = cwd;
        var fwdSummary = summary;
        var fwdUpdated = updated;
        var forwardReadBytes = stream.Position;
        var tailWindow = Array.Empty<byte>();
        if (capped)
        {
            var tail = ParseClaudeTail(filePath, info);
            if (tail.messages.Count > 0)
            {
                messages = tail.messages;
                codeBlocks = tail.codeBlocks;
                tailWindow = tail.window;
                if (!string.IsNullOrWhiteSpace(tail.cwd)) cwd = tail.cwd;
                if (!string.IsNullOrWhiteSpace(tail.summary)) summary = tail.summary;
                if (!string.IsNullOrWhiteSpace(tail.updated)) updated = tail.updated;
                _claudeForwardCache[filePath] = new ClaudeCappedForward(
                    fwdCreated, fwdCwd, fwdSummary, fwdUpdated, forwardCustom, forwardAi,
                    totalClaude, firstUserClaude, titleSeed,
                    info.CreationTimeUtc, forwardReadBytes, HashPrefix(filePath, forwardReadBytes),
                    HashBoundary(filePath, forwardReadBytes), FullForwardVerifyEvery);
                ClaudeForwardCacheStores++;
            }
        }

        if (string.IsNullOrWhiteSpace(created)) created = info.CreationTimeUtc.ToString("O");
        // The session's real name: a user/agent custom-title wins, then Claude's ai-title, then a
        // summary record, then the first prompt. The tail read comes first because it looks at the very
        // end of the file, so its record is the latest one when it finds anything; what the forward pass
        // saw is the fallback for a name the tail window has scrolled past, which is what a chat renamed
        // while it was still running looks like.
        var (tailCustom, tailAi) = ClaudeTailTitle(filePath, tailWindow);
        var customName = !string.IsNullOrWhiteSpace(tailCustom) ? tailCustom : forwardCustom;
        var aiName = UsableTitle(tailAi) ? tailAi! : forwardAi;
        var titleSource =
            !string.IsNullOrWhiteSpace(customName) ? customName! :
            UsableTitle(aiName) ? aiName :
            UsableTitle(summary) ? summary :
            titleSeed ?? FirstMeaningfulUserText(messages) ?? Path.GetFileNameWithoutExtension(filePath);
        var title = CleanTitle(titleSource);
        return new ParsedTranscript(messages, codeBlocks, id, title, created, updated, cwd,
            new HashSet<string>(StringComparer.OrdinalIgnoreCase), totalClaude, "claude", firstUserClaude);
    }

    // Thin wrapper: full Claude parse (null = sidechain/subagent file), then trim to the reader window.
    private async Task<ArchiveSession?> ParseClaudeSessionAsync(string filePath)
    {
        var p = await ParseClaudeCoreAsync(filePath);
        if (p is null) return null;
        var (messages, codeBlocks) = KeepRecentWindow(p.Messages, p.CodeBlocks);
        return new ArchiveSession
        {
            Id = p.Id,
            Title = p.Title,
            SourcePath = filePath,
            CreatedAt = p.Created,
            UpdatedAt = p.Updated,
            Workspace = string.IsNullOrWhiteSpace(p.Cwd) ? "Unknown workspace" : p.Cwd,
            WorkspaceName = string.IsNullOrWhiteSpace(p.Cwd) ? "Unknown" : Path.GetFileName(p.Cwd.TrimEnd('\\', '/')),
            Model = "claude",
            Tool = "claude",
            Messages = messages,
            CodeBlocks = codeBlocks,
            MessageCount = p.Total,
            ContentLoaded = true,
            Text = CapText(string.Join("\n\n", messages.Select(m => m.Text))),
            LastUserMessage = LastUserText(p.Messages),
            FirstUserMessage = p.FirstUser,
            UserMessageCount = CountUserPrompts(filePath, p.Tool),
            Tags = new ObservableCollection<string>(codeBlocks.Count > 0 ? new[] { "archive", "code" } : new[] { "archive" })
        };
    }

    // Recent-message window for a transcript that overflowed the head line-cap. Returns the last
    // `maxLines` complete lines (capped to `maxBytes`), the raw bytes of that window, and the file offset
    // just past it. A live transcript is appended to between cycles, so the caller passes the previous
    // cycle's window back in and only the bytes appended since it ended are read - the tail cost is the
    // append, not a fixed 8 MB. The window is kept on complete lines only, so a half-written final line is
    // left for the next cycle rather than parsed as a truncated record. Splitting on the raw bytes (rather
    // than a whole-window GetString + Replace + Split) is safe because '\n' is a single byte that can never
    // appear inside a multi-byte UTF-8 sequence.
    private static (List<string> Lines, byte[] Window, long EndOffset) ReadTailWindow(
        string path,
        byte[]? priorWindow,
        long priorEnd,
        int maxBytes,
        int maxLines)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var length = fs.Length;
        var hasPrior = priorWindow is not null && priorEnd >= 0 && priorEnd <= length;
        var readStart = hasPrior ? priorEnd : Math.Max(0, length - maxBytes);
        var toRead = (int)Math.Min(int.MaxValue, length - readStart);
        byte[] delta;
        if (toRead <= 0)
        {
            delta = Array.Empty<byte>();
        }
        else
        {
            delta = new byte[toRead];
            fs.Seek(readStart, SeekOrigin.Begin);
            var read = 0;
            while (read < toRead)
            {
                var got = fs.Read(delta, read, toRead - read);
                if (got <= 0) break;
                read += got;
            }
            if (read < toRead) Array.Resize(ref delta, read);
        }
        PerfCounters.TranscriptBytesRead(delta.Length);
        Interlocked.Add(ref TailBytesRead, delta.Length);

        long combinedStart;
        byte[] combined;
        if (hasPrior)
        {
            combinedStart = priorEnd - priorWindow!.Length;
            combined = new byte[priorWindow.Length + delta.Length];
            Buffer.BlockCopy(priorWindow, 0, combined, 0, priorWindow.Length);
            Buffer.BlockCopy(delta, 0, combined, priorWindow.Length, delta.Length);
        }
        else
        {
            combinedStart = readStart;
            combined = delta;
        }

        // Keep only complete lines, then the last maxLines (and maxBytes) of them.
        var completeLength = Array.LastIndexOf(combined, (byte)'\n') + 1;
        var start = 0;
        // A cold window that began mid-file starts with a partial line; drop it before counting.
        if (!hasPrior && readStart > 0)
        {
            var firstNewline = Array.IndexOf(combined, (byte)'\n');
            if (firstNewline >= 0) start = firstNewline + 1;
        }
        if (completeLength > start)
        {
            var lineCount = 0;
            for (var i = start; i < completeLength; i++)
                if (combined[i] == (byte)'\n') lineCount++;
            var drop = lineCount > maxLines ? lineCount - maxLines : 0;
            for (var i = start; i < completeLength && drop > 0; i++)
            {
                if (combined[i] != (byte)'\n') continue;
                start = i + 1;
                drop--;
            }
            if (completeLength - start > maxBytes) start = completeLength - maxBytes;
            // A byte cap can land mid-line; move the start to the next line boundary so the window never
            // begins with a partial record.
            if (start > 0 && combined[start - 1] != (byte)'\n')
            {
                while (start < completeLength && combined[start] != (byte)'\n') start++;
                if (start < completeLength) start++;
            }
        }
        var windowLength = Math.Max(0, completeLength - start);
        var window = new byte[windowLength];
        Buffer.BlockCopy(combined, start, window, 0, windowLength);

        var lines = new List<string>();
        var lineStart = 0;
        for (var index = 0; index < window.Length; index++)
        {
            if (window[index] != (byte)'\n') continue;
            var lineLength = index - lineStart;
            if (lineLength > 0 && window[lineStart + lineLength - 1] == (byte)'\r') lineLength--;
            lines.Add(Encoding.UTF8.GetString(window, lineStart, lineLength));
            lineStart = index + 1;
        }
        return (lines, window, combinedStart + completeLength);
    }

    // Read a tail window, reusing the previous cycle's window when the file only grew (same creation time,
    // length not shrunk, and the bytes at the window's edge unchanged). That turns the per-cycle tail cost
    // from a fixed 8 MB into just the appended bytes.
    private (List<string> Lines, byte[] Window, long EndOffset) ReadCachedTailWindow(
        string path, FileInfo info, int maxBytes)
    {
        byte[]? prior = null;
        var priorEnd = -1L;
        if (_tailWindowCache.TryGetValue(path, out var cached)
            && DateTime.UtcNow - cached.CachedUtc < TailWindowCacheTtl
            && cached.CreationUtc == info.CreationTimeUtc
            && info.Length >= cached.EndOffset
            && BoundaryMatches(path, cached.EndOffset, cached.Boundary))
        {
            prior = cached.Window;
            priorEnd = cached.EndOffset;
            Interlocked.Increment(ref TailWindowCacheHits);
        }
        var result = ReadTailWindow(path, prior, priorEnd, maxBytes, MaxLinesPerSession);
        RememberTailWindow(path, new TailWindowCache(
            info.CreationTimeUtc, DateTime.UtcNow, result.EndOffset, result.Window,
            HashBoundary(path, result.EndOffset)));
        return result;
    }

    private (ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks, string cwd, string updated)
        ParseCodexTail(string path, FileInfo info)
    {
        var messages = new ObservableCollection<ArchiveMessage>();
        var codeBlocks = new ObservableCollection<CodeBlock>();
        var fallbackMessages = new ObservableCollection<ArchiveMessage>();
        var fallbackCodeBlocks = new ObservableCollection<CodeBlock>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var fallbackSeen = new HashSet<string>(StringComparer.Ordinal);
        var sawEventMessages = false;
        ArchiveMessage? lastTool = null;
        var cwd = "";
        var updated = info.LastWriteTimeUtc.ToString("O");

        try
        {
            var (usable, _, _) = ReadCachedTailWindow(path, info, CodexTailBytes);

            foreach (var line in usable)
            {
                if (string.IsNullOrWhiteSpace(line) || line.Length > MaxLineChars) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(line); } catch { continue; }
                using (doc)
                {
                    try
                    {
                        var root = doc.RootElement;
                        var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                        if (!string.IsNullOrWhiteSpace(timestamp)) updated = timestamp;
                        if (!root.TryGetProperty("payload", out var payload)) continue;
                        var rootType = root.TryGetProperty("type", out var rtProp) ? ElementString(rtProp) : null;
                        if (string.IsNullOrWhiteSpace(cwd) && payload.TryGetProperty("cwd", out var cwdProp) && ElementString(cwdProp) is { Length: > 0 } cw) cwd = cw;
                        var pType = payload.TryGetProperty("type", out var typeProp) ? ElementString(typeProp) : null;
                        if (rootType == "event_msg")
                        {
                            if (pType is "user_message" or "agent_message")
                            {
                                sawEventMessages = true;
                                var role = pType == "agent_message" ? "assistant" : "user";
                                AddMessage(messages, codeBlocks, role, Field(payload, "message"), timestamp, seen);
                            }
                        }
                        else if (rootType == "response_item")
                        {
                            if (pType == "function_call")
                            {
                                var name = Field(payload, "name");
                                if (string.IsNullOrWhiteSpace(name)) name = "tool";
                                lastTool = AddToolStep(messages, name, ExtractToolCommand(payload), timestamp);
                            }
                            else if (pType == "function_call_output" && lastTool is not null)
                            {
                                lastTool.ToolOutput = CapDisplayText(Field(payload, "output"), 4000);
                            }
                            else if (pType == "message")
                            {
                                var role = Field(payload, "role");
                                if (string.IsNullOrWhiteSpace(role)) role = "message";
                                if (IsIndexedRole(role)) AddMessage(fallbackMessages, fallbackCodeBlocks, role, ExtractContent(payload), timestamp, fallbackSeen);
                            }
                        }
                    }
                    catch
                    {
                        // One bad line never discards the tail window.
                    }
                }
            }

            if (!sawEventMessages && fallbackMessages.Count > 0)
            {
                var merged = fallbackMessages
                    .Concat(messages.Where(m => m.EffectiveKind == "tool"))
                    .OrderBy(m => m.Timestamp, StringComparer.Ordinal)
                    .ToList();
                messages = new ObservableCollection<ArchiveMessage>(merged);
                codeBlocks = new ObservableCollection<CodeBlock>(fallbackCodeBlocks.Concat(merged.SelectMany(m => m.CodeBlocks)));
            }
        }
        catch
        {
            // Tail read is best-effort; the head parse already produced a usable (if older) transcript.
        }
        return (messages, codeBlocks, cwd, updated);
    }

    private (ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks, string cwd, string summary, string updated, byte[] window)
        ParseClaudeTail(string path, FileInfo info)
    {
        var messages = new ObservableCollection<ArchiveMessage>();
        var codeBlocks = new ObservableCollection<CodeBlock>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var toolUseById = new Dictionary<string, ArchiveMessage>(StringComparer.Ordinal);
        var cwd = "";
        var summary = "";
        var updated = info.LastWriteTimeUtc.ToString("O");
        var window = Array.Empty<byte>();

        try
        {
            var (usable, readWindow, _) = ReadCachedTailWindow(path, info, ClaudeTailBytes);
            window = readWindow;

            foreach (var line in usable)
            {
                if (string.IsNullOrWhiteSpace(line) || line.Length > MaxLineChars) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(line); } catch { continue; }
                using (doc)
                {
                    try
                    {
                        var root = doc.RootElement;
                        if (root.TryGetProperty("cwd", out var cwdProp) && cwdProp.GetString() is { Length: > 0 } cw) cwd = cw;
                        var timestamp = root.TryGetProperty("timestamp", out var ts) ? ts.GetString() ?? "" : "";
                        if (!string.IsNullOrWhiteSpace(timestamp)) updated = timestamp;

                        var type = root.TryGetProperty("type", out var typeProp) ? typeProp.GetString() : null;
                        if (type == "summary" && root.TryGetProperty("summary", out var sumProp))
                        {
                            summary = sumProp.GetString() ?? summary;
                            continue;
                        }
                        if (type != "user" && type != "assistant") continue;
                        if (!root.TryGetProperty("message", out var message)) continue;
                        var role = message.TryGetProperty("role", out var roleProp) ? roleProp.GetString() ?? type : type;
                        if (!IsIndexedRole(role)) continue;
                        ProcessClaudeMessage(message, role, timestamp, messages, codeBlocks, seen, toolUseById);
                    }
                    catch
                    {
                        // One bad line never discards the tail window.
                    }
                }
            }
        }
        catch
        {
            // Tail parsing is best-effort; the head parse remains usable if this fails.
        }

        return (messages, codeBlocks, cwd, summary, updated, window);
    }

    // Claude message.content is usually an array of typed blocks; keep the readable text ones.
    private static string ExtractClaudeContent(JsonElement message)
    {
        if (!message.TryGetProperty("content", out var content)) return "";
        if (content.ValueKind == JsonValueKind.String) return content.GetString() ?? "";
        if (content.ValueKind != JsonValueKind.Array) return "";
        var builder = new StringBuilder();
        foreach (var item in content.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String) { builder.AppendLine(item.GetString()); continue; }
            if (item.ValueKind != JsonValueKind.Object) continue;
            var itemType = item.TryGetProperty("type", out var it) ? it.GetString() : null;
            if (itemType == "text" && item.TryGetProperty("text", out var text)) builder.AppendLine(text.GetString());
            else if (itemType == "tool_result" && item.TryGetProperty("content", out var tr))
            {
                if (tr.ValueKind == JsonValueKind.String) builder.AppendLine(tr.GetString());
            }
        }
        return builder.ToString();
    }

    // Parse one Claude message into clean chat entries: text becomes a bubble; each tool_use becomes a
    // compact tool step (with its output attached from the later tool_result); a message that is only a
    // tool_result is NOT shown as a bubble (its output rides on the tool step). This is what turns a
    // wall of tool dumps into a readable conversation.
    private static void ProcessClaudeMessage(JsonElement message, string role, string timestamp,
        ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks,
        HashSet<string> seen, Dictionary<string, ArchiveMessage> toolUseById)
    {
        if (!message.TryGetProperty("content", out var content)) return;
        if (content.ValueKind == JsonValueKind.String)
        {
            AddMessage(messages, codeBlocks, role, content.GetString() ?? "", timestamp, seen);
            return;
        }
        if (content.ValueKind != JsonValueKind.Array) return;

        var textSb = new StringBuilder();
        void FlushText()
        {
            if (textSb.Length == 0) return;
            AddMessage(messages, codeBlocks, role, textSb.ToString(), timestamp, seen);
            textSb.Clear();
        }

        foreach (var item in content.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String) { textSb.AppendLine(item.GetString()); continue; }
            if (item.ValueKind != JsonValueKind.Object) continue;
            var itemType = item.TryGetProperty("type", out var it) ? it.GetString() : null;
            if (itemType == "text" && item.TryGetProperty("text", out var t))
            {
                textSb.AppendLine(t.GetString());
            }
            else if (itemType == "tool_use")
            {
                FlushText();   // keep order: any text before the call shows first
                var name = item.TryGetProperty("name", out var nm) ? nm.GetString() ?? "tool" : "tool";
                var step = AddToolStep(messages, name, ClaudeToolCommand(item), timestamp);
                if (item.TryGetProperty("id", out var idp) && idp.GetString() is { Length: > 0 } tid) toolUseById[tid] = step;
            }
            else if (itemType == "tool_result")
            {
                var outText = ExtractToolResultText(item);
                if (item.TryGetProperty("tool_use_id", out var tup) && tup.GetString() is { Length: > 0 } tuid
                    && toolUseById.TryGetValue(tuid, out var step))
                    step.ToolOutput = CapDisplayText(outText, 4000);
                // a tool_result with no matching call is dropped (it's noise, not a chat turn)
            }
        }
        FlushText();
    }

    // A short label for a Claude tool call from its input (the command / file / pattern it acted on).
    private static string ClaudeToolCommand(JsonElement toolUse)
    {
        if (!toolUse.TryGetProperty("input", out var input) || input.ValueKind != JsonValueKind.Object) return "";
        foreach (var key in new[] { "command", "file_path", "path", "pattern", "url", "query", "prompt" })
            if (input.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { Length: > 0 } s)
                return s;
        return CapDisplayText(input.ToString(), 400);
    }

    private static string ExtractToolResultText(JsonElement item)
    {
        if (!item.TryGetProperty("content", out var c)) return "";
        if (c.ValueKind == JsonValueKind.String) return c.GetString() ?? "";
        if (c.ValueKind != JsonValueKind.Array) return "";
        var sb = new StringBuilder();
        foreach (var b in c.EnumerateArray())
            if (b.ValueKind == JsonValueKind.Object && b.TryGetProperty("text", out var t)) sb.AppendLine(t.GetString());
        return sb.ToString();
    }

    private static bool IsIndexedRole(string role)
    {
        return role.Equals("user", StringComparison.OrdinalIgnoreCase)
            || role.Equals("assistant", StringComparison.OrdinalIgnoreCase);
    }

    private static void AddMessage(ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks, string role, string text, string timestamp, HashSet<string> seen)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        var capped = text.Length > 4000 ? text[..4000] + "\n\n[Truncated in native index.]" : text;
        var duplicateKey = $"{role}\n{timestamp}\n{capped}";
        if (!seen.Add(duplicateKey)) return;
        var blocks = ExtractCodeBlocks(capped);
        foreach (var block in blocks) codeBlocks.Add(block);
        messages.Add(new ArchiveMessage
        {
            Id = Guid.NewGuid().ToString("N")[..12],
            Role = role,
            Text = capped,
            Timestamp = timestamp,
            CodeBlocks = new ObservableCollection<CodeBlock>(blocks)
        });
    }

    // A consolidated tool step: one command + (later) its output, rendered as a single collapsible line
    // instead of separate bubbles.
    private static ArchiveMessage AddToolStep(ObservableCollection<ArchiveMessage> messages, string name, string command, string timestamp)
    {
        var step = new ArchiveMessage
        {
            Id = Guid.NewGuid().ToString("N")[..12],
            Role = "tool",
            Kind = "tool",
            ToolName = FriendlyToolName(name),
            Text = CapDisplayText(command, 1200),
            Timestamp = timestamp
        };
        messages.Add(step);
        return step;
    }

    private static string FriendlyToolName(string name) => name switch
    {
        "shell_command" or "shell" or "exec_command" or "local_shell" => "shell",
        "apply_patch" or "edit_file" or "write_file" => "edit",
        "read_file" or "view" => "read",
        "update_plan" => "plan",
        _ => string.IsNullOrWhiteSpace(name) ? "tool" : name
    };

    // Codex tool args arrive as a JSON string, e.g. {"command":["bash","-lc","..."]} or {"path":"..."}.
    private static string ExtractToolCommand(JsonElement payload)
    {
        if (!payload.TryGetProperty("arguments", out var argsProp)) return "";
        var raw = ElementText(argsProp);
        try
        {
            using var d = JsonDocument.Parse(raw);
            var r = d.RootElement;
            if (r.TryGetProperty("command", out var c))
            {
                if (c.ValueKind == JsonValueKind.Array)
                    return string.Join(" ", c.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.String ? e.GetString() : e.ToString()));
                if (c.ValueKind == JsonValueKind.String) return c.GetString() ?? raw;
            }
            if (r.TryGetProperty("path", out var p) && p.ValueKind == JsonValueKind.String) return p.GetString() ?? raw;
        }
        catch { }
        return raw;
    }

    private static string CapDisplayText(string s, int max) =>
        string.IsNullOrEmpty(s) || s.Length <= max ? s : s[..max] + "\n…(truncated)";

    // Trim a parsed transcript to its most recent messages so a long chat opens on its latest turns
    // (memory stays bounded). Code blocks follow the kept messages. The caller captures the title from
    // the full list BEFORE calling this, so trimming never loses the opening prompt.
    private static (ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks)
        KeepRecentWindow(ObservableCollection<ArchiveMessage> messages, ObservableCollection<CodeBlock> codeBlocks)
    {
        if (messages.Count <= RecentMessageWindow) return (messages, codeBlocks);
        var keep = messages.Skip(messages.Count - RecentMessageWindow).ToList();
        return (new ObservableCollection<ArchiveMessage>(keep),
                new ObservableCollection<CodeBlock>(keep.SelectMany(m => m.CodeBlocks)));
    }

    // The latest custom-title / ai-title record in a Claude transcript. Renames are appended at the file
    // TAIL (often far past the message window), so the forward parse misses them; this is how the reader
    // and list show the real session name instead of the first prompt. When the tail window is already in
    // hand it is scanned directly - it reaches further back than the old fixed 96KB read and costs no I/O;
    // only a caller without a window falls back to reading the last 96KB.
    private static (string? custom, string? ai) ClaudeTailTitle(string path, byte[]? window)
    {
        try
        {
            byte[] buf;
            if (window is { Length: > 0 })
            {
                buf = window;
            }
            else
            {
                using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                var n = (int)Math.Min(fs.Length, 96 * 1024);
                if (n <= 0) return (null, null);
                fs.Seek(-n, SeekOrigin.End);
                buf = new byte[n];
                var read = fs.Read(buf, 0, n);
                if (read < n) Array.Resize(ref buf, read);
            }
            string? custom = null, ai = null;
            foreach (var line in Encoding.UTF8.GetString(buf).Split('\n'))
            {
                if (line.IndexOf("Title", StringComparison.Ordinal) < 0) continue;
                try
                {
                    using var d = JsonDocument.Parse(line);
                    var r = d.RootElement;
                    if (r.TryGetProperty("customTitle", out var cu) && cu.GetString() is { Length: > 0 } cuv) custom = cuv;       // latest wins
                    else if (r.TryGetProperty("aiTitle", out var at) && at.GetString() is { Length: > 0 } atv) ai = atv;
                }
                catch { }
            }
            return (custom, ai);
        }
        catch { return (null, null); }
    }

    // A stored title that reads as harness plumbing is a leftover from the store's earlier title rule,
    // which took the first user turn verbatim - and for a compacted chat that turn IS the compaction
    // preamble, while a skill run's first turn is the injected skill body. Titles persist and are
    // re-derived only when a transcript is re-parsed, so a chat nobody writes to again would show the
    // wrong name forever. Re-derive the name the way that chat's own parser would, read on a worker.
    // Measured on the live store: 68 of 9,754 titles, so this is a short pass over a handful of files.
    private async Task<List<(ArchiveSession Session, string Title)>> RepairMachineAuthoredTitlesAsync(
        CancellationToken cancellationToken)
    {
        var repaired = new List<(ArchiveSession, string)>();
        foreach (var session in Store.Sessions.Values)
        {
            if (!IsMachineUserText(session.Title)) continue;
            var path = session.SourcePath;
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) continue;
            cancellationToken.ThrowIfCancellationRequested();
            var tool = string.IsNullOrWhiteSpace(session.Tool) || session.Tool == "auto" ? DetectTool(path) : session.Tool;
            if (string.Equals(tool, "claude", StringComparison.OrdinalIgnoreCase))
            {
                if (ClaudeHeadTitle(path) is { } seed) repaired.Add((session, CleanTitle(seed)));
                continue;
            }
            // Codex names a chat after the first prompt too, but the prompt lives in the rollout's
            // session_meta/event_msg payloads, so re-parsing those few files reuses the parser's own rule
            // instead of keeping a second copy of the format. The guard above means only sessions still
            // holding a machine title are read at all.
            try
            {
                var parsed = await ParseCodexCoreAsync(path);
                if (!IsMachineUserText(parsed.Title)) repaired.Add((session, parsed.Title));
            }
            catch
            {
                // An unreadable rollout keeps its stored title; the list is not worth failing a load over.
            }
        }
        return repaired;
    }

    // The earliest user turn in the file that reads like something a person typed: the head-side twin of
    // the parser's titleSeed, read directly so a stored title can be corrected without a re-parse. Falls
    // back to the filename exactly as the parser does, so a corrected title is the one the next re-parse
    // would produce and the row cannot change twice.
    private static string? ClaudeHeadTitle(string path)
    {
        try
        {
            var messages = new ObservableCollection<ArchiveMessage>();
            var codeBlocks = new ObservableCollection<CodeBlock>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var toolUseById = new Dictionary<string, ArchiveMessage>(StringComparer.Ordinal);
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var streamReader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            var reader = new BoundedTextLineReader(streamReader, MaxLineChars, discardOversizedLine: true);
            for (var lineCount = 0; lineCount < MaxLinesPerSession; lineCount++)
            {
                if (stream.Position > MaxTitleHeadBytes) break;
                string? line;
                try { line = reader.ReadLine(); }
                catch (InvalidDataException) { continue; }
                if (line is null) break;
                if (string.IsNullOrWhiteSpace(line) || line.Length > MaxLineChars) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(line); } catch { continue; }
                using (doc)
                {
                    var root = doc.RootElement;
                    var type = root.TryGetProperty("type", out var typeProp) ? typeProp.GetString() : null;
                    if (type != "user" && type != "assistant") continue;
                    if (!root.TryGetProperty("message", out var message)) continue;
                    var role = message.TryGetProperty("role", out var roleProp) ? roleProp.GetString() ?? type : type;
                    if (!IsIndexedRole(role)) continue;
                    ProcessClaudeMessage(message, role, "", messages, codeBlocks, seen, toolUseById);
                }
                if (FirstMeaningfulUserText(messages) is { } seed) return seed;
            }
            // Nothing a person typed in the head (a chat that is only an injected skill run, say): the
            // parser answers with the filename, and so does this, so the two agree.
            return messages.Count == 0 ? null : Path.GetFileNameWithoutExtension(path);
        }
        catch { return null; }
    }

    // A title has to read as a name for the chat, so a name that is really harness plumbing counts as
    // absent and the next source in the chain wins. `tailCustom` is deliberately exempt: that is a name
    // the user typed, and it is theirs to keep.
    private static bool UsableTitle(string? text) =>
        !string.IsNullOrWhiteSpace(text) && !IsMachineUserText(text);

    private void RemoveBundledSampleSessions(HashSet<string> importedIds)
    {
        var sampleIds = Store.Sessions.Values
            .Where(session => !importedIds.Contains(session.Id))
            .Where(session =>
                session.SourcePath.Contains("sample-sessions", StringComparison.OrdinalIgnoreCase)
                || session.SourcePath.Contains("data\\fixtures", StringComparison.OrdinalIgnoreCase)
                || session.SourcePath.Contains("data/fixtures", StringComparison.OrdinalIgnoreCase))
            .Select(session => session.Id)
            .ToList();

        foreach (var id in sampleIds)
        {
            Store.Sessions.Remove(id);
        }
    }

    private static string ExtractContent(JsonElement payload)
    {
        if (!payload.TryGetProperty("content", out var content)) return "";
        if (content.ValueKind == JsonValueKind.String) return content.GetString() ?? "";
        if (content.ValueKind != JsonValueKind.Array) return content.ToString();
        var builder = new StringBuilder();
        foreach (var item in content.EnumerateArray())
        {
            // Array items can be primitives, not just objects — TryGetProperty would throw on those.
            if (item.ValueKind == JsonValueKind.String) { builder.AppendLine(item.GetString()); continue; }
            if (item.ValueKind != JsonValueKind.Object) continue;
            if (item.TryGetProperty("text", out var text)) builder.AppendLine(text.GetString());
            else if (item.TryGetProperty("input_text", out var input)) builder.AppendLine(input.GetString());
            else if (item.TryGetProperty("output_text", out var output)) builder.AppendLine(output.GetString());
        }
        return builder.ToString();
    }

    // Every tag here is machine-authored content that arrives as a user turn but is not something the
    // person typed: IDE/environment preambles, reminders, slash-command plumbing, and the harness's own
    // task notifications. Measured over the live corpus, task-notification alone is 11.5k of 37.6k user
    // turns, so leaving any of these in makes the "chat" reader look like a log rather than a conversation.
    private static readonly Regex NoiseBlocks = new(
        "<(environment_context|goal_context|ide_selection|ide_opened_file|ide_diagnostics|system-reminder|user_instructions|user-prompt-submit-hook|context|command-message|command-name|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification|fork-boilerplate)>[\\s\\S]*?</\\1>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // Machine-authored text that arrives as a USER turn but is not something the person typed: compaction
    // preambles, hook feedback, injected skill bodies, goal bookkeeping, peer/gateway notices and harness
    // control prompts. Counts are from a pass over the live corpus (23.5k untagged user turns, 900 files),
    // which is also why this is a prefix list and not a heuristic: every family above ~30 occurrences
    // starts with one of these, and nothing a person typed does.
    private static readonly string[] MachineUserPrefixes =
    {
        "This session is being continued from a previous conversation",   // compaction preamble
        "Stop hook feedback:",                                           // hook feedback
        "Base directory for this skill:",                                // injected skill body
        "Goal review recorded:", "Goal review requires an active main-session goal",
        "Goal active; original task retained.", "Goal blocked and retained.",
        "[Request interrupted by user",                                  // interruption marker
        "[message from another session, not the user]",
        "Another Claude session sent a message:",
        "Gateway peer operation result (", "Gateway peer collaboration request from ",
        "CAMPAIGN WATCH", "# Active persist task", "Invalid checkpoint. Supply JSON with kind",
        "CRITICAL: Respond with TEXT ONLY", "Continue from where you left off.",
    };

    public static bool IsMachineUserText(string text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        var value = text.TrimStart();
        foreach (var prefix in MachineUserPrefixes)
            if (value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // First user message that reads like a real prompt (machine-context noise stripped) — used for
    // the chat title so the list shows what the chat is about, not an IDE/context preamble.
    private static string? FirstMeaningfulUserText(IEnumerable<ArchiveMessage> messages)
    {
        foreach (var message in messages.Where(m => m.Role == "user"))
        {
            var clean = ForReading(message.Text);
            if (clean.Length >= 8 && !clean.StartsWith("<") && !IsMachineUserText(clean)) return clean;
        }
        return null;
    }

    // Strip the machine-context noise (IDE/environment/goal/system-reminder blocks) and fenced
    // code from a message so the readable human conversation is what surfaces in the reader.
    public static string ForReading(string text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        var value = Regex.Replace(text, "```[\\s\\S]*?```", "").Trim();
        value = NoiseBlocks.Replace(value, "");
        value = Regex.Replace(value, "(?im)^#\\s*Context from my IDE setup:.*$", "");
        value = Regex.Replace(value, "\\n{3,}", "\n\n").Trim();
        return value;
    }

    private static List<CodeBlock> ExtractCodeBlocks(string text)
    {
        return Regex.Matches(text, "```([a-zA-Z0-9_+.-]*)\\n([\\s\\S]*?)```")
            .Select(match => new CodeBlock
            {
                Language = string.IsNullOrWhiteSpace(match.Groups[1].Value) ? "text" : match.Groups[1].Value,
                Code = match.Groups[2].Value.Trim()
            })
            .ToList();
    }

    private static bool IsTitleCandidate(string text)
    {
        var value = text.Trim();
        // The machine families are not prompts: a compacted rollout opens with the compaction preamble, and
        // naming the chat after it puts "This session is being continued…" in the list (measured: 7 codex
        // chats, every one of them a rollout that begins mid-conversation).
        return value.Length > 0 && !value.StartsWith("<environment_context>") && !value.StartsWith("<goal_context>")
            && !IsMachineUserText(value);
    }

    // Compiled, like every other regex in this codebase. CleanTitle runs once per session on the merge
    // path -- 4121 calls in one measured pass -- and a fresh Regex.Replace there re-parses the pattern
    // and builds its automaton on every call, which measured at 2944ms of the merge's gated time.
    private static readonly Regex WhitespaceRun = new(@"\s+", RegexOptions.Compiled);
    private static readonly Regex IdeSetupPrefix = new(@"^#\s*Context from my IDE setup:\s*", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex OpenTabsPrefix = new(@"^##\s*Open tabs:\s*-\s*", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex EnvironmentContextBlock = new(@"^<environment_context>.*?</environment_context>\s*", RegexOptions.Compiled | RegexOptions.IgnoreCase | RegexOptions.Singleline);

    private static string CleanTitle(string text)
    {
        var value = WhitespaceRun.Replace(text.Trim(), " ");
        return value[..Math.Min(120, value.Length)];
    }

    private static string CleanFallbackTitle(string text)
    {
        var value = WhitespaceRun.Replace(text.Trim(), " ");
        value = IdeSetupPrefix.Replace(value, "");
        value = OpenTabsPrefix.Replace(value, "");
        value = EnvironmentContextBlock.Replace(value, "");
        if (string.IsNullOrWhiteSpace(value)) value = "Untitled chat";
        return CleanTitle(value);
    }

    // The composition itself now lives on ArchiveSession, which caches it and invalidates structurally
    // when any contributing field mutates. Kept as a shim so the search path reads the same either way.
    private static string SearchText(ArchiveSession session) => session.SearchText;

    private static IEnumerable<ArchiveSearchHit> DeepHitsForSession(ArchiveSession session, string[] terms)
    {
        var sessionScore = FuzzyScore($"{session.DisplayTitle}\n{session.WorkspaceName}\n{session.Workspace}\n{session.SourcePath}\n{string.Join(' ', session.Tags)}\n{string.Join(' ', session.SpecialPhrases)}", terms);
        if (sessionScore > 0)
        {
            yield return new ArchiveSearchHit
            {
                Session = session,
                SourceLabel = "title/path/tags/codename",
                Snippet = MakeSnippet($"{session.DisplayTitle}\n{session.Workspace}\n{session.SourcePath}", terms),
                MatchedTerms = MatchedTerms($"{session.DisplayTitle}\n{session.Workspace}\n{session.SourcePath}", terms),
                Score = sessionScore + 20
            };
        }

        // Content match against the capped, in-memory search text (the full transcript lazy-loads on open,
        // so we don't hold every message of every chat in memory just to search).
        var contentScore = FuzzyScore(session.Text, terms);
        if (contentScore > 0)
        {
            yield return new ArchiveSearchHit
            {
                Session = session,
                SourceLabel = "chat content",
                Snippet = MakeSnippet(session.Text, terms),
                MatchedTerms = MatchedTerms(session.Text, terms),
                Score = contentScore
            };
        }

        foreach (var block in session.CodeBlocks)
        {
            var score = FuzzyScore(block.Code, terms);
            if (score <= 0) continue;
            yield return new ArchiveSearchHit
            {
                Session = session,
                SourceLabel = string.IsNullOrWhiteSpace(block.Language) ? "code" : $"code:{block.Language}",
                Snippet = MakeSnippet(block.Code, terms),
                MatchedTerms = MatchedTerms(block.Code, terms),
                Score = score + 8
            };
        }
    }

    private static string[] QueryTerms(string query)
    {
        return Regex.Matches(query.ToLowerInvariant(), "[a-z0-9_./\\\\:-]+")
            .Select(match => match.Value)
            .Where(term => term.Length > 1)
            .Distinct()
            .Take(12)
            .ToArray();
    }

    private static int FuzzyScore(string text, string[] terms)
    {
        if (terms.Length == 0 || string.IsNullOrWhiteSpace(text)) return 0;
        var normalized = Regex.Replace(text.ToLowerInvariant(), "\\s+", " ");
        var score = 0;
        foreach (var term in terms)
        {
            if (normalized.Contains(term))
            {
                score += term.Length >= 5 ? 20 : 12;
                continue;
            }

            var compactTerm = Regex.Replace(term, "[^a-z0-9]", "");
            if (compactTerm.Length >= 4 && IsLooseSubsequence(compactTerm, normalized))
            {
                score += 7;
                continue;
            }

            if (compactTerm.Length >= 5 && HasCloseToken(compactTerm, normalized))
            {
                score += 5;
            }
        }
        return score;
    }

    private static bool IsLooseSubsequence(string needle, string haystack)
    {
        var index = 0;
        foreach (var ch in haystack)
        {
            if (index < needle.Length && ch == needle[index]) index++;
            if (index == needle.Length) return true;
        }
        return false;
    }

    private static bool HasCloseToken(string term, string text)
    {
        foreach (Match match in Regex.Matches(text, "[a-z0-9_./\\\\:-]+"))
        {
            var token = Regex.Replace(match.Value, "[^a-z0-9]", "");
            if (token.Length < 4 || Math.Abs(token.Length - term.Length) > 2) continue;
            if (LevenshteinDistanceWithin(term, token, 2)) return true;
        }
        return false;
    }

    private static bool LevenshteinDistanceWithin(string left, string right, int maxDistance)
    {
        var previous = Enumerable.Range(0, right.Length + 1).ToArray();
        var current = new int[right.Length + 1];
        for (var i = 1; i <= left.Length; i++)
        {
            current[0] = i;
            var best = current[0];
            for (var j = 1; j <= right.Length; j++)
            {
                var cost = left[i - 1] == right[j - 1] ? 0 : 1;
                current[j] = Math.Min(Math.Min(current[j - 1] + 1, previous[j] + 1), previous[j - 1] + cost);
                best = Math.Min(best, current[j]);
            }
            if (best > maxDistance) return false;
            (previous, current) = (current, previous);
        }
        return previous[right.Length] <= maxDistance;
    }

    private static string MakeSnippet(string text, string[] terms)
    {
        var clean = Regex.Replace(text ?? "", "\\s+", " ").Trim();
        if (string.IsNullOrWhiteSpace(clean)) return "";

        var index = -1;
        foreach (var term in terms)
        {
            index = clean.IndexOf(term, StringComparison.OrdinalIgnoreCase);
            if (index >= 0) break;
        }
        if (index < 0) index = 0;

        var start = Math.Max(0, index - 120);
        var length = Math.Min(clean.Length - start, 280);
        var snippet = clean.Substring(start, length);
        if (start > 0) snippet = "... " + snippet;
        if (start + length < clean.Length) snippet += " ...";
        return snippet;
    }

    private static string MatchedTerms(string text, string[] terms)
    {
        var matches = terms
            .Where(term => text.Contains(term, StringComparison.OrdinalIgnoreCase))
            .Take(6)
            .ToArray();
        return matches.Length == 0 ? "fuzzy match" : string.Join(", ", matches);
    }

    private static int Score(ArchiveSession session, string[] terms)
    {
        var score = 0;
        foreach (var term in terms)
        {
            if (session.DisplayTitle.Contains(term, StringComparison.OrdinalIgnoreCase)) score += 8;
            if (session.CodeBlocks.Any(block => block.Code.Contains(term, StringComparison.OrdinalIgnoreCase))) score += 5;
            if (session.SourcePath.Contains(term, StringComparison.OrdinalIgnoreCase)) score += 3;
        }
        return score;
    }

    // A prompt you paste into a fresh Claude/Codex agent to pick this chat back up. The source
    // transcript is treated as AUTHORITATIVE and the snippets as a mere preview, so the agent reads
    // the full file and reconstructs the real task instead of acting on a truncated excerpt.
    private string ResumePrompt(ArchiveSession session)
    {
        var preview = string.Join("\n", session.Messages.TakeLast(6).Select(m =>
        {
            var clean = Regex.Replace(m.Text ?? "", "\\s+", " ").Trim();
            return $"- {m.Role}: {clean[..Math.Min(260, clean.Length)]}";
        }));

        return
            "Continue this archived work from local context.\n\n" +
            "Your first step:\n" +
            $"Read the archived transcript at:\n{session.SourcePath}\n\n" +
            $"Workspace:\n{session.Workspace}\n\n" +
            $"Chat title:\n{session.DisplayTitle}\n\n" +
            "Goal:\n" +
            "Resume the previous conversation from that transcript. Reconstruct the latest user request, the " +
            "current task state, the relevant files and commands, and any unresolved next steps before you act.\n\n" +
            "Important:\n" +
            "The snippets below are only a recent preview and may be truncated or incomplete. The source " +
            "transcript above is authoritative - read it first, do not act on the preview alone.\n\n" +
            "Preview of recent context:\n" +
            (string.IsNullOrWhiteSpace(preview) ? "- (no preview available - read the transcript)" : preview) +
            "\n\nAfter reading the transcript, briefly state what you believe the active task is, then continue from there.";
    }

    private bool NormalizeSettings()
    {
        var changed = false;
        if (string.IsNullOrWhiteSpace(Store.Settings.Theme))
        {
            Store.Settings.Theme = "amoled";
            changed = true;
        }
        var oldBlueAccent = "codex-" + "blue";
        if (Store.Settings.Accent is "mint" or "" or null || Store.Settings.Accent == oldBlueAccent)
        {
            Store.Settings.Accent = "rose";
            Store.Settings.AccentHex = "#fb7185";
            changed = true;
        }
        if (string.IsNullOrWhiteSpace(Store.Settings.Radius))
        {
            Store.Settings.Radius = "compact";
            changed = true;
        }
        if (Store.Settings.PanelRadius == 0)
        {
            Store.Settings.PanelRadius = Store.Settings.Radius == "compact" ? 12 : Store.Settings.Radius == "rounded" ? 18 : 24;
            changed = true;
        }
        if (Store.Settings.AiProviders.Count == 0)
        {
            Store.Settings.AiProviders.Add(new AiProviderSettings
            {
                Id = "deepseek",
                Name = "DeepSeek",
                BaseUrl = "https://api.deepseek.com",
                Model = "deepseek-v4-flash",
                Models = new List<string> { "deepseek-v4-flash" },
                Kind = "openai-compatible",
                Enabled = true
            });
            Store.Settings.AiProviders.Add(new AiProviderSettings
            {
                Id = "openai",
                Name = "OpenAI",
                BaseUrl = "https://api.openai.com/v1",
                Model = "gpt-4.1-mini",
                Models = new List<string> { "gpt-4.1-mini" },
                Kind = "openai-compatible",
                Enabled = true
            });
            Store.Settings.ActiveAiProviderId = "deepseek";
            changed = true;
        }
        if (string.IsNullOrWhiteSpace(Store.Settings.ActiveAiProviderId) ||
            Store.Settings.AiProviders.All(provider => provider.Id != Store.Settings.ActiveAiProviderId))
        {
            Store.Settings.ActiveAiProviderId = Store.Settings.AiProviders.First().Id;
            changed = true;
        }
        Store.Settings.ReadOnlySourceMode = true;
        return changed;
    }

    private bool ApplyThreadTitles(Dictionary<string, ThreadTitle> titles)
    {
        if (titles.Count == 0) return false;

        var changed = false;
        foreach (var session in Store.Sessions.Values)
        {
            if (!titles.TryGetValue(session.Id, out var title) || string.IsNullOrWhiteSpace(title.Name)) continue;
            // Codex names a thread after its first prompt, and for a compacted rollout that first prompt is
            // the compaction preamble - the name recorded in session_index.jsonl (and the state db) is
            // literally "This session is being continued from a previous conversation…". A name that reads
            // as harness plumbing is not a name, so leave whatever the parser derived: this merge runs after
            // the load-time title repair and would otherwise put the preamble back on every sync.
            if (IsMachineUserText(title.Name)) continue;
            var clean = CleanTitle(title.Name);
            if (!string.Equals(session.Title, clean, StringComparison.Ordinal))
            {
                session.Title = clean;
                changed = true;
            }
            if (!string.IsNullOrWhiteSpace(title.UpdatedAt) && string.CompareOrdinal(title.UpdatedAt, session.UpdatedAt) > 0)
            {
                session.UpdatedAt = title.UpdatedAt;
                changed = true;
            }
        }
        return changed;
    }

    // `onlyIds` restricts the load to the given session ids. The merge path passes the sessions it just
    // imported: a codex thread's name is derived from its first prompt and its updated_at only moves when
    // the thread appends, so every title change that can occur after startup belongs to a session the
    // merge imported. A null/omitted set is the full load (startup enrichment, tests).
    // The repair-backup index files are frozen history (last written months ago). Parsing them once per
    // process -- and re-reading only the live index, which codex keeps rewriting -- is what keeps a merge
    // cycle from re-reading several MB that cannot have changed. Keyed by path + size + mtime, so a backup
    // that does change is re-read rather than silently going stale.
    private readonly Dictionary<string, BackupIndexCache> _backupIndexCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _backupIndexCacheGate = new();

    private Dictionary<string, ThreadTitle> LoadThreadTitles(IReadOnlyCollection<string>? onlyIds = null)
    {
        HashSet<string>? filter = null;
        if (onlyIds is not null)
        {
            filter = new HashSet<string>(onlyIds, StringComparer.OrdinalIgnoreCase);
            if (filter.Count == 0) return new Dictionary<string, ThreadTitle>(StringComparer.OrdinalIgnoreCase);
        }

        var result = new Dictionary<string, ThreadTitle>(StringComparer.OrdinalIgnoreCase);
        var live = LiveIndexPath();
        foreach (var file in CandidateSessionIndexFiles())
        {
            try
            {
                var entries = string.Equals(file, live, StringComparison.OrdinalIgnoreCase)
                    ? ReadIndexEntries(file)      // live: codex rewrites it, so always re-read
                    : CachedBackupEntries(file);  // frozen history: parse once per process
                foreach (var entry in entries)
                {
                    if (filter is not null && !filter.Contains(entry.Id)) continue;
                    PutTitle(result, entry.Id, entry.Name, entry.Updated);
                }
            }
            catch
            {
                // Damaged index files are expected after repair experiments; ignore and continue.
            }
        }

        LoadSqliteThreadTitles(result, filter);
        return result;
    }

    // Test seam: load one title the way a merge does (through the frozen-backup cache) without a full
    // scan. See LoadThreadTitles.
    internal string? TitleForTesting(string id)
    {
        var titles = LoadThreadTitles(new[] { id });
        return titles.TryGetValue(id, out var title) ? title.Name : null;
    }

    private static List<IndexEntry> ReadIndexEntries(string path)
    {
        var entries = new List<IndexEntry>();
        foreach (var line in SafeReadLines(path))   // shared read: codex writes session_index live
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (!root.TryGetProperty("id", out var idProp)) continue;
            var id = idProp.GetString();
            if (string.IsNullOrWhiteSpace(id)) continue;
            var name = root.TryGetProperty("thread_name", out var nameProp) ? nameProp.GetString() ?? "" : "";
            var updated = root.TryGetProperty("updated_at", out var updatedProp) ? updatedProp.GetString() ?? "" : "";
            entries.Add(new IndexEntry(id, name, updated));
        }
        return entries;
    }

    private List<IndexEntry> CachedBackupEntries(string path)
    {
        var info = new FileInfo(path);
        var size = info.Exists ? info.Length : 0;
        var ticks = info.Exists ? info.LastWriteTimeUtc.Ticks : 0;
        lock (_backupIndexCacheGate)
        {
            if (_backupIndexCache.TryGetValue(path, out var cached)
                && cached.Size == size && cached.LastWriteTicks == ticks)
            {
                return cached.Entries;
            }
        }
        var entries = ReadIndexEntries(path);
        lock (_backupIndexCacheGate)
        {
            _backupIndexCache[path] = new BackupIndexCache(size, ticks, entries);
            BackupIndexFilesRead++;
        }
        return entries;
    }

    private string LiveIndexPath() =>
        Path.Combine(Path.GetDirectoryName(_codexStateDbPath)!, "session_index.jsonl");

    private IEnumerable<string> CandidateSessionIndexFiles()
    {
        var root = Path.GetDirectoryName(_codexStateDbPath)!;
        var live = LiveIndexPath();
        if (_restrictTranscriptSources) ValidateRestrictedPath(live, root);
        if (File.Exists(live)) yield return live;
        if (_restrictTranscriptSources) yield break;
        var backups = Path.Combine(root, "repair-backups");
        if (!Directory.Exists(backups)) yield break;
        foreach (var file in Directory.EnumerateFiles(backups, "session_index.jsonl", SearchOption.AllDirectories))
        {
            yield return file;
        }
    }

    private void LoadSqliteThreadTitles(Dictionary<string, ThreadTitle> result, HashSet<string>? filter)
    {
        var path = _codexStateDbPath;
        if (_restrictTranscriptSources) ValidateRestrictedPath(path, Path.GetDirectoryName(path)!);
        if (!File.Exists(path)) return;
        if (filter is not null && filter.Count == 0) return;

        try
        {
            var builder = new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadOnly };
            using var connection = new SqliteConnection(builder.ToString());
            connection.Open();
            if (filter is null)
            {
                using var command = connection.CreateCommand();
                command.CommandText = "select id, title, updated_at_ms, updated_at from threads";
                ReadThreadTitles(command, result);
                return;
            }

            // Targeted read: `threads` rows carry the whole first prompt in `title`/`preview`/
            // `first_user_message`, so a full scan materialises tens of MB of payload. A merge needs only
            // the imported ids, so ask for exactly those. Batched to stay well inside SQLite's parameter
            // limit.
            foreach (var chunk in ChunkIds(filter, 400))
            {
                using var command = connection.CreateCommand();
                var names = new string[chunk.Count];
                for (var i = 0; i < chunk.Count; i++)
                {
                    names[i] = $"$id{i}";
                    command.Parameters.AddWithValue(names[i], chunk[i]);
                }
                command.CommandText = "select id, title, updated_at_ms, updated_at from threads where id in ("
                    + string.Join(",", names) + ")";
                ReadThreadTitles(command, result);
            }
        }
        catch
        {
            // SQLite may be locked or absent on older installs. JSONL titles remain enough for those cases.
        }
    }

    private static IEnumerable<IReadOnlyList<string>> ChunkIds(IReadOnlyCollection<string> ids, int size)
    {
        var chunk = new List<string>(size);
        foreach (var id in ids)
        {
            chunk.Add(id);
            if (chunk.Count == size) { yield return chunk; chunk = new List<string>(size); }
        }
        if (chunk.Count > 0) yield return chunk;
    }

    private void ReadThreadTitles(SqliteCommand command, Dictionary<string, ThreadTitle> result)
    {
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            var id = reader.GetString(0);
            var name = reader.GetString(1);
            var updatedMs = reader.IsDBNull(2) ? 0 : reader.GetInt64(2);
            var updatedSeconds = reader.IsDBNull(3) ? 0 : reader.GetInt64(3);
            var updated = updatedMs > 0
                ? DateTimeOffset.FromUnixTimeMilliseconds(updatedMs).UtcDateTime.ToString("O")
                : updatedSeconds > 0
                    ? DateTimeOffset.FromUnixTimeSeconds(updatedSeconds).UtcDateTime.ToString("O")
                    : "";
            ThreadTitleRowsRead++;
            ThreadTitleBytesRead += id.Length + name.Length + 16;
            PutTitle(result, id, name, updated);
        }
    }

    private static void PutTitle(Dictionary<string, ThreadTitle> result, string id, string name, string updatedAt)
    {
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(name)) return;
        if (!result.TryGetValue(id, out var existing) || string.CompareOrdinal(updatedAt, existing.UpdatedAt) >= 0)
        {
            result[id] = new ThreadTitle(name, updatedAt);
        }
    }

    private static IEnumerable<ArchiveSession> OrderedVisibleSessions(IEnumerable<ArchiveSession> sessions)
    {
        return sessions
            .Where(session => !session.Archived)
            .OrderByDescending(session => session.Pinned)
            .ThenByDescending(session => session.UpdatedAt);
    }

    private static string Slug(string value)
    {
        var slug = Regex.Replace(value.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
        return string.IsNullOrWhiteSpace(slug) ? "collection" : slug;
    }

    private sealed record ThreadTitle(string Name, string UpdatedAt);

    private sealed record IndexEntry(string Id, string Name, string Updated);
    private sealed record BackupIndexCache(long Size, long LastWriteTicks, List<IndexEntry> Entries);

    private static string FindProjectRoot()
    {
        var dir = AppContext.BaseDirectory;
        while (!string.IsNullOrWhiteSpace(dir))
        {
            if (File.Exists(Path.Combine(dir, "data", "app-store.json")) || Directory.Exists(Path.Combine(dir, "data", "fixtures")))
            {
                return dir;
            }
            var parent = Directory.GetParent(dir)?.FullName;
            if (parent == dir) break;
            dir = parent ?? "";
        }
        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
    }
}
