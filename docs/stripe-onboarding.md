# Stripe payment-to-onboarding integration

Status: design and acceptance criteria; not enabled in production.

## Existing verified infrastructure
- Railway ghostcrm_core production: ghostcrm-core service from burchdad/ghostcrm-core main and existing PostgreSQL.
- The older ghostcrm.ai Stripe webhook uses Supabase for SaaS tenant provisioning. The client portal has another enabled webhook. Neither is to be replaced or disabled as part of this work.
- Ghost AI Solutions Stripe account is live. Never create test charges or customers in live mode.

## Scope
Use the existing Railway database and application. Ghost Growth is the proposed $497/month service; Ghost Launch and Advisor are quoted projects. Honor existing negotiated client pricing. Use an explicit Ghost service engagement identifier tied to a verified CRM deal, not email-only matching or arbitrary payment events. Never infer that a payment for software or another client belongs to a Ghost Growth engagement.

## Implementation acceptance
1. Add an isolated Stripe sandbox and use restricted credentials stored in the platform's secret configuration, not Git.
2. Store engagement-to-Stripe object mapping, an idempotent event receipt ledger and an onboarding task record scoped to the organization. Add non-destructive migrations; verify on an isolated database first.
3. Verify Stripe webhook signatures with the official SDK against raw request body, reject wrong environment and scope, and atomically record event processing and resulting changes. Enforce uniqueness on event IDs and onboarding task keys. Handle out-of-order delivery against authoritative payment/subscription state.
4. Handle paid checkout, asynchronous payment success, invoice paid/payment failed, subscription updates/deletion, refunds, disputes and fraud warnings. Never mark a deal paid on an unpaid checkout, a failed invoice, or an unrelated transaction.
5. On confirmed first payment for a mapped engagement, record paid status and create exactly one onboarding task: agreement verification, business details, authorized access, baseline, first delivery milestone. Renewals update payment state but do not repeat onboarding.
6. Provide an authenticated operations view or endpoint for unmatched payments, failed processing, pending onboarding and reconciliation. Retain audit evidence, avoid logging full payment payloads or personal details.
7. Validate sandbox event flows, duplicate delivery, failures, cancellation, wrong mapping and refund/dispute handling; then review live endpoint configuration and applicable tax treatment before activation.
8. Do not modify legacy endpoints, existing customer subscriptions, payment links or billing arrangements as a side effect.

Until activation, review Stripe records through authorized read-only access and prepare onboarding work only for positively matched engagements. Unmatched items require reconciliation, not automatic provisioning.
