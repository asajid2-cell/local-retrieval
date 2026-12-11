using CodexLocalRetrieval.Core.Chat;
using CodexLocalRetrieval.Core.Models;
using CodexLocalRetrieval.Core.Services;
using System.Security.Cryptography;
using System.Text;

namespace CodexLocalRetrieval.Core.Remote;

public sealed record DiscoveryQuery(
    string? Q = null,
    string? Include = null,
    string? Exclude = null,
    string? Match = null,
    string? Agent = null,
    string? Date = null,
    int? MinUserMessages = null,
    bool? ShowHidden = null,
    string? Archived = null,
    string? Project = null,
    string? Sort = null,
    int? Offset = null,
    int? Limit = null,
    bool? ShowAutomationWorkers = null);

public sealed record DiscoveryChatRow(
    string Id,
    string Title,
    string Tool,
    string WorkspaceLabel,
    string UpdatedAt,
    IReadOnlyList<string> Tags,
    IReadOnlyList<string> Phrases,
    int UserMsgCount,
    bool Pinned,
    bool Resumable,
    string MuxName,
    string Snippet = "",
    long MatchOffset = 0,
    long MatchLength = 0,
    string MatchProvenance = "",
    bool Navigable = true,
    string Revision = "",
    bool Archived = false,
    string CustomTitle = "",
    IReadOnlyList<string>? CollectionIds = null,
    // Safe authoritative identities used by the management queue. These are deliberately opaque;
    // local paths, transcript names, and launch details never enter the discovery projection.
    string CollectionId = "",
    string BranchId = "",
    string CheckpointId = "",
    string NativeTitle = "",
    string AppTitle = "",
    string BranchOfId = "",
    string FromSnapshotId = "");

public sealed record DiscoveryMutationResult(bool Ok, string Message, string Id, bool Favorite, string Revision);

public sealed record DiscoveryPage(
    string Query,
    int Offset,
    int Limit,
    int Total,
    bool HasMore,
    IReadOnlyList<DiscoveryChatRow> Rows,
    SearchCoverage? Coverage = null);

public sealed record DiscoveryFacet(string Value, int Count);
public sealed record DiscoveryProjectFacet(string Id, string Label, int Count);
public sealed record DiscoveryFacets(
    int Total,
    int Hidden,
    IReadOnlyList<DiscoveryFacet> Tags,
    IReadOnlyList<DiscoveryFacet> Phrases,
    IReadOnlyList<DiscoveryProjectFacet> Projects,
    SearchCoverage? Coverage = null);

public sealed record StartDeckRow(string Id, string Label);
public sealed record StartDeckProjection(string ActiveDeckId, IReadOnlyList<StartDeckRow> Rows);
public sealed record StartCollectionRow(string Id, string Label, string Revision = "", string ManagementRevision = "");
public sealed record StartCollectionProjection(string DeckId, IReadOnlyList<StartCollectionRow> Rows, IReadOnlyList<StartDeletedCollectionRow>? RecentlyDeleted = null);
public sealed record StartDeletedCollectionRow(string Id, string Label, string DeckId, string DeletedAt, string Revision);
public sealed record ContainerDeckRow(string Id, string Label, string Revision);
public sealed record ContainerCollectionRow(string Id, string Label, string DeckId, string DeckLabel, string Revision, IReadOnlyList<string> SessionIds, IReadOnlyList<string>? Tags = null);
public sealed record ContainerAdminProjection(IReadOnlyList<ContainerDeckRow> Decks, IReadOnlyList<ContainerCollectionRow> Collections, IReadOnlyList<StartDeletedCollectionRow> RecentlyDeleted, string ActiveDeckId, string RecentlyDeletedManagementRevision = "", string DeckOrderRevision = "");
public sealed record StartCheckpointRow(
    string Id,
    string Label,
    string SourceTitle,
    string Tool,
    string WorkspaceLabel,
    string CreatedAt,
    int MessageCount,
    string Revision = "",
    string SourceSessionId = "");
public sealed record StartCheckpointProjection(IReadOnlyList<StartCheckpointRow> Rows);
public sealed record StartWorkspaceRow(string Id, string Label, IReadOnlyList<string> Tools);
public sealed record StartWorkspaceProjection(IReadOnlyList<StartWorkspaceRow> Rows);

