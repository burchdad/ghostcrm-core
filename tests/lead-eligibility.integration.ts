import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { ELIGIBILITY_PATH, ELIGIBILITY_SCOPE, hashEligibilityToken } from "../src/lead-eligibility.js";

// Never point fixture writes at a real or externally accessible database.
const url = new URL(process.env.GHOSTCRM_ELIGIBILITY_TEST_DATABASE_URL || "invalid://fixture");
if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.pathname !== "/ghostcrm_eligibility_test" || url.username !== "postgres") {
  throw new Error("A disposable localhost ghostcrm_eligibility_test database is required");
}
const prisma = new PrismaClient({ datasourceUrl: url.toString() });
const token = "synthetic-ci-read-scope-token-00000000000000000000000";
const legacyToken = "synthetic-ci-legacy-scope-token-0000000000000000000";
const configuredToken = "synthetic-ci-configured-scope-token-000000000000000";

test("full server and PostgreSQL: scoped read, normalized matching, cross-org isolation, and zero writes", async t => {
  const org = await prisma.organization.create({ data: { slug: "ghost-ai-solutions", name: "Fixture A" } });
  const other = await prisma.organization.create({ data: { slug: "fixture-b", name: "Fixture B" } });
  const key = await prisma.apiKey.create({ data: { organizationId: org.id, keyHash: hashEligibilityToken(token), scopes: [ELIGIBILITY_SCOPE], name: "CI eligibility only" } });
  await prisma.apiKey.create({ data: { organizationId: org.id, keyHash: hashEligibilityToken(legacyToken), scopes: ["leads:read"], name: "CI legacy" } });
  const company = await prisma.company.create({ data: { organizationId: org.id, name: "Example, LLC", website: "HTTPS://WWW.EXAMPLE.TEST/estimate" } });
  const contact = await prisma.contact.create({ data: { organizationId: org.id, email: "Prospect@Example.Test", phone: "1 (903) 555-0123", companyId: company.id } });
  const lead = await prisma.lead.create({ data: { organizationId: org.id, title: "Fixture lead", contactId: contact.id, companyId: company.id } });
  await prisma.interaction.create({ data: { organizationId: org.id, leadId: lead.id, channel: "email", direction: "outbound", body: "fixture" } });
  const suppressions = [
    { type: "email", value: " DNC@TEST.INVALID " },
    { type: "domain", value: "https://www.blocked.test/other" },
    { type: "company", value: "Do Not-Contact, Inc." },
    { type: "phone", value: "+1 (903) 555-0999" },
  ];
  await prisma.suppressionRecord.createMany({ data: suppressions.map(s => ({ ...s, organizationId: org.id, reason: "fixture", source: "CI" })) });
  await prisma.suppressionRecord.create({ data: { organizationId: other.id, type: "email", value: "other@test.invalid", reason: "fixture", source: "CI" } });
  await prisma.company.create({ data: { organizationId: other.id, name: "Other only", domain: "other.test" } });

  const baseline = await prisma.$transaction([prisma.company.count(), prisma.contact.count(), prisma.lead.count(), prisma.interaction.count(), prisma.suppressionRecord.count(), prisma.auditEvent.count(), prisma.apiKey.count()]);
  const server = spawn(process.execPath, ["dist/src/server.js"], {
    env: { ...process.env, DATABASE_URL: url.toString(), PORT: "18080", GHOSTCRM_CORE_API_KEY: "", GHOSTCRM_ELIGIBILITY_KEY_HASH: hashEligibilityToken(configuredToken) },
    stdio: "ignore",
  });
  t.after(async () => { server.kill(); await prisma.$disconnect(); });
  const base = "http://127.0.0.1:18080";
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    try { ready = (await fetch(base + "/health")).ok; } catch {}
    if (!ready) await new Promise(r => setTimeout(r, 250));
  }
  assert.equal(ready, true);
  const query = async (body: Record<string, string>, accessToken = token) => {
    const res = await fetch(base + ELIGIBILITY_PATH, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + accessToken }, body: JSON.stringify(body) });
    return { code: res.status, json: await res.json() };
  };

  const found = await query({ email: "prospect@example.test", company: "Example LLC", domain: "example.test", phone: "903-555-0123" });
  assert.equal(found.code, 200);
  assert.deepEqual(found.json.match, { suppressed: false, knownCompany: true, knownContact: true, knownLead: true, priorOutreach: true });
  assert.equal(found.json.status, "hold");
  const configuredFound = await query({ email: "prospect@example.test", company: "Example LLC", domain: "example.test", phone: "903-555-0123" }, configuredToken);
  assert.equal(configuredFound.code,200);
  assert.deepEqual(configuredFound.json,found.json);
  const phone = await query({ email: "new@test.invalid", company: "New Inc", phone: "(903) 555-0123" });
  assert.equal(phone.json.match.knownContact, true);
  const domain = await query({ email: "new@test.invalid", domain: "example.test" });
  assert.equal(domain.json.match.knownCompany, true);
  for (const candidate of [
    { email: "dnc@test.invalid", company: "Different" },
    { email: "ok@test.invalid", domain: "blocked.test" },
    { email: "ok@test.invalid", company: "Do Not Contact Inc" },
    { email: "ok@test.invalid", company: "Different", phone: "9035550999" },
  ]) {
    const r = await query(candidate);
    assert.equal(r.code, 200);
    assert.equal(r.json.match.suppressed, true);
    assert.equal(r.json.status, "hold");
  }
  const isolated = await query({ email: "other@test.invalid", company: "Other only", domain: "other.test" });
  assert.equal(isolated.json.status, "no_match_in_core");
  assert.equal(isolated.json.outreachAuthorized, false);
  assert.equal((await query({ email: "ok@test.invalid", company: "Different" }, legacyToken)).code, 401);
  for (const [method, path] of [
    ["GET", "/api/leads"], ["GET", "/api/audit-events"], ["GET", "/api/leads/" + lead.id],
    ["PATCH", "/api/leads/" + lead.id], ["POST", "/api/lead-command/sync"], ["POST", "/api/interactions"],
  ]) {
    const init = { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) };
    assert.equal((await fetch(base + path, init)).status, 401);
    assert.equal((await fetch(base + path, { ...init, headers: { ...init.headers, authorization: "Bearer " + configuredToken } })).status, 401);
  }
  // Compare row counts and credential metadata before and after: the new route never writes.
  assert.deepEqual(await prisma.$transaction([prisma.company.count(), prisma.contact.count(), prisma.lead.count(), prisma.interaction.count(), prisma.suppressionRecord.count(), prisma.auditEvent.count(), prisma.apiKey.count()]), baseline);
  assert.equal((await prisma.apiKey.findUniqueOrThrow({ where: { id: key.id } })).lastUsedAt, null);
});
