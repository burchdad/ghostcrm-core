import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function main() {
  const slug = process.env.GHOSTCRM_CORE_DEFAULT_ORG_SLUG || "ghost-ai-solutions";
  const name = process.env.GHOSTCRM_CORE_DEFAULT_ORG_NAME || "Ghost AI Solutions";
  const organization = await prisma.organization.upsert({
    where: { slug },
    update: { name },
    create: { slug, name },
  });

  const token = process.env.GHOSTCRM_CORE_API_KEY;
  if (token) {
    await prisma.apiKey.upsert({
      where: { keyHash: hashToken(token) },
      update: { organizationId: organization.id, status: "active" },
      create: {
        organizationId: organization.id,
        name: "Lead Command",
        keyHash: hashToken(token),
        scopes: ["lead-command:sync", "leads:read", "leads:write"],
      },
    });
  }

  console.log(`Seeded ${organization.name}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
