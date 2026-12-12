-- Review-only Ghost Stripe persistence pilot. NOT a Prisma migration.
-- Apply solely in the explicitly isolated sandbox until all release gates pass.
BEGIN;
CREATE SCHEMA ghost_stripe;
REVOKE ALL ON SCHEMA ghost_stripe FROM PUBLIC;

CREATE TABLE ghost_stripe.engagement (
  organization_id text NOT NULL REFERENCES public."Organization"(id) ON DELETE RESTRICT,
  id text NOT NULL,
  deal_id text NOT NULL REFERENCES public."Deal"(id) ON DELETE RESTRICT,
  PRIMARY KEY (organization_id, id),
  UNIQUE (deal_id)
);

CREATE FUNCTION ghost_stripe.guard_engagement_deal_owner()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, ghost_stripe AS $$
BEGIN
  PERFORM 1 FROM public."Deal" WHERE id=NEW.deal_id AND "organizationId"=NEW.organization_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Deal is outside the engagement organization' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER engagement_deal_owner BEFORE INSERT OR UPDATE
  ON ghost_stripe.engagement FOR EACH ROW EXECUTE FUNCTION ghost_stripe.guard_engagement_deal_owner();

CREATE TABLE ghost_stripe.invoice_mapping (
  account_id text NOT NULL CHECK (account_id ~ '^acct_[A-Za-z0-9_]+$'),
  livemode boolean NOT NULL,
  invoice_id text NOT NULL CHECK (invoice_id ~ '^in_[A-Za-z0-9_]+$'),
  organization_id text NOT NULL,
  engagement_id text NOT NULL,
  customer_id text NOT NULL CHECK (customer_id ~ '^cus_[A-Za-z0-9_]+$'),
  expected_amount_minor bigint NOT NULL CHECK (expected_amount_minor > 0 AND expected_amount_minor <= 9007199254740991),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  purpose text NOT NULL CHECK (purpose IN ('first-service-payment','renewal')),
  active boolean NOT NULL DEFAULT FALSE,
  PRIMARY KEY (account_id, livemode, invoice_id),
  FOREIGN KEY (organization_id, engagement_id) REFERENCES ghost_stripe.engagement(organization_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX one_active_first_invoice_per_engagement
  ON ghost_stripe.invoice_mapping(organization_id, engagement_id, livemode)
  WHERE active AND purpose = 'first-service-payment';

CREATE TABLE ghost_stripe.receipt (
  account_id text NOT NULL CHECK (account_id ~ '^acct_[A-Za-z0-9_]+$'),
  livemode boolean NOT NULL,
  event_id text NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9_]+$'),
  invoice_id text NOT NULL CHECK (invoice_id ~ '^in_[A-Za-z0-9_]+$'),
  invoice_status text,
  currency text,
  invoice_amount_paid_minor bigint,
  customer_id text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processed')),
  received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at timestamptz,
  PRIMARY KEY (account_id, livemode, event_id)
);

CREATE TABLE ghost_stripe.payment (
  account_id text NOT NULL,
  livemode boolean NOT NULL,
  invoice_id text NOT NULL,
  event_id text NOT NULL,
  organization_id text NOT NULL,
  engagement_id text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9007199254740991),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, livemode, invoice_id),
  FOREIGN KEY (account_id, livemode, invoice_id) REFERENCES ghost_stripe.invoice_mapping(account_id, livemode, invoice_id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, livemode, event_id) REFERENCES ghost_stripe.receipt(account_id, livemode, event_id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, engagement_id) REFERENCES ghost_stripe.engagement(organization_id, id) ON DELETE RESTRICT
);

CREATE TABLE ghost_stripe.onboarding (
  organization_id text NOT NULL,
  engagement_id text NOT NULL,
  livemode boolean NOT NULL,
  task_type text NOT NULL DEFAULT 'first-service-onboarding' CHECK (task_type = 'first-service-onboarding'),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, engagement_id, livemode, task_type),
  FOREIGN KEY (organization_id, engagement_id) REFERENCES ghost_stripe.engagement(organization_id, id) ON DELETE RESTRICT
);

