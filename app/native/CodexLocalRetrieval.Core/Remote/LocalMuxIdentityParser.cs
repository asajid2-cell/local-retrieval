using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace CodexLocalRetrieval.Core.Remote;

public enum LocalMuxIdentity { Unavailable, Absent, Live, Mismatch, Unverifiable }

public static class LocalMuxIdentityParser
{
    public static LocalMuxIdentity Classify(
        string? lsJson,
        string name,
        string? expectedSessionId = null,
        IEnumerable<string>? expectedAliases = null)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(lsJson)) return LocalMuxIdentity.Unavailable;
            using var doc = JsonDocument.Parse(lsJson);
            if (!doc.RootElement.TryGetProperty("list", out var list) || list.ValueKind != JsonValueKind.Array)
                return LocalMuxIdentity.Unavailable;
            var expected = (expectedSessionId ?? "").Trim();
            var expectedAliasSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (expectedAliases is not null)
            {
                foreach (var alias in expectedAliases)
                {
                    var trimmed = (alias ?? "").Trim();
                    if (trimmed.Length > 0) expectedAliasSet.Add(trimmed);
                }
            }
            var expectedIdentity = expected.Length > 0 || expectedAliasSet.Count > 0;
            foreach (var s in list.EnumerateArray())
            {
                if (!s.TryGetProperty("name", out var sessionName)
                    || sessionName.ValueKind != JsonValueKind.String
                    || !string.Equals(sessionName.GetString(), name, StringComparison.OrdinalIgnoreCase))
                    continue;
                var alive = s.TryGetProperty("alive", out var aliveValue) && aliveValue.ValueKind == JsonValueKind.True;
                if (!alive) return LocalMuxIdentity.Absent;
                if (!expectedIdentity) return LocalMuxIdentity.Live;
                var rowSessionId = s.TryGetProperty("sessionId", out var sid) && sid.ValueKind == JsonValueKind.String
                    ? (sid.GetString() ?? "").Trim()
                    : "";
                var rowAliases = new List<string>();
                if (s.TryGetProperty("aliases", out var aliasArray) && aliasArray.ValueKind == JsonValueKind.Array)
                {
                    foreach (var alias in aliasArray.EnumerateArray())
                    {
                        if (alias.ValueKind != JsonValueKind.String) continue;
                        var trimmed = (alias.GetString() ?? "").Trim();
                        if (trimmed.Length > 0) rowAliases.Add(trimmed);
                    }
                }
                var matched = (rowSessionId.Length > 0
                        && (string.Equals(rowSessionId, expected, StringComparison.OrdinalIgnoreCase)
                            || expectedAliasSet.Contains(rowSessionId)))
                    || rowAliases.Any(alias =>
                        string.Equals(alias, expected, StringComparison.OrdinalIgnoreCase)
                        || expectedAliasSet.Contains(alias));
                if (matched) return LocalMuxIdentity.Live;
                if (rowSessionId.Length > 0) return LocalMuxIdentity.Mismatch;
                return LocalMuxIdentity.Unverifiable;
            }
            return LocalMuxIdentity.Absent;
        }
        catch
        {
            return LocalMuxIdentity.Unavailable;
        }
    }
}
