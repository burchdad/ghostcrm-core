# Ghost service invoice pilot: evidence and release gates

This optional next stage is separate from the original PR #2 classifier. It is not wired into the HTTP server and does not configure Stripe or write to any deployed CRM. The separately staged SQL only runs when manually applied; it is outside Prisma's automatic migrations. It deliberately does not handle arbitrary Checkout, split payments or manually recorded receipts.

## Sandbox integration contract

1. Add the current official Stripe Node SDK to the app, lock the version, and verify the dedicated sandbox-restricted API client resolves to the exact configured first-party account. Do not derive account identity from event metadata. Use independent signing secrets and restricted credentials per sandbox and production.
2. Install an explicitly feature-gated ingress for a dedicated first-party account event destination (initially `invoice.paid` only). Before JSON parsing, bound and retain the raw body; use the staged ingress adapter to verify `Stripe-Signature` with the SDK and the destination-specific secret. Leave the feature disabled by default. Reject Connected/organization deliveries in this first-party pilot; preserve all legacy Stripe endpoints.
3. Review the separately staged, PGlite-tested SQL schema for one explicit invoice-to-engagement mapping (account + mode + invoice unique, with organization/deal ownership enforced), inbound claim receipt (account + mode + event ID unique), recorded receipt (account + mode + invoice ID unique), and onboarding task (organization + engagement + task type unique). Persist only non-sensitive evidence: IDs, amounts, disposition, and timestamps. An organization-scoped ops view can report pending or failed work; do not send onboarding mail or provision access in this pilot.
4. Acknowledge a verified delivery only after a durable receipt has been recorded or a prior receipt is confirmed. Use a durable retryable worker to read fresh invoice allocation and captured charge evidence via the read-only adapter. A transient Stripe/DB error is retryable, never proof the invoice was unpaid. In one transaction use the staged record function to lock/recheck the authoritative mapping and record payment and first onboarding task together, enforcing all uniqueness boundaries. Route/worker wiring and multi-connection verification remain pending. Keep unmatched or ambiguous money out of onboarding.
5. Exercise the real sandbox webhook delivery and isolated PostgreSQL concurrency, duplicate events/duplicates by invoice, crash recovery, wrong destination, unavailable provider, renewal, void, partial/refund/dispute and manual payment. Link only a sandbox CRM deal. Refund/dispute lifecycle processing and general Checkout are separate follow-up work; do not expand the live subscribed event set until handled safely.
6. Before a live pilot verify backups/rollback, protected ops view, exact Stripe account + Railway service, feature flag, minimum read permission, and one operator-confirmed invoice mapping. Do not create a live synthetic invoice, make/collect a payment, seed historical invoices, or silently turn on customer-facing onboarding. Record one genuine confirmed delivery without duplicate onboarding before any broader rollout. If anything fails, disable the new destination/worker only; keep existing billing untouched.

## Sources

- [Stripe webhook validation, duplicate handling and event order](https://docs.stripe.com/webhooks)
- [Invoice allocation data](https://docs.stripe.com/api/invoice-payment/object)
- [List invoice allocations](https://docs.stripe.com/api/invoice-payment/list)
- [PaymentIntent retrieve](https://docs.stripe.com/api/payment_intents/retrieve)
- [Charge evidence](https://docs.stripe.com/api/charges/object)

Run offline fixture tests: `node --test tests/stripe-service-invoice-policy.test.mjs tests/stripe-service-invoice-evidence.test.mjs tests/stripe-service-invoice-ingress.test.mjs`. They prove only advisory eligibility and fixture-based evidence and ingress contracts, not real SDK signature verification, durable deduplication, deployment or a live payment.

For the database fixture test, use `@electric-sql/pglite@0.6.3` in a disposable development checkout and run `node --test tests/stripe-service-invoice-persistence.test.mjs`. It proves replay, tenant ownership and transaction rollback under isolated PGlite. It does not test real Stripe delivery, parallel PostgreSQL sessions, production migration impact or deployment. Runtime grants and a queue worker are intentionally not configured.
