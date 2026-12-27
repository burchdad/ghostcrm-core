-- Additive review-only schema; do NOT apply to production.
-- Use an isolated database, not the existing Railway production DATABASE_URL.
CREATE TABLE ghost_payment_engagement (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL CHECK(mode IN (0,1)), engagement_id TEXT NOT NULL,
  organization_id TEXT NOT NULL, deal_id TEXT NOT NULL, currency TEXT NOT NULL,
  PRIMARY KEY(account_id,mode,engagement_id)
);
CREATE TABLE ghost_payment_mapping (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL, object_id TEXT NOT NULL, engagement_id TEXT NOT NULL,
  PRIMARY KEY(account_id,mode,object_id),
  FOREIGN KEY(account_id,mode,engagement_id) REFERENCES ghost_payment_engagement(account_id,mode,engagement_id)
);
CREATE TABLE ghost_external_receipt (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL, receipt_id TEXT NOT NULL, invoice_id TEXT NOT NULL,
  engagement_id TEXT NOT NULL, amount_minor BIGINT NOT NULL CHECK(amount_minor>0), currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received','cleared')),
  PRIMARY KEY(account_id,mode,receipt_id), UNIQUE(account_id,mode,invoice_id),
  FOREIGN KEY(account_id,mode,engagement_id) REFERENCES ghost_payment_engagement(account_id,mode,engagement_id)
);
CREATE TABLE ghost_stripe_cash (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL, transaction_id TEXT NOT NULL, invoice_id TEXT,
  engagement_id TEXT NOT NULL, amount_minor BIGINT NOT NULL CHECK(amount_minor>0), currency TEXT NOT NULL,
  PRIMARY KEY(account_id,mode,transaction_id), UNIQUE(account_id,mode,invoice_id),
  FOREIGN KEY(account_id,mode,engagement_id) REFERENCES ghost_payment_engagement(account_id,mode,engagement_id)
);
CREATE TABLE ghost_payment_event (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL CHECK(mode IN (0,1)), event_id TEXT NOT NULL, object_id TEXT NOT NULL,
  event_type TEXT NOT NULL, outcome TEXT NOT NULL,
  PRIMARY KEY(account_id,mode,event_id)
);
CREATE TABLE ghost_onboarding_intent (
  account_id TEXT NOT NULL, mode INTEGER NOT NULL, engagement_id TEXT NOT NULL,
  PRIMARY KEY(account_id,mode,engagement_id),
  FOREIGN KEY(account_id,mode,engagement_id) REFERENCES ghost_payment_engagement(account_id,mode,engagement_id)
);
