/**
 * Pure policy for first-party Ghost service invoice receipts.
 * Wiring intentionally separate: the caller must verify the raw Stripe signature,
 * derive scope from its own configured destination, fetch invoice/payment evidence
 * using restricted credentials, and obtain the mapping from persisted CRM records.
 */
export function planServiceInvoiceReceipt({event, scope, mapping, verified} = {}) {
  const review = reason => ({ action: 'review', reason });
  const ignore = reason => ({ action: 'ignore', reason });
  if (!event || event.object !== 'event' || event.type !== 'invoice.paid') return ignore('unsupported-event');
  const invoice = event.data?.object;
  const stripeObjectId = value => typeof value === 'string' ? value : value?.id;
  const matchesId = (id, prefix) => typeof id === 'string' && id.startsWith(prefix) && id.length > prefix.length;

  // Dedicated first-party account endpoint, not a Connect or organization destination.
  if (!matchesId(event.id, 'evt_') || !matchesId(scope?.accountId, 'acct_') ||
      typeof scope?.livemode !== 'boolean' || event.livemode !== scope.livemode ||
      event.account != null || event.context != null) return ignore('destination-scope-mismatch');
  if (!invoice || invoice.object !== 'invoice' || !matchesId(invoice.id, 'in_') ||
      invoice.livemode !== scope.livemode) return review('invoice-evidence-invalid');

  if (!mapping || mapping.kind !== 'ghost-service' || !mapping.engagementId ||
      !mapping.dealId || !mapping.organizationId || mapping.active !== true ||
      mapping.accountId !== scope.accountId || mapping.livemode !== scope.livemode ||
      mapping.invoiceId !== invoice.id || !matchesId(mapping.customerId, 'cus_') ||
      mapping.customerId !== stripeObjectId(invoice.customer) ||
      !Number.isSafeInteger(mapping.expectedAmountMinor) || mapping.expectedAmountMinor <= 0 ||
      !/^[a-z]{3}$/.test(mapping.currency ?? '')) return review('no-authoritative-service-match');

  if (!verified || verified.accountId !== scope.accountId || verified.livemode !== scope.livemode ||
      verified.invoiceId !== mapping.invoiceId || verified.customerId !== mapping.customerId ||
      verified.status !== 'paid' || verified.amountRemainingMinor !== 0 ||
      verified.currency !== mapping.currency ||
      verified.amountPaidMinor !== mapping.expectedAmountMinor ||
      invoice.status !== 'paid' || invoice.currency !== mapping.currency ||
      invoice.amount_paid !== mapping.expectedAmountMinor) return review('invoice-state-mismatch');

  // A paid invoice may have been recorded out of band, settled by credit, or refunded.
  // The Stripe adapter must normalize paid allocation and net captured Stripe funds,
  // not derive them from invoice.status or invoice.amount_paid alone.
  if (verified.settledByStripe !== true || verified.netAllocatedStripeAmountMinor !== mapping.expectedAmountMinor ||
      verified.hasOpenDispute !== false || verified.hasRefund !== false) return review('stripe-funds-not-confirmed');

  return {
    action: 'record-payment',
    eventId: event.id,
    accountId: scope.accountId,
    livemode: scope.livemode,
    invoiceId: mapping.invoiceId,
    organizationId: mapping.organizationId,
    engagementId: mapping.engagementId,
    dealId: mapping.dealId,
    amountMinor: verified.amountPaidMinor,
    currency: mapping.currency,
    onboardingEligible: mapping.purpose === 'first-service-payment',
  };
}
