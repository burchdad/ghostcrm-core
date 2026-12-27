import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { ELIGIBILITY_SCOPE, ELIGIBILITY_PATH, handleEligibility, hashEligibilityToken, isEligibilityScoped, normalizeCandidate, matchesConfiguredEligibilityHash, type MatchFlags } from "../src/lead-eligibility.js";

const key = "review-fixture-key-only-00000000000000000000";
const bootstrap = "review-fixture-bootstrap-only-0000000000000000";
const fixture = { email: " PROSPECT@example.com ", company: " Example, LLC ", domain: "WWW.Example.com.", phone: "+1 (903) 555-0123" };
const negative: MatchFlags = { suppressed: false, knownCompany: false, knownContact: false, knownLead: false, priorOutreach: false };

test("normalizes exact candidate identities and rejects injected organization and malformed input", () => {
  assert.deepEqual(normalizeCandidate(fixture), { email: "prospect@example.com", company: "examplellc", domain: "example.com", phone: "9035550123", phoneAlternate: "19035550123" });
  for (const x of [{ ...fixture, organizationId: "external" }, { email: "bad", company: "Foo" }, { email: "user@example.com" }, { ...fixture, domain: "https://example.com" }, { ...fixture, phone: "555" }]) {
    assert.throws(() => normalizeCandidate(x));
  }
  assert.equal(isEligibilityScoped([ELIGIBILITY_SCOPE]), true);
  assert.equal(isEligibilityScoped([ELIGIBILITY_SCOPE, "leads:write"]), true);
  assert.equal(isEligibilityScoped(["lead-command:sync"]), false);
  const digest = hashEligibilityToken(key);
  assert.equal(matchesConfiguredEligibilityHash(digest, digest), true);
  assert.equal(matchesConfiguredEligibilityHash(digest, hashEligibilityToken(bootstrap)), false);
  for (const invalid of ["", "bad", digest.toUpperCase(), "z".repeat(64)]) assert.equal(matchesConfiguredEligibilityHash(digest, invalid), false);
});

test("actual HTTP handler protects scope, fails closed, and returns only Boolean flags", async t => {
  let dbLookups = 0, matchLookups = 0;
  let mode: "valid" | "mixed" | "revoked" | "missing-org" | "unknown" | "lookup-fail" | "read-fail" | "invalid-result" = "valid";
  let expected: MatchFlags = negative;
  let limit = true;
  const server = http.createServer((req, res) => {
    if (req.url !== ELIGIBILITY_PATH) { res.statusCode = 404; return res.end(); }
    void handleEligibility(req, res, {
      lookupKey: async hash => {
        dbLookups++;
        assert.equal(hash, hashEligibilityToken(key));
        if (mode === "lookup-fail") throw new Error("fixture secret");
        if (mode === "unknown") return null;
        return {
          organizationId: mode === "missing-org" ? null : "fixture-org",
          scopes: mode === "mixed" ? [ELIGIBILITY_SCOPE, "leads:write"] : [ELIGIBILITY_SCOPE],
          status: mode === "revoked" ? "inactive" : "active",
        };
      },
      matches: async (org, c) => {
        matchLookups++;
        assert.equal(org, "fixture-org");
        assert.equal(c.email, "prospect@example.com");
        if (mode === "read-fail") throw new Error("fixture secret");
        if (mode === "invalid-result") return {} as MatchFlags;
        return { ...expected, unexpectedPrivateField: "do-not-serialize" } as MatchFlags;
      },
      limit: () => limit,
      bootstrapToken: bootstrap,
      reply: (r, status, body) => { r.writeHead(status, { "content-type": "application/json" }); r.end(JSON.stringify(body)); },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + ELIGIBILITY_PATH;
  const post = (token?: string, data: unknown = fixture) => fetch(url, {
    method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(data)
  });

  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post()).status, 401);
  assert.equal((await post(bootstrap)).status, 401);
  assert.equal(dbLookups, 0);
  for (const m of ["mixed", "revoked", "missing-org", "unknown"] as const) {
    mode = m;
    assert.equal((await post(key)).status, 401);
  }
  assert.equal(matchLookups, 0);
  mode = "valid";
  assert.equal((await post(key, { ...fixture, organizationId: "other" })).status, 400);
  assert.equal((await post(key, { ...fixture, company: "x".repeat(9000) })).status, 413);
  assert.equal(matchLookups, 0);
  const noMatch = await post(key);
  assert.equal(noMatch.status, 200);
  assert.equal(noMatch.headers.get("cache-control"), "no-store");
  const noMatchResult = await noMatch.json();
  assert.equal(noMatchResult.status, "no_match_in_core");
  assert.equal(noMatchResult.outreachAuthorized, false);
  assert.deepEqual(noMatchResult.match, negative);
  assert.ok(!JSON.stringify(noMatchResult).includes("do-not-serialize"));
  for (const flag of Object.keys(negative) as (keyof MatchFlags)[]) {
    expected = { ...negative, [flag]: true };
    const r = await post(key);
    assert.equal(r.status, 200);
    const result = await r.json();
    assert.equal(result.status, "hold");
    assert.equal(result.outreachAuthorized, false);
    assert.deepEqual(result.match, expected);
  }
  for (const m of ["lookup-fail", "read-fail", "invalid-result"] as const) {
    mode = m;
    const error = await post(key);
    assert.equal(error.status, 503);
    assert.deepEqual(await error.json(), { error: "Eligibility unavailable; hold outreach" });
  }
  limit = false;
  assert.equal((await post(key)).status, 429);
});

test("hash-only credential uses only fixed organization lookup; missing organization holds", async t => {
  let organization: string | null = "ghost-fixture-org";
  let matches = 0;
  const server = http.createServer((req,res) => {
    void handleEligibility(req, res, {
      lookupKey: async () => { throw new Error("Configured credential must not inspect ApiKey table"); },
      lookupConfiguredOrganization: async () => organization,
      configuredHash: hashEligibilityToken(key),
      matches: async (id) => {
        assert.equal(id, "ghost-fixture-org");
        matches++;
        return negative;
      },
      limit: () => true, bootstrapToken: bootstrap,
      reply: (r,status,body) => { r.writeHead(status,{"content-type":"application/json"}); r.end(JSON.stringify(body)); },
    });
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const address=server.address();
  assert.ok(address && typeof address === "object");
  const url="http://127.0.0.1:"+address.port+ELIGIBILITY_PATH;
  const check=(candidate: unknown=fixture) => fetch(url,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key},body:JSON.stringify(candidate)});
  const ok=await check();
  assert.equal(ok.status,200);
  assert.equal((await ok.json()).outreachAuthorized,false);
  assert.equal(matches,1);
  assert.equal((await check({...fixture,organizationId:"another"})).status,400);
  organization=null;
  assert.equal((await check()).status,401);
  assert.equal(matches,1);
});
