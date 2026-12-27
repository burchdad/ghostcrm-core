import { createHash, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse } from "node:http";

export const ELIGIBILITY_SCOPE = "lead-eligibility:read";
export const ELIGIBILITY_PATH = "/api/lead-eligibility/check";

type KeyRecord = {
  organizationId: string | null;
  scopes: unknown;
  status: string;
};

export type Candidate = {
  email: string;
  company: string;
  domain: string;
  phone: string;
  phoneAlternate: string;
};

export type MatchFlags = {
  suppressed: boolean;
  knownCompany: boolean;
  knownContact: boolean;
  knownLead: boolean;
  priorOutreach: boolean;
};

type Dependencies = {
  lookupKey: (hash: string) => Promise<KeyRecord | null>;
  matches: (organizationId: string, candidate: Candidate) => Promise<MatchFlags>;
  limit: (key: string) => boolean;
  bootstrapToken: string;
  configuredHash?: string;
  lookupConfiguredOrganization?: () => Promise<string | null>;
  reply: (res: ServerResponse, status: number, body: unknown) => void;
};

export function hashEligibilityToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** Compare only valid SHA-256 hex digests in constant time. No raw credential is stored by Core. */
export function matchesConfiguredEligibilityHash(actual: string, configured: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(configured)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(configured, "hex"));
}

export function isEligibilityScoped(scopes: unknown): boolean {
  return Array.isArray(scopes) && scopes.includes(ELIGIBILITY_SCOPE);
}

function isDedicatedScope(scopes: unknown): boolean {
  return Array.isArray(scopes) && scopes.length === 1 && scopes[0] === ELIGIBILITY_SCOPE;
}

class InputError extends Error {
  constructor(public readonly status: number = 400) { super("Invalid request"); }
}

function optionalString(record: Record<string, unknown>, key: string, maximum: number): string {
  if (!(key in record)) return "";
  const value = record[key];
  if (typeof value !== "string" || value.length > maximum) throw new InputError();
  return value.trim();
}

export function normalizeCandidate(input: unknown): Candidate {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InputError();
  const record = input as Record<string, unknown>;
  // Explicit allow-list: callers must not choose an organization or arbitrary database query.
  if (Object.keys(record).some((key) => !["email", "company", "domain", "phone"].includes(key))) {
    throw new InputError();
  }
  const email = optionalString(record, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InputError();
  const rawCompany = optionalString(record, "company", 200);
  const company = rawCompany.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (rawCompany && !company) throw new InputError();
  const rawDomain = optionalString(record, "domain", 253);
  const domain = rawDomain.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (rawDomain && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) {
    throw new InputError();
  }
  if (!company && !domain) throw new InputError();
  const rawPhone = optionalString(record, "phone", 40);
  if (rawPhone && !/^[+0-9() .-]+$/.test(rawPhone)) throw new InputError();
  let phone = rawPhone.replace(/[^0-9]/g, "");
  if (rawPhone && (phone.length < 7 || phone.length > 15)) throw new InputError();
  if (phone.length === 11 && phone.startsWith("1")) phone = phone.slice(1);
  return { email, company, domain, phone, phoneAlternate: phone.length === 10 ? "1" + phone : phone };
}

async function readCandidate(req: IncomingMessage): Promise<Candidate> {
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) throw new InputError(415);
  const maxBytes = 8192;
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > maxBytes) throw new InputError(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new InputError(413);
    chunks.push(Buffer.from(chunk));
  }
  try {
    return normalizeCandidate(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError();
  }
}

/** The exact production HTTP handler. Only the key and Boolean match adapter may read the database. */
export async function handleEligibility(req: IncomingMessage, res: ServerResponse, deps: Dependencies) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    return deps.reply(res, 405, { error: "Method not allowed" });
  }
  const authorization = String(req.headers.authorization || "");
  const token = /^Bearer ([^\s]{32,512})$/i.exec(authorization)?.[1];
  if (!deps.limit("eligibility:ip:" + (req.socket.remoteAddress || "unknown"))) {
    return deps.reply(res, 429, { error: "Rate limit exceeded" });
  }
  if (!token) return deps.reply(res, 401, { error: "Unauthorized" });
  const hash = hashEligibilityToken(token);
  if (!deps.limit("eligibility:key:" + hash)) return deps.reply(res, 429, { error: "Rate limit exceeded" });
  // Bootstrap and any multi-purpose credentials are deliberately denied.
  if (deps.bootstrapToken && matchesConfiguredEligibilityHash(hash, hashEligibilityToken(deps.bootstrapToken))) {
    return deps.reply(res, 401, { error: "Unauthorized" });
  }
  try {
    let organizationId: string | null = null;
    // A dedicated configured hash is an optional alternative to inserting an ApiKey
    // row. Its only allowed organization is resolved server-side; it is never upserted.
    if (matchesConfiguredEligibilityHash(hash, deps.configuredHash || "")) {
      organizationId = await deps.lookupConfiguredOrganization?.() || null;
    } else {
      const key = await deps.lookupKey(hash);
      if (key?.status === "active" && key.organizationId && isDedicatedScope(key.scopes)) {
        organizationId = key.organizationId;
      }
    }
    if (!organizationId) return deps.reply(res, 401, { error: "Unauthorized" });
    const candidate = await readCandidate(req);
    const flags = await deps.matches(organizationId, candidate);
    if (!flags || !["suppressed", "knownCompany", "knownContact", "knownLead", "priorOutreach"].every(
      key => typeof flags[key as keyof MatchFlags] === "boolean",
    )) throw new Error("Incomplete eligibility result");
    // Construct the response explicitly. Never return names, contact details, records or suppression reasons.
    const match = {
      suppressed: flags.suppressed, knownCompany: flags.knownCompany, knownContact: flags.knownContact,
      knownLead: flags.knownLead, priorOutreach: flags.priorOutreach,
    };
    const hold = Object.values(match).some(Boolean);
    return deps.reply(res, 200, {
      status: hold ? "hold" : "no_match_in_core",
      coverage: "ghostcrm-core-only",
      match,
      outreachAuthorized: false,
      note: "A negative exact normalized match is not outreach clearance; check historical CRM, prior communications, suppression coverage, qualification and approved sender.",
    });
  } catch (error) {
    if (error instanceof InputError) return deps.reply(res, error.status, { error: "Invalid request" });
    // Do not emit Prisma errors, inputs, or secret values to clients or logs.
    return deps.reply(res, 503, { error: "Eligibility unavailable; hold outreach" });
  }
}
