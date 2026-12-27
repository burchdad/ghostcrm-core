import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";
import { PrismaClient, type Lead, type Prisma } from "@prisma/client";
import { ELIGIBILITY_PATH, handleEligibility, isEligibilityScoped, matchesConfiguredEligibilityHash } from "./lead-eligibility.js";
import { findEligibilityMatches } from "./lead-eligibility-db.js";

const prisma = new PrismaClient();
const port = Number(process.env.PORT || 8080);
const corsOrigin = process.env.CORS_ORIGIN || "*";
const rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
const rateLimitMax = Number(process.env.RATE_LIMIT_MAX || 120);
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

type AuthedContext = {
  organizationId: string;
  actor: string;
  keyHash: string;
};

type LeadCommandPayload = {
  lead?: {
    externalId?: string;
    organizationId?: string;
    title?: string;
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    company?: string;
    domain?: string;
    website?: string;
    source?: string;
    stage?: string;
    priority?: string;
    value?: number;
    leadScore?: number;
    description?: string;
    tags?: string[];
    customFields?: Record<string, unknown>;
  };
};

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": corsOrigin,
    "access-control-allow-methods": "GET,POST,PATCH,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function getBearer(req: IncomingMessage) {
  const header = req.headers.authorization || "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

function requestMeta(req: IncomingMessage) {
  return {
    ipAddress: String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""),
    userAgent: String(req.headers["user-agent"] || ""),
  };
}

function rateLimit(key: string) {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + rateLimitWindowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= rateLimitMax;
}

async function defaultOrganization() {
  const slug = process.env.GHOSTCRM_CORE_DEFAULT_ORG_SLUG || "ghost-ai-solutions";
  const name = process.env.GHOSTCRM_CORE_DEFAULT_ORG_NAME || "Ghost AI Solutions";
  return prisma.organization.upsert({
    where: { slug },
    update: {},
    create: { slug, name },
  });
}

async function authenticate(req: IncomingMessage): Promise<AuthedContext | null> {
  const token = getBearer(req);
  if (!token) return null;
  const tokenHash = hashToken(token);
  // The hash-only eligibility credential cannot authenticate any legacy route.
  if (matchesConfiguredEligibilityHash(tokenHash, process.env.GHOSTCRM_ELIGIBILITY_KEY_HASH || "")) return null;
  const bootstrapToken = process.env.GHOSTCRM_CORE_API_KEY || "";

  if (bootstrapToken && safeEqual(tokenHash, hashToken(bootstrapToken))) {
    const org = await defaultOrganization();
    return { organizationId: org.id, actor: "lead-command", keyHash: tokenHash };
  }

  const apiKey = await prisma.apiKey.findUnique({ where: { keyHash: tokenHash } });
  if (!apiKey || apiKey.status !== "active" || !apiKey.organizationId || isEligibilityScoped(apiKey.scopes)) return null;
  await prisma.apiKey.update({ where: { id: apiKey.id }, data: { lastUsedAt: new Date() } });
  return { organizationId: apiKey.organizationId, actor: apiKey.name, keyHash: tokenHash };
}

async function requireAuth(req: IncomingMessage, res: ServerResponse) {
  const auth = await authenticate(req);
  const key = auth?.keyHash || req.socket.remoteAddress || "anonymous";
  if (!rateLimit(key)) {
    json(res, 429, { error: "Rate limit exceeded" });
    return null;
  }
  if (!auth) {
    json(res, 401, { error: "Unauthorized" });
    return null;
  }
  return auth;
}

async function audit(
  auth: AuthedContext | null,
  req: IncomingMessage,
  action: string,
  entity: string,
  entityId?: string,
  metadata?: unknown,
) {
  const meta = requestMeta(req);
  await prisma.auditEvent.create({
    data: {
      organizationId: auth?.organizationId,
      actor: auth?.actor || "system",
      action,
      entity,
      entityId,
      metadata: (metadata || {}) as Prisma.InputJsonValue,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    },
  });
}

function splitName(lead: NonNullable<LeadCommandPayload["lead"]>) {
  const firstName = lead.firstName || lead.title?.split(" ")[0] || "";
  const lastName = lead.lastName || lead.title?.split(" ").slice(1).join(" ") || "";
  return { firstName, lastName };
}

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function mapStage(stage: string | undefined) {
  const normalized = clean(stage).toLowerCase();
  if (["closed_won", "closed_lost", "new", "contacted", "qualified", "proposal"].includes(normalized)) {
    return normalized;
  }
  if (normalized.includes("won")) return "closed_won";
  if (normalized.includes("proposal")) return "proposal";
  if (normalized.includes("booked") || normalized.includes("replied")) return "qualified";
  if (normalized.includes("contacted")) return "contacted";
  return "new";
}

