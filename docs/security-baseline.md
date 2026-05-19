# Security Baseline

GhostCRM Core is designed around explicit server-side control.

## Rules

- No public database client writes.
- No browser-exposed service keys.
- All writes go through API routes.
- Service calls require bearer tokens.
- API keys are stored as SHA-256 hashes.
- Every sync, stage update, and interaction write creates an audit event.
- Suppression records block lead syncs before persistence.
- Rate limits apply per API key or IP.
- Production and staging must use separate databases.
- Database backups must be enabled at the provider level.

## Deployment Notes

Use Railway private networking when GhostCRM Core and adjacent workers live in the same Railway project. If using Neon, prefer pooled connection strings for serverless-style deployment.