CREATE FUNCTION ghost_stripe.enqueue_invoice_paid(
  p_account text, p_live boolean, p_event text, p_invoice text, p_status text,
  p_currency text, p_amount bigint, p_customer text
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, ghost_stripe
AS $$
BEGIN
  INSERT INTO ghost_stripe.receipt(account_id,livemode,event_id,invoice_id,invoice_status,currency,invoice_amount_paid_minor,customer_id)
  VALUES(p_account,p_live,p_event,p_invoice,p_status,p_currency,p_amount,p_customer)
  ON CONFLICT (account_id,livemode,event_id) DO NOTHING;
  IF FOUND THEN RETURN 'queued'; END IF;
  IF EXISTS (SELECT 1 FROM ghost_stripe.receipt
    WHERE account_id=p_account AND livemode=p_live AND event_id=p_event AND invoice_id=p_invoice
      AND invoice_status IS NOT DISTINCT FROM p_status AND currency IS NOT DISTINCT FROM p_currency
      AND invoice_amount_paid_minor IS NOT DISTINCT FROM p_amount AND customer_id IS NOT DISTINCT FROM p_customer) THEN
    RETURN 'duplicate';
  END IF;
  RAISE EXCEPTION 'Stripe event scope conflicts with a stored receipt' USING ERRCODE='22000';
END
$$;

-- Only call after fresh Stripe evidence passed the policy. The receipt stores
-- the signed snapshot but never the signature, payload, or API key.
CREATE FUNCTION ghost_stripe.record_verified_payment(
  p_account text, p_live boolean, p_event text, p_invoice text, p_org text,
  p_engagement text, p_deal text, p_amount bigint, p_currency text
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, ghost_stripe
AS $$
DECLARE
  v_receipt ghost_stripe.receipt%ROWTYPE;
  v_mapping ghost_stripe.invoice_mapping%ROWTYPE;
  v_onboarding boolean;
BEGIN
  SELECT * INTO v_receipt FROM ghost_stripe.receipt
    WHERE account_id=p_account AND livemode=p_live AND event_id=p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing-receipt'; END IF;
  IF v_receipt.invoice_id IS DISTINCT FROM p_invoice OR v_receipt.currency IS DISTINCT FROM p_currency
    OR v_receipt.invoice_status IS DISTINCT FROM 'paid'
    OR v_receipt.invoice_amount_paid_minor IS DISTINCT FROM p_amount THEN
    RETURN 'snapshot-mismatch';
  END IF;

  SELECT m.* INTO v_mapping FROM ghost_stripe.invoice_mapping m
    JOIN ghost_stripe.engagement g ON g.organization_id=m.organization_id AND g.id=m.engagement_id
    JOIN public."Deal" d ON d.id=g.deal_id AND d."organizationId"=g.organization_id
    WHERE m.account_id=p_account AND m.livemode=p_live AND m.invoice_id=p_invoice AND m.active
      AND m.organization_id=p_org AND m.engagement_id=p_engagement AND g.deal_id=p_deal
      AND m.expected_amount_minor=p_amount AND m.currency=p_currency AND m.customer_id=v_receipt.customer_id
    FOR UPDATE OF m, g, d;
  IF NOT FOUND THEN RETURN 'mapping-mismatch'; END IF;
  IF v_receipt.state = 'processed' THEN RETURN 'duplicate-event'; END IF;

  INSERT INTO ghost_stripe.payment(account_id,livemode,invoice_id,event_id,organization_id,engagement_id,amount_minor,currency)
  VALUES(p_account,p_live,p_invoice,p_event,p_org,p_engagement,p_amount,p_currency)
  ON CONFLICT (account_id,livemode,invoice_id) DO NOTHING;
  IF NOT FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM ghost_stripe.payment WHERE account_id=p_account AND livemode=p_live
      AND invoice_id=p_invoice AND organization_id=p_org AND engagement_id=p_engagement
      AND amount_minor=p_amount AND currency=p_currency) THEN
      RETURN 'recorded-payment-mismatch';
    END IF;
    UPDATE ghost_stripe.receipt SET state='processed',processed_at=CURRENT_TIMESTAMP
      WHERE account_id=p_account AND livemode=p_live AND event_id=p_event;
    RETURN 'duplicate-invoice';
  END IF;

  v_onboarding := FALSE;
  IF v_mapping.purpose = 'first-service-payment' THEN
    INSERT INTO ghost_stripe.onboarding(organization_id,engagement_id,livemode)
    VALUES(p_org,p_engagement,p_live)
    ON CONFLICT (organization_id,engagement_id,livemode,task_type) DO NOTHING;
    v_onboarding := FOUND;
  END IF;
  UPDATE ghost_stripe.receipt SET state='processed',processed_at=CURRENT_TIMESTAMP
    WHERE account_id=p_account AND livemode=p_live AND event_id=p_event;
  IF v_onboarding THEN RETURN 'recorded-onboarding'; END IF;
  RETURN 'recorded-payment';
END
$$;

-- Deliberately no runtime grants or application wiring in this review file.
REVOKE ALL ON ALL TABLES IN SCHEMA ghost_stripe FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ghost_stripe FROM PUBLIC;
COMMIT;
