/**
 * Read-only Stripe evidence adapter for the conservative one-payment pilot.
 * Pass an initialized Stripe SDK client with the account's restricted key.
 * The caller must supply a pre-verified first-party account ID, never one
 * presented by the webhook. This module does not receive the webhook itself.
 */
export async function readServiceInvoiceEvidence(stripe, {accountId, livemode, invoiceId}) {
  const id = value => typeof value === 'string' ? value : value?.id;
  if (typeof livemode !== 'boolean' || !/^acct_.+$/.test(accountId ?? '') || !/^in_.+$/.test(invoiceId ?? '')) {
    throw new Error('Invalid invoice evidence scope');
  }
  const invoice = await stripe.invoices.retrieve(invoiceId);
  const missing = { accountId, livemode, invoiceId, settledByStripe: false };
  if (invoice?.id !== invoiceId || invoice.livemode !== livemode ||
      invoice.status !== 'paid' || invoice.amount_remaining !== 0 ||
      !Number.isSafeInteger(invoice.amount_paid) || invoice.amount_paid <= 0) return missing;
  const page = await stripe.invoicePayments.list({invoice: invoiceId, status: 'paid', limit: 2});
  if (page?.has_more !== false || page?.data?.length !== 1) return missing;
  const allocation = page.data[0];
  if (id(allocation.invoice) !== invoiceId || allocation.livemode !== livemode ||
      allocation.status !== 'paid' || allocation.amount_paid !== invoice.amount_paid ||
      allocation.currency !== invoice.currency || allocation.payment?.type !== 'payment_intent') return missing;
  const intentId = id(allocation.payment.payment_intent);
  if (!/^pi_.+$/.test(intentId ?? '')) return missing;
  const intent = await stripe.paymentIntents.retrieve(intentId, {expand:['latest_charge']});
  const charge = intent?.latest_charge;
  const customerId = id(invoice.customer);
  if (!/^cus_.+$/.test(customerId ?? '') || intent?.id !== intentId ||
      intent.livemode !== livemode || intent.status !== 'succeeded' ||
      intent.currency !== invoice.currency || intent.amount_received !== invoice.amount_paid ||
      id(intent.customer) !== customerId ||
      charge?.object !== 'charge' || id(charge.payment_intent) !== intentId ||
      charge.livemode !== livemode || charge.status !== 'succeeded' ||
      charge.paid !== true || charge.captured !== true || charge.currency !== invoice.currency ||
      id(charge.customer) !== customerId || charge.amount_captured !== invoice.amount_paid ||
      !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 ||
      charge.amount_refunded > charge.amount_captured ||
      typeof charge.refunded !== 'boolean' || typeof charge.disputed !== 'boolean') return missing;
  return {
    accountId, livemode, invoiceId, customerId,
    status: invoice.status,
    currency: invoice.currency,
    amountRemainingMinor: invoice.amount_remaining,
    amountPaidMinor: invoice.amount_paid,
    settledByStripe: true,
    netAllocatedStripeAmountMinor: charge.amount_captured - charge.amount_refunded,
    hasRefund: charge.refunded || charge.amount_refunded > 0,
    // The charge flag is conservative: any dispute needs operator review.
    hasOpenDispute: charge.disputed,
  };
}
