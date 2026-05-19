# GhostCRM Core

GhostCRM Core is the production-safe CRM data service for Ghost AI Solutions.

It is intentionally smaller than the older Supabase-based GhostCRM app:

- plain Postgres
- server-only writes
- Prisma migrations
- bearer-token service API
- audit logging
- no public database client writes

## Data Model

- organizations
- companies
- contacts
- leads
- deals
- interactions
- suppression records
- audit events
- API keys

## API

```text
GET  /health
POST /api/lead-command/sync
GET  /api/leads
GET  /api/leads/:id
PATCH /api/leads/:id
POST /api/interactions
GET  /api/audit-events
```

## Lead Command Sync

```http
POST /api/lead-command/sync
Authorization: Bearer your-token
Content-Type: application/json

{
  "lead": {
    "externalId": "lead-command-id",
    "title": "Maya Collins",
    "firstName": "Maya",
    "lastName": "Collins",
    "email": "maya@example.com",
    "phone": "+15551234567",
    "company": "BrightPath Med Spa",
    "source": "People Data Labs",
    "stage": "qualified",
    "priority": "high",
    "value": 5400,
    "leadScore": 92,
    "description": "Next action from Lead Command",
    "tags": ["ghost-lead-command", "Wellness"],
    "customFields": {
      "niche": "Wellness",
      "lastTouch": "Just now"
    }
  }
}
```

The service upserts company, contact, lead, and a primary deal. It blocks suppressed records and writes audit events for syncs and stage changes.

## Local Setup

```bash
npm install
cp .env.example .env
npm run db:generate
npm run db:push
npm run db:seed
npm run dev
```

## Railway Setup

1. Create a new Railway service from this repo/folder.
2. Add a Railway Postgres plugin or set a Neon pooled `DATABASE_URL`.
3. Set:

```txt
DATABASE_URL=...
GHOSTCRM_CORE_API_KEY=<long random token>
GHOSTCRM_CORE_DEFAULT_ORG_SLUG=ghost-ai-solutions
GHOSTCRM_CORE_DEFAULT_ORG_NAME=Ghost AI Solutions
```

4. Deploy. Railway will run:

```bash
npm run db:migrate && npm run start
```

For the first deploy before migrations exist, use `npm run db:push` once or create a migration with:

```bash
npx prisma migrate dev --name init
```

## Lead Command Env

```txt
GHOSTCRM_SYNC_URL=https://your-ghostcrm-core.up.railway.app/api/lead-command/sync
GHOSTCRM_API_KEY=<same token>
GHOSTCRM_ORGANIZATION_ID=<optional organization id>
```

If `GHOSTCRM_ORGANIZATION_ID` is omitted, the API key's default organization is used.
