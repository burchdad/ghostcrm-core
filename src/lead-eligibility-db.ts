import { type PrismaClient } from "@prisma/client";
import { type Candidate, type MatchFlags } from "./lead-eligibility.js";

/** A single parameterized SELECT gives a consistent snapshot with no database writes. */
export async function findEligibilityMatches(prisma: PrismaClient, organizationId: string, c: Candidate): Promise<MatchFlags> {
  const rows = await prisma.$queryRaw<MatchFlags[]>`
    WITH p AS (
      SELECT ${organizationId}::text AS org, ${c.email}::text AS email,
             ${c.company}::text AS company, ${c.domain}::text AS domain,
             ${c.phone}::text AS phone, ${c.phoneAlternate}::text AS phone_alt
    ),
    matched_companies AS (
      SELECT co.id FROM "Company" co, p
      WHERE co."organizationId" = p.org
        AND (
          (p.company <> '' AND regexp_replace(lower(coalesce(co.name, '')), '[^a-z0-9]+', '', 'g') = p.company)
          OR (p.domain <> '' AND (
            regexp_replace(regexp_replace(coalesce(substring(regexp_replace(lower(btrim(coalesce(co.domain,''))), '^https?://', '') from '^[^/:?#]+'),''), '^www[.]', ''), '[.]$', '') = p.domain
            OR regexp_replace(regexp_replace(coalesce(substring(regexp_replace(lower(btrim(coalesce(co.website,''))), '^https?://', '') from '^[^/:?#]+'),''), '^www[.]', ''), '[.]$', '') = p.domain
          ))
        )
    ),
    matched_contacts AS (
      SELECT ct.id FROM "Contact" ct, p
      WHERE ct."organizationId" = p.org
        AND (
          lower(btrim(coalesce(ct.email, ''))) = p.email
          OR (p.phone <> '' AND regexp_replace(coalesce(ct.phone,''), '[^0-9]+', '', 'g') IN (p.phone, p.phone_alt))
          OR ct."companyId" IN (SELECT id FROM matched_companies)
        )
    ),
    matched_leads AS (
      SELECT l.id FROM "Lead" l, p
      WHERE l."organizationId" = p.org
        AND (l."companyId" IN (SELECT id FROM matched_companies)
          OR l."contactId" IN (SELECT id FROM matched_contacts))
    )
    SELECT
      EXISTS (
        SELECT 1 FROM "SuppressionRecord" s, p
        WHERE s."organizationId" = p.org
          AND (
            (lower(btrim(s.type)) = 'email' AND lower(btrim(s.value)) = p.email)
            OR (lower(btrim(s.type)) = 'company' AND p.company <> '' AND regexp_replace(lower(s.value), '[^a-z0-9]+', '', 'g') = p.company)
            OR (lower(btrim(s.type)) = 'domain' AND p.domain <> '' AND regexp_replace(regexp_replace(coalesce(substring(regexp_replace(lower(btrim(s.value)), '^https?://', '') from '^[^/:?#]+'),''), '^www[.]', ''), '[.]$', '') = p.domain)
            OR (lower(btrim(s.type)) = 'phone' AND p.phone <> '' AND regexp_replace(s.value, '[^0-9]+', '', 'g') IN (p.phone, p.phone_alt))
          )
      ) AS "suppressed",
      EXISTS (SELECT 1 FROM matched_companies) AS "knownCompany",
      EXISTS (SELECT 1 FROM matched_contacts) AS "knownContact",
      EXISTS (SELECT 1 FROM matched_leads) AS "knownLead",
      EXISTS (
        SELECT 1 FROM "Interaction" i, p
        WHERE i."organizationId" = p.org AND lower(btrim(i.direction)) = 'outbound'
          AND (i."contactId" IN (SELECT id FROM matched_contacts) OR i."leadId" IN (SELECT id FROM matched_leads))
      ) AS "priorOutreach"
  `;
  if (rows.length !== 1) throw new Error("Eligibility result unavailable");
  return rows[0];
}