// The "deep search" projection: the desktop Search page's content-first transcript scan, reduced to what a
// browser row needs. It is deliberately NOT a DiscoveryChatRow — these hits come from reading transcript
// FILES, so each row carries its own snippet and provenance instead of looking one up in the in-memory hit
// table the filtered list populates. `Ran` distinguishes "the scan found nothing" from "nothing was
// scanned", so a caller can never report an empty query as an empty result.
public sealed record DiscoveryDeepRow(
    string Id,
    string Title,
    string Tool,
    string WorkspaceLabel,
    string UpdatedAt,
    int UserMsgCount,
    bool Pinned,
    bool Resumable,
    string MuxName,
    string Snippet,
    string Provenance,
    string MatchedTerms,
    int Score,
    string Revision,
    bool Archived);

public sealed record DiscoveryDeepPage(
    string Query,
    int Limit,
    int Count,
    bool Ran,
    IReadOnlyList<DiscoveryDeepRow> Rows);

// HTTP-agnostic discovery surface. The server adapter binds query parameters onto DiscoveryQuery;
// all archive semantics and response shaping stay here so they can be tested without a web host.
public sealed class DiscoveryApi
{
    public const int DefaultLimit = 50;
    public const int MaxLimit = 100;

    // The desktop app's Enter-on-search-box cap is 40 chats; the browser deep search keeps that number so
    // the two surfaces report the same breadth for the same query.
    public const int DefaultDeepLimit = 40;

    private static readonly HashSet<int> AllowedMinimums = new() { 0, 2, 3, 5, 10, 25 };
    private static readonly HashSet<string> AllowedAgents = new(StringComparer.OrdinalIgnoreCase) { "codex", "claude" };
    private static readonly HashSet<string> AllowedDates = new(StringComparer.OrdinalIgnoreCase) { "today", "week", "month" };
    private static readonly HashSet<string> AllowedSorts = new(StringComparer.OrdinalIgnoreCase)
    {
        "recent", "created-newest", "created-oldest", "last-user", "first-user",
    };

    private readonly ArchiveService _archive;
    private readonly Func<ArchiveSession, bool> _isResumable;

    public DiscoveryApi(ArchiveService archive, Func<ArchiveSession, bool>? isResumable = null)
    {
        _archive = archive;
        _isResumable = isResumable ?? archive.CanBuildTrustedResumeLaunch;
    }

    public DiscoveryPage Chats(DiscoveryQuery? query = null)
    {
        var normalized = Normalize(query);
        var sessions = Filter(normalized);
        var total = sessions.Count;
        var rows = sessions
            .Skip(normalized.Offset)
            .Take(normalized.Limit)
            .Select(session => ToRow(session, normalized.Sort, useLastSearchHit: normalized.Q.Length == 0))
            .ToList();

        return new DiscoveryPage(
            normalized.Q,
            normalized.Offset,
            normalized.Limit,
            total,
            normalized.Offset + rows.Count < total,
            rows,
            ListCoverage(normalized, sessions.Count));
    }

    // The desktop app's Enter-on-search-box engine (ArchiveService.DeepSearchContentAsync): scan the real
    // transcript files for the query's words and rank by frequency plus a title boost. Read-only and
    // bounded by `limit`; it is a separate call so a heavy file scan is only ever paid for on purpose,
    // never per keystroke. Archived chats are re-checked here because the indexed engine behind
    // DeepSearchContentAsync can return them, and the desktop path skips them too.
    public async Task<DiscoveryDeepPage> DeepSearchAsync(string? query, int? limit = null, bool showHidden = false)
    {
        var q = (query ?? "").Trim();
        var take = Math.Clamp(limit ?? DefaultDeepLimit, 1, MaxLimit);
        if (q.Length == 0) return new DiscoveryDeepPage(q, take, 0, false, Array.Empty<DiscoveryDeepRow>());

        var hits = await _archive.DeepSearchContentAsync(q, take);
        // A query of pure stopwords has no words to scan, so an empty result is "nothing was searched",
        // not "nothing matched". The indexed engine can still return hits for such a query, and a hit
        // obviously proves the search ran.
        var ran = hits.Count > 0 || ArchiveService.HasSearchableContentQuery(q);
        var rows = hits
            .Where(hit => !hit.Session.Archived)
            .Where(hit => showHidden || !ArchiveService.IsLowSignalChat(hit.Session))
            .Take(take)
            .Select(hit => new DiscoveryDeepRow(
                hit.Session.Id,
                SecretRedactor.Scrub(hit.Session.DisplayTitle),
                NormalizeTool(hit.Session.Tool),
                SecretRedactor.Scrub(WorkspaceLabel(hit.Session)),
                hit.Session.UpdatedAt,
                hit.Session.UserMessageCount,
                hit.Session.Pinned,
                _isResumable(hit.Session),
                ArchiveService.MultiplexSessionName(hit.Session),
                SecretRedactor.Scrub(hit.Snippet ?? ""),
                hit.SourceLabel ?? "",
                SecretRedactor.Scrub(hit.MatchedTerms ?? ""),
                hit.Score,
                _archive.RemoteManagementRevision(hit.Session),
                hit.Session.Archived))
            .ToList();

        return new DiscoveryDeepPage(q, take, rows.Count, ran, rows);
    }

