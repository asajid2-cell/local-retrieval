using CodexLocalRetrieval.Core.Remote;

namespace CodexLocalRetrieval.Native.Tests;

[TestClass]
public class LocalMuxIdentityParserTests
{
    private const string Ls = """
        {"list":[
          {"name":"demo","alive":true,"sessionId":"sid-1","aliases":["alias-a"]}
        ]}
        """;

    [TestMethod]
    public void UnreadableOrMalformedListIsUnavailable()
    {
        Assert.AreEqual(LocalMuxIdentity.Unavailable, LocalMuxIdentityParser.Classify(null, "demo"));
        Assert.AreEqual(LocalMuxIdentity.Unavailable, LocalMuxIdentityParser.Classify("{not-json", "demo"));
        Assert.AreEqual(LocalMuxIdentity.Unavailable, LocalMuxIdentityParser.Classify("{\"list\":{}}", "demo"));
    }

    [TestMethod]
    public void MissingOrDeadRowIsAbsent()
    {
        Assert.AreEqual(LocalMuxIdentity.Absent, LocalMuxIdentityParser.Classify(Ls, "other", "sid-1"));
        Assert.AreEqual(LocalMuxIdentity.Absent,
            LocalMuxIdentityParser.Classify("{\"list\":[{\"name\":\"demo\",\"alive\":false,\"sessionId\":\"sid-1\"}]}", "demo", "sid-1"));
    }

    [TestMethod]
    public void LiveRowMatchesByIdOrAliasIntersection()
    {
        Assert.AreEqual(LocalMuxIdentity.Live, LocalMuxIdentityParser.Classify(Ls, "demo", "sid-1"));
        Assert.AreEqual(LocalMuxIdentity.Live, LocalMuxIdentityParser.Classify(Ls, "demo", "sid-x", new[] { "sid-1" }));
        var noId = "{\"list\":[{\"name\":\"demo\",\"alive\":true,\"aliases\":[\"alias-a\",\"alias-b\"]}]}";
        Assert.AreEqual(LocalMuxIdentity.Live,
            LocalMuxIdentityParser.Classify(noId, "demo", "sid-x", new[] { "alias-b" }));
    }

    [TestMethod]
    public void DifferentConcreteIdentityIsMismatch()
    {
        Assert.AreEqual(LocalMuxIdentity.Mismatch, LocalMuxIdentityParser.Classify(Ls, "demo", "sid-other"));
    }

    [TestMethod]
    public void AliasesAreCheckedEvenWhenRowCarriesADifferentConcreteSessionId()
    {
        var rotated = "{\"list\":[{\"name\":\"demo\",\"alive\":true,\"sessionId\":\"sid-new\",\"aliases\":[\"sid-old\"]}]}";
        Assert.AreEqual(LocalMuxIdentity.Live,
            LocalMuxIdentityParser.Classify(rotated, "demo", "sid-old"));
        Assert.AreEqual(LocalMuxIdentity.Live,
            LocalMuxIdentityParser.Classify(rotated, "demo", "sid-other", new[] { "sid-old" }));
    }

    [TestMethod]
    public void ExpectedAliasesWithoutAPrimaryIdStillClassify()
    {
        var row = "{\"list\":[{\"name\":\"demo\",\"alive\":true,\"sessionId\":\"sid-1\",\"aliases\":[\"alias-a\"]}]}";
        Assert.AreEqual(LocalMuxIdentity.Live,
            LocalMuxIdentityParser.Classify(row, "demo", null, new[] { "alias-a" }));
        Assert.AreEqual(LocalMuxIdentity.Mismatch,
            LocalMuxIdentityParser.Classify(row, "demo", null, new[] { "alias-z" }));
        var noId = "{\"list\":[{\"name\":\"demo\",\"alive\":true,\"aliases\":[\"alias-a\"]}]}";
        Assert.AreEqual(LocalMuxIdentity.Unverifiable,
            LocalMuxIdentityParser.Classify(noId, "demo", null, new[] { "alias-z" }));
    }

    [TestMethod]
    public void LiveRowWithoutConcreteIdOrOverlappingAliasIsUnverifiableNotMismatch()
    {
        var noId = "{\"list\":[{\"name\":\"demo\",\"alive\":true,\"aliases\":[\"alias-a\"]}]}";
        Assert.AreEqual(LocalMuxIdentity.Unverifiable,
            LocalMuxIdentityParser.Classify(noId, "demo", "sid-x", new[] { "alias-z" }));
        Assert.AreEqual(LocalMuxIdentity.Unverifiable,
            LocalMuxIdentityParser.Classify("{\"list\":[{\"name\":\"demo\",\"alive\":true}]}", "demo", "sid-x"));
    }
}