function probabilityForStage(stage: string) {
  return {
    new: 10,
    contacted: 20,
    qualified: 40,
    proposal: 65,
    closed_won: 100,
    closed_lost: 0,
  }[stage] ?? 10;
}

async function findSuppression(organizationId: string, lead: NonNullable<LeadCommandPayload["lead"]>) {
  const checks = [
    lead.email ? { type: "email", value: lead.email.toLowerCase() } : null,
    lead.phone ? { type: "phone", value: lead.phone.toLowerCase() } : null,
    lead.company ? { type: "company", value: lead.company.toLowerCase() } : null,
    lead.domain ? { type: "domain", value: lead.domain.toLowerCase().replace(/^www\./, "") } : null,
  ].filter(Boolean) as { type: string; value: string }[];
  if (!checks.length) return null;
  return prisma.suppressionRecord.findFirst({ where: { organizationId, OR: checks } });
}

async function syncLead(auth: AuthedContext, req: IncomingMessage, payload: LeadCommandPayload) {
  const leadInput = payload.lead;
  if (!leadInput) return { status: 400, body: { error: "lead is required" } };

  const organizationId = leadInput.organizationId || auth.organizationId;
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) return { status: 404, body: { error: "Organization not found" } };

  const suppression = await findSuppression(organizationId, leadInput);
  if (suppression) {
    await audit(auth, req, "sync_blocked", "suppression_record", suppression.id, {
      reason: suppression.reason,
      lead: leadInput,
    });
    return { status: 409, body: { error: "Suppressed record", suppression } };
  }

  const companyName = clean(leadInput.company) || "Unknown Company";
  const company = await prisma.company.upsert({
    where: { organizationId_name: { organizationId, name: companyName } },
    update: {
      domain: clean(leadInput.domain) || undefined,
      website: clean(leadInput.website) || undefined,
      industry: clean(leadInput.customFields?.niche) || undefined,
      source: clean(leadInput.source) || undefined,
    },
    create: {
      organizationId,
      name: companyName,
      domain: clean(leadInput.domain) || null,
      website: clean(leadInput.website) || null,
      industry: clean(leadInput.customFields?.niche) || null,
      source: clean(leadInput.source) || null,
    },
  });

  const { firstName, lastName } = splitName(leadInput);
  const email = clean(leadInput.email).toLowerCase();
  const contact = email
    ? await prisma.contact.upsert({
        where: { organizationId_email: { organizationId, email } },
        update: {
          companyId: company.id,
          firstName,
          lastName,
          phone: clean(leadInput.phone) || undefined,
          title: clean(leadInput.title) || undefined,
          source: clean(leadInput.source) || undefined,
        },
        create: {
          organizationId,
          companyId: company.id,
          firstName,
          lastName,
          email,
          phone: clean(leadInput.phone) || null,
          title: clean(leadInput.title) || null,
          source: clean(leadInput.source) || null,
        },
      })
    : await prisma.contact.create({
        data: {
          organizationId,
          companyId: company.id,
          firstName,
          lastName,
          phone: clean(leadInput.phone) || null,
          title: clean(leadInput.title) || null,
          source: clean(leadInput.source) || null,
        },
      });

  const stage = mapStage(leadInput.stage);
  const leadKey = leadInput.externalId
    ? { organizationId_externalId: { organizationId, externalId: leadInput.externalId } }
    : undefined;
  const existing = leadKey
    ? await prisma.lead.findUnique({ where: leadKey })
    : email
      ? await prisma.lead.findFirst({ where: { organizationId, contact: { email } } })
      : null;

  const leadData = {
    organizationId,
    externalId: leadInput.externalId || null,
    companyId: company.id,
    contactId: contact.id,
    title: clean(leadInput.title) || `${firstName} ${lastName}`.trim() || company.name,
    description: clean(leadInput.description) || null,
    source: clean(leadInput.source) || null,
    stage,
    priority: clean(leadInput.priority) || "medium",
    value: Number(leadInput.value || 0),
    leadScore: Number(leadInput.leadScore || 50),
    tags: (leadInput.tags || []) as Prisma.InputJsonValue,
    customFields: (leadInput.customFields || {}) as Prisma.InputJsonValue,
  };

  const lead = existing
    ? await prisma.lead.update({ where: { id: existing.id }, data: leadData })
    : await prisma.lead.create({ data: leadData });

  const deal = await prisma.deal.upsert({
    where: { id: `${lead.id}:primary-deal` },
    update: {
      companyId: company.id,
      title: `${company.name} Opportunity`,
      stage: stage === "closed_won" ? "closed_won" : stage === "proposal" ? "proposal" : "prospect",
      amount: Number(leadInput.value || 0),
      probability: probabilityForStage(stage),
    },
    create: {
      id: `${lead.id}:primary-deal`,
      organizationId,
      leadId: lead.id,
      companyId: company.id,
      title: `${company.name} Opportunity`,
      stage: stage === "closed_won" ? "closed_won" : stage === "proposal" ? "proposal" : "prospect",
      amount: Number(leadInput.value || 0),
      probability: probabilityForStage(stage),
    },
  });

  await audit(auth, req, existing ? "lead_synced_update" : "lead_synced_create", "lead", lead.id, {
    externalId: leadInput.externalId,
    companyId: company.id,
    contactId: contact.id,
    dealId: deal.id,
  });

  return {
    status: 200,
    body: {
      success: true,
      lead,
      contact,
      company,
      deal,
      action: existing ? "updated" : "created",
    },
  };
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.method === "OPTIONS") return json(res, 204, {});
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      await prisma.$queryRaw`SELECT 1`;
      return json(res, 200, { ok: true, service: "ghostcrm-core", time: new Date().toISOString() });
    }

    if (url.pathname === ELIGIBILITY_PATH) {
      return handleEligibility(req, res, {
        lookupKey: (hash) => prisma.apiKey.findUnique({
          where: { keyHash: hash },
          select: { organizationId: true, scopes: true, status: true },
        }),
        matches: (org, candidate) => findEligibilityMatches(prisma, org, candidate),
        limit: rateLimit,
        bootstrapToken: process.env.GHOSTCRM_CORE_API_KEY || "",
        configuredHash: process.env.GHOSTCRM_ELIGIBILITY_KEY_HASH || "",
        lookupConfiguredOrganization: async () => {
          // Fixed organization scope; no caller-supplied slug and no creation/upsert.
          const org = await prisma.organization.findUnique({
            where: { slug: "ghost-ai-solutions" },
            select: { id: true },
          });
          return org?.id || null;
        },
        reply: json,
      });
    }

    const auth = await requireAuth(req, res);
    if (!auth) return;

    if (req.method === "POST" && url.pathname === "/api/lead-command/sync") {
      const payload = (await readJson(req)) as LeadCommandPayload;
      const result = await syncLead(auth, req, payload);
      return json(res, result.status, result.body);
    }

    if (req.method === "GET" && url.pathname === "/api/leads") {
      const leads = await prisma.lead.findMany({
        where: { organizationId: auth.organizationId },
        include: { company: true, contact: true, deals: true },
        orderBy: { updatedAt: "desc" },
        take: Math.min(100, Number(url.searchParams.get("limit") || 50)),
      });
      return json(res, 200, { success: true, leads });
    }

    const leadMatch = url.pathname.match(/^\/api\/leads\/([^/]+)$/);
    if (req.method === "GET" && leadMatch) {
      const lead = await prisma.lead.findFirst({
        where: { id: leadMatch[1], organizationId: auth.organizationId },
        include: { company: true, contact: true, deals: true, interactions: true },
      });
      return lead ? json(res, 200, { success: true, lead }) : json(res, 404, { error: "Lead not found" });
    }

    if (req.method === "PATCH" && leadMatch) {
      const body = (await readJson(req)) as { stage?: string };
      const stage = mapStage(body.stage);
      const lead = await prisma.lead.update({
        where: { id: leadMatch[1] },
        data: { stage },
      });
      await audit(auth, req, "lead_stage_updated", "lead", lead.id, { stage });
      return json(res, 200, { success: true, lead });
    }

    if (req.method === "POST" && url.pathname === "/api/interactions") {
      const body = (await readJson(req)) as Partial<Prisma.InteractionUncheckedCreateInput>;
      const interaction = await prisma.interaction.create({
        data: {
          organizationId: auth.organizationId,
          leadId: body.leadId || null,
          contactId: body.contactId || null,
          channel: clean(body.channel) || "note",
          direction: clean(body.direction) || "outbound",
          body: clean(body.body),
          classification: clean(body.classification) || null,
          metadata: (body.metadata || {}) as Prisma.InputJsonValue,
        },
      });
      await audit(auth, req, "interaction_created", "interaction", interaction.id, { leadId: body.leadId });
      return json(res, 201, { success: true, interaction });
    }

    if (req.method === "GET" && url.pathname === "/api/audit-events") {
      const events = await prisma.auditEvent.findMany({
        where: { organizationId: auth.organizationId },
        orderBy: { createdAt: "desc" },
        take: Math.min(100, Number(url.searchParams.get("limit") || 50)),
      });
      return json(res, 200, { success: true, events });
    }

    return json(res, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: "Internal server error", details: error instanceof Error ? error.message : String(error) });
  }
}

http.createServer(handle).listen(port, () => {
  console.log(`ghostcrm-core listening on :${port}`);
});