    public DiscoveryFacets Facets(DiscoveryQuery? query = null)
    {
        var normalized = Normalize(query);
        var sessions = Filter(normalized);
        var ids = new HashSet<string>(sessions.Select(s => s.Id), StringComparer.OrdinalIgnoreCase);

        var tags = CountValues(sessions.SelectMany(ArchiveService.UserTags));
        var phrases = CountValues(sessions.SelectMany(s => s.SpecialPhrases));
        var projects = _archive.Store.Collections.Values
            .Select(collection => new DiscoveryProjectFacet(
                collection.Id,
                collection.Name,
                collection.SessionIds.Count(ids.Contains)))
            .Where(project => project.Count > 0)
            .OrderByDescending(project => project.Count)
            .ThenBy(project => project.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(project => project.Id, StringComparer.OrdinalIgnoreCase)
            .ToList();

        return new DiscoveryFacets(
            sessions.Count,
            _archive.HiddenChatCount(),
            tags,
            phrases,
            projects,
            ListCoverage(normalized, sessions.Count));
    }

    public StartDeckProjection StartDecks()
    {
        _archive.EnsureDecks();
        var rows = _archive.Decks
            .Where(deck => !string.IsNullOrWhiteSpace(deck.Id))
            .Select(deck => new StartDeckRow(deck.Id.Trim(), deck.Name.Trim()))
            .OrderBy(row => row.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(row => row.Id, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var active = rows.FirstOrDefault(row =>
            string.Equals(row.Id, _archive.ActiveDeckId, StringComparison.OrdinalIgnoreCase));
        var main = rows.FirstOrDefault(row =>
            string.Equals(row.Id, ArchiveService.MainDeckId, StringComparison.OrdinalIgnoreCase));
        return new StartDeckProjection(active?.Id ?? main?.Id ?? ArchiveService.MainDeckId, rows);
    }

    public StartCollectionProjection StartCollections(string deckId)
    {
        _archive.EnsureDecks();
        var requestedId = (deckId ?? "").Trim();
        var deck = _archive.Decks.FirstOrDefault(candidate =>
            string.Equals(candidate.Id, requestedId, StringComparison.OrdinalIgnoreCase));
        if (deck is null)
            return new StartCollectionProjection(
                requestedId,
                Array.Empty<StartCollectionRow>());

        var rows = _archive.CollectionsInDeck(deck.Id)
            .Where(collection => !string.IsNullOrWhiteSpace(collection.Id))
            .Select(collection => new StartCollectionRow(collection.Id.Trim(), collection.Name.Trim(), _archive.CollectionMembershipRevision(collection.Id), _archive.CollectionManagementRevision(collection.Id)))
            .OrderBy(row => row.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(row => row.Id, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var deleted = _archive.Store.DeletedCollections
            .Select(entry => new StartDeletedCollectionRow(entry.Collection.Id, entry.Collection.Name, ArchiveService.CollectionDeck(entry.Collection),
                entry.DeletedAt, _archive.DeletedCollectionManagementRevision(entry.Collection.Id)))
            .ToList();
        return new StartCollectionProjection(requestedId, rows, deleted);
    }

    public ContainerAdminProjection ContainerAdmin()
    {
        _archive.EnsureDecks();
        var decks = _archive.Decks.Select(deck => new ContainerDeckRow(deck.Id, deck.Name, _archive.DeckManagementRevision(deck.Id))).ToList();
        var collections = _archive.Store.Collections.Values.Select(collection => new ContainerCollectionRow(
            collection.Id, collection.Name, ArchiveService.CollectionDeck(collection),
            _archive.Decks.FirstOrDefault(deck => deck.Id.Equals(ArchiveService.CollectionDeck(collection), StringComparison.OrdinalIgnoreCase))?.Name ?? "Main",
            _archive.CollectionManagementRevision(collection.Id), collection.SessionIds.ToList(), collection.Tags.ToList())).ToList();
        var deleted = _archive.Store.DeletedCollections.Select(entry => new StartDeletedCollectionRow(entry.Collection.Id, entry.Collection.Name,
            ArchiveService.CollectionDeck(entry.Collection), entry.DeletedAt, _archive.DeletedCollectionManagementRevision(entry.Collection.Id))).ToList();
        return new ContainerAdminProjection(decks, collections, deleted, _archive.ActiveDeckId, _archive.RecentlyDeletedManagementRevision(), _archive.DeckOrderRevision());
    }

    public StartCheckpointProjection StartCheckpoints()
    {
        var rows = _archive.Templates()
            .Select(snapshot => new StartCheckpointRow(
                snapshot.Id,
                SecretRedactor.Scrub(ArchiveService.TemplateSnapshotDisplayLabel(snapshot)),
                SecretRedactor.Scrub((snapshot.SourceTitle ?? "").Trim()),
                NormalizeTool(snapshot.Tool),
                SecretRedactor.Scrub(WorkspaceLabel(snapshot.WorkspaceName, snapshot.Workspace)),
                snapshot.CreatedAt,
                snapshot.MessageCount,
                _archive.TemplateSnapshotManagementRevision(snapshot.Id),
                snapshot.SourceSessionId))
            .ToList();
        return new StartCheckpointProjection(rows);
    }

    public StartWorkspaceProjection StartWorkspaces()
    {
        var rows = BuildWorkspaceRegistry()
            .Select(workspace => new StartWorkspaceRow(workspace.Id, workspace.Label, workspace.Tools))
            .ToList();
        return new StartWorkspaceProjection(rows);
    }

    public bool TryResolveWorkspace(string workspaceId, out string path)
    {
        path = "";
        var requestedId = (workspaceId ?? "").Trim();
        if (requestedId.Length == 0) return false;

        var workspace = BuildWorkspaceRegistry().FirstOrDefault(candidate =>
            string.Equals(candidate.Id, requestedId, StringComparison.OrdinalIgnoreCase));
        if (workspace is null || !Directory.Exists(workspace.Path)) return false;
        path = workspace.Path;
        return true;
    }

    private IReadOnlyList<ArchiveSession> Filter(NormalizedQuery query)
    {
        if (query.Project.Length > 0 && !_archive.Store.Collections.ContainsKey(query.Project))
            return Array.Empty<ArchiveSession>();

        // The text filter is NOT handed to ArchiveService.FilterChats. That path runs the transcript search
        // (index lookup, a lazily started index build, then DeepSearchLegacy's FUZZY any-term merge): a token
        // present nowhere still matched every chat whose capped text held its letters in order (HAR-43), and
        // the whole pass cost ~30 s on the live archive against ~1.1 s unfiltered (HAR-37). A list query
        // stays on the in-memory projection; the transcript scan is the separate, explicit /search route.
        var filter = new ChatFilter
        {
            Query = "",
            IncludeTags = query.IncludeTags,
            ExcludeTags = query.ExcludeTags,
            MatchAllIncludes = query.MatchAll,
            CollectionId = query.Project,
            Tool = query.Agent,
            DateRange = query.Date,
            DateMode = query.Sort == "recent" ? "" : query.Sort,
            MinUserMessages = query.MinUserMessages,
            ShowHidden = query.ShowHidden,
            ShowAutomationWorkers = query.ShowAutomationWorkers,
            Archived = FilterScope(query.Archived),
        };

        var filtered = _archive.FilterChats(filter);
        if (query.Q.Length > 0) filtered = MemoryTextFilter(filtered, query);
        return StableOrder(filtered, query);
    }

    // Every term must appear (case-insensitive) in the chat's in-memory search text: id, title, the capped
    // transcript text, path, workspace, tags and codename phrases. "[phrase]" is the exact-codename lookup.
    // Relevance order (title, code, path) is only kept for the default sort; any other sort re-orders later.
    private static IReadOnlyList<ArchiveSession> MemoryTextFilter(
        IReadOnlyList<ArchiveSession> sessions, NormalizedQuery query)
    {
        var q = query.Q;
        if (q.Length >= 3 && q[0] == '[' && q[^1] == ']')
        {
            var phrase = q[1..^1].Trim();
            if (phrase.Length > 0)
                return sessions
                    .Where(s => s.SpecialPhrases.Any(p => string.Equals(p, phrase, StringComparison.OrdinalIgnoreCase)))
                    .OrderByDescending(s => s.Pinned)
                    .ThenByDescending(s => s.UpdatedAt, StringComparer.Ordinal)
                    .ToList();
        }

        var terms = q.ToLowerInvariant().Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var matched = sessions
            .Where(s => terms.All(term => s.SearchText.Contains(term, StringComparison.OrdinalIgnoreCase)));
        if (query.Sort != "recent") return matched.ToList();
        return matched
            .OrderByDescending(s => RelevanceScore(s, terms))
            .ThenByDescending(s => s.Pinned)
            .ThenByDescending(s => s.UpdatedAt, StringComparer.Ordinal)
            .ToList();
    }

    private static int RelevanceScore(ArchiveSession session, string[] terms)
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

    // What a list query actually covered. With no text query the archive's last coverage is what it always
    // was; with one, the list read only the in-memory projection, so it says so instead of echoing whatever
    // the last deep scan happened to leave behind (which would claim a transcript index that was never read).
    private SearchCoverage? ListCoverage(NormalizedQuery query, int matched)
    {
        if (query.Q.Length == 0) return _archive.LastSearchCoverage;
        var known = _archive.Store.Sessions.Count;
        return new SearchCoverage(
            Complete: false,
            IndexedFiles: known,
            TotalFiles: known,
            IndexedBytes: 0,
            TotalBytes: 0,
            ExhaustiveFallbackComplete: false,
            Message: $"Matched {matched:N0} of {known:N0} chats by title, path, tags and cached chat text. "
                + "Press Enter to scan full transcripts.");
    }

    // The discovery vocabulary predates the lifecycle tiers: an archived=active query means a LIVE chat
    // (not retired), which is the filter's "" - no tier chosen. Only the app's scope tabs name a tier.
    private static string FilterScope(string archived) => archived switch
    {
        "archived" => "archived",
        "all" => "all",
        _ => "",
    };

    private DiscoveryChatRow ToRow(ArchiveSession session, string sort, bool useLastSearchHit = true)
    {
        // A query list read no transcript, so there is no hit to quote; the last deep search's hit for this
        // chat belongs to a different question.
        var hit = useLastSearchHit ? _archive.LastSearchHit(session.Id) : null;
        // Alias-aware membership: a chat resumed/adopted from elsewhere is filed under its canonical id
        // OR one of its aliases, and the management queue must see that membership to mutate it.
        var collectionIds = _archive.Store.Collections.Values
            .Where(collection => collection.SessionIds.Any(id =>
                string.Equals(id, session.Id, StringComparison.OrdinalIgnoreCase)
                || session.Aliases.Any(alias => string.Equals(alias, id, StringComparison.OrdinalIgnoreCase))))
            .Select(collection => collection.Id)
            .OrderBy(id => id, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var checkpointId = session.FromSnapshotId ?? "";
        return new DiscoveryChatRow(
            session.Id,
            SecretRedactor.Scrub(RowTitle(session, sort)),
            NormalizeTool(session.Tool),
            SecretRedactor.Scrub(WorkspaceLabel(session)),
            session.UpdatedAt,
            ArchiveService.UserTags(session)
                .OrderBy(tag => tag, StringComparer.OrdinalIgnoreCase)
                .ToList(),
            session.SpecialPhrases
                .Where(phrase => !string.IsNullOrWhiteSpace(phrase))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(phrase => phrase, StringComparer.OrdinalIgnoreCase)
                .ToList(),
            session.UserMessageCount,
            session.Pinned,
            _isResumable(session),
            ArchiveService.MultiplexSessionName(session),
            SecretRedactor.Scrub(hit?.Snippet ?? ""),
            hit?.ByteOffset ?? 0,
            hit?.ByteLength ?? 0,
            hit?.Provenance ?? "",
            hit?.Navigable ?? File.Exists(session.SourcePath),
            _archive.RemoteManagementRevision(session),
            session.Archived,
            SecretRedactor.Scrub(session.CustomTitle),
            collectionIds,
            collectionIds.FirstOrDefault() ?? "",
            session.IsBranch ? session.Id : "",
            checkpointId,
            SecretRedactor.Scrub(session.Title),
            SecretRedactor.Scrub(session.CustomTitle),
            session.BranchOfId ?? "",
            session.FromSnapshotId ?? "");
    }

    private static string RowTitle(ArchiveSession session, string sort) => sort switch
    {
        "last-user" => string.IsNullOrWhiteSpace(session.LastUserMessage)
            ? "No messages - " + session.DisplayTitle
            : session.LastUserMessage,
        "first-user" => string.IsNullOrWhiteSpace(session.FirstUserMessage)
            ? session.DisplayTitle
            : session.FirstUserMessage,
        _ => session.DisplayTitle,
    };

    private static IReadOnlyList<ArchiveSession> StableOrder(
        IReadOnlyList<ArchiveSession> sessions,
        NormalizedQuery query)
    {
        // Search() already supplies relevance ordering. Preserve it and use the session id only as a
        // deterministic fallback for rows that entered with the same position impossible to distinguish.
        if (!string.IsNullOrWhiteSpace(query.Q) && query.Sort == "recent")
            return sessions.Select((session, index) => (session, index))
                .OrderBy(x => x.index)
                .ThenBy(x => x.session.Id, StringComparer.OrdinalIgnoreCase)
                .Select(x => x.session)
                .ToList();

        static DateTimeOffset Created(ArchiveSession session) =>
            DateTimeOffset.TryParse(
                session.CreatedAt,
                null,
                System.Globalization.DateTimeStyles.AdjustToUniversal,
                out var value)
                ? value
                : DateTimeOffset.MinValue;

        IOrderedEnumerable<ArchiveSession> ordered = query.Sort switch
        {
            "created-newest" => sessions
                .OrderByDescending(Created)
                .ThenBy(session => session.Id, StringComparer.OrdinalIgnoreCase),
            "created-oldest" => sessions
                .OrderBy(session => Created(session) == DateTimeOffset.MinValue ? DateTimeOffset.MaxValue : Created(session))
                .ThenBy(session => session.Id, StringComparer.OrdinalIgnoreCase),
            _ => sessions
                .OrderByDescending(session => session.Pinned)
                .ThenByDescending(session => session.UpdatedAt, StringComparer.Ordinal)
                .ThenBy(session => session.Id, StringComparer.OrdinalIgnoreCase),
        };
        return ordered.ToList();
    }

    private static IReadOnlyList<DiscoveryFacet> CountValues(IEnumerable<string> values) =>
        values
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .GroupBy(value => value, StringComparer.OrdinalIgnoreCase)
            .Select(group => new DiscoveryFacet(group.Key, group.Count()))
            .OrderByDescending(facet => facet.Count)
            .ThenBy(facet => facet.Value, StringComparer.OrdinalIgnoreCase)
            .ToList();

    private static NormalizedQuery Normalize(DiscoveryQuery? raw)
    {
        raw ??= new DiscoveryQuery();
        var agent = CleanEnum(raw.Agent, AllowedAgents);
        var date = CleanEnum(raw.Date, AllowedDates);
        var sort = CleanEnum(raw.Sort, AllowedSorts);
        if (sort.Length == 0) sort = "recent";
        var archived = CleanEnum(raw.Archived, new(StringComparer.OrdinalIgnoreCase) { "active", "archived", "all" });
        if (archived.Length == 0) archived = "active";

        var minimum = raw.MinUserMessages.GetValueOrDefault();
        if (!AllowedMinimums.Contains(minimum)) minimum = 0;

        return new NormalizedQuery(
            (raw.Q ?? "").Trim(),
            ParseList(raw.Include),
            ParseList(raw.Exclude),
            string.Equals(raw.Match, "all", StringComparison.OrdinalIgnoreCase),
            agent,
            date,
            minimum,
            raw.ShowHidden == true,
            archived,
            (raw.Project ?? "").Trim(),
            sort,
            Math.Max(0, raw.Offset.GetValueOrDefault()),
            Math.Clamp(raw.Limit ?? DefaultLimit, 1, MaxLimit),
            raw.ShowAutomationWorkers == true);
    }

    private static string CleanEnum(string? value, HashSet<string> allowed)
    {
        var clean = (value ?? "").Trim().ToLowerInvariant();
        return allowed.Contains(clean) ? clean : "";
    }

    private static List<string> ParseList(string? csv) =>
        (csv ?? "")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(value => value.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

    private static string NormalizeTool(string? tool)
    {
        var normalized = (tool ?? "").Trim().ToLowerInvariant();
        return AllowedAgents.Contains(normalized) ? normalized : "";
    }

    private static string WorkspaceLabel(ArchiveSession session)
        => WorkspaceLabel(session.WorkspaceName, session.Workspace);

    private static string WorkspaceLabel(string? workspaceName, string? workspace)
    {
        if (!string.IsNullOrWhiteSpace(workspaceName)) return workspaceName.Trim();
        try
        {
            var normalized = (workspace ?? "").TrimEnd('\\', '/');
            return Path.GetFileName(normalized);
        }
        catch
        {
            return "";
        }
    }

    private IReadOnlyList<WorkspaceRegistryEntry> BuildWorkspaceRegistry()
    {
        var entries = new Dictionary<string, WorkspaceAccumulator>(StringComparer.OrdinalIgnoreCase);

        // In restricted mode the user profile is NOT implicitly a workspace: discovery runs against an
        // isolated/authenticated archive, and offering the whole home directory as a launch target would
        // silently widen it back to the machine.
        if (!_archive.RestrictsTranscriptSources)
            AddWorkspace(entries, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), null);
        foreach (var session in _archive.Store.Sessions.Values)
            AddWorkspace(entries, session.Workspace, session.Tool);

        return entries.Values
            .Select(entry => new WorkspaceRegistryEntry(
                WorkspaceId(entry.Path),
                entry.Path,
                WorkspaceDisplayLabel(entry.Path),
                entry.Tools
                    .OrderBy(tool => tool, StringComparer.OrdinalIgnoreCase)
                    .ToList()))
            .OrderBy(entry => entry.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(entry => entry.Id, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private static void AddWorkspace(
        Dictionary<string, WorkspaceAccumulator> entries,
        string? path,
        string? tool)
    {
        if (string.IsNullOrWhiteSpace(path)) return;

        string normalized;
        try { normalized = NormalizeWorkspacePath(path); }
        catch { return; }
        if (normalized.Length == 0 || !Directory.Exists(normalized)) return;

        if (!entries.TryGetValue(normalized, out var entry))
        {
            entry = new WorkspaceAccumulator(normalized);
            entries[normalized] = entry;
        }

        var normalizedTool = NormalizeTool(tool);
        if (normalizedTool.Length > 0) entry.Tools.Add(normalizedTool);
    }

    private static string NormalizeWorkspacePath(string path)
    {
        var full = Path.GetFullPath(path.Trim());
        var root = Path.GetPathRoot(full);
        if (!string.IsNullOrEmpty(root)
            && string.Equals(full, root, StringComparison.OrdinalIgnoreCase))
            return root;
        return full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private static string WorkspaceId(string normalizedPath)
    {
        var identity = normalizedPath
            .Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar)
            .ToUpperInvariant();
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity))).ToLowerInvariant();
        return "ws-" + hash;
    }

    private static string WorkspaceDisplayLabel(string normalizedPath)
    {
        try
        {
            var withoutTrailingSeparator = normalizedPath.TrimEnd(
                Path.DirectorySeparatorChar,
                Path.AltDirectorySeparatorChar);
            var name = Path.GetFileName(withoutTrailingSeparator);
            if (string.IsNullOrWhiteSpace(name)) name = "workspace";
            return SecretRedactor.Scrub(name);
        }
        catch
        {
            return "workspace";
        }
    }

    private sealed class WorkspaceAccumulator(string path)
    {
        public string Path { get; } = path;
        public HashSet<string> Tools { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    private sealed record WorkspaceRegistryEntry(
        string Id,
        string Path,
        string Label,
        IReadOnlyList<string> Tools);

    private sealed record NormalizedQuery(
        string Q,
        List<string> IncludeTags,
        List<string> ExcludeTags,
        bool MatchAll,
        string Agent,
        string Date,
        int MinUserMessages,
        bool ShowHidden,
        string Archived,
        string Project,
        string Sort,
        int Offset,
        int Limit,
        bool ShowAutomationWorkers);
}
