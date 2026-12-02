/** Pure classification of already-verified Stripe events. No I/O or provisioning.
 * Caller must verify event signature, mode, authoritative engagement mapping
 * and current Stripe object state before using this result.
 */
export function classifyPaymentEvent(event, { livemode, engagement, confirmedState } = {}) {
  if (!event || typeof event.id !== 'string' || event.livemode !== livemode) return { action: 'ignore', reason: 'environment-or-event-mismatch' };
  const object = event.data?.object;
  if (!object || !engagement || !engagement.objectIds?.includes(object.id)) return { action: 'reconcile', reason: 'unmatched-engagement' };
  if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created' || event.type === 'radar.early_fraud_warning.created') return { action: 'review', reason: event.type };
  if (event.type === 'invoice.payment_failed' || event.type === 'customer.subscription.deleted') return { action: 'review', reason: event.type };
  if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') return { action: 'reconcile', reason: 'subscription-state-changed' };
  const checkout = ['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type);
  const paidInvoice = event.type === 'invoice.paid';
  if (!checkout && !paidInvoice) return { action: 'ignore', reason: 'unsupported-event' };
  const amount = checkout ? object.amount_total : object.amount_paid;
  if (!Number.isSafeInteger(amount) || amount <= 0 || object.currency !== engagement.currency || (checkout ? object.payment_status !== 'paid' : object.status !== 'paid')) return { action: 'reconcile', reason: 'payment-not-confirmed' };
  if (confirmedState !== 'paid') return { action: 'reconcile', reason: 'authoritative-state-unverified' };
  return { action: 'record-payment', engagementId: engagement.id, eventId: event.id, objectId: object.id, amountMinor: amount, currency: object.currency };
}
