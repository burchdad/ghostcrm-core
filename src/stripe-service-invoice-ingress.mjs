/**
 * Ingress decision for a server route, intentionally not registered by this PR.
 * The server must bound its stream before constructing the raw Buffer. The Stripe
 * client's account binding and feature flag must be checked at service start.
 */
export async function acceptStripeServiceDelivery({rawBody, signature}, {stripe, signingSecret, scope, persistReceipt}) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > 256 * 1024) {
    return {status: 400, outcome:'invalid-body'};
  }
  if (typeof signature !== 'string' || !signature.trim() || signature.length > 4096) {
    return {status: 400, outcome:'invalid-signature'};
  }
  if (typeof signingSecret !== 'string' || !signingSecret.startsWith('whsec_') ||
      !/^acct_.+$/.test(scope?.accountId ?? '') || typeof scope?.livemode !== 'boolean') {
    return {status: 503, outcome:'destination-unavailable'};
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, signingSecret, 300);
  } catch {
    return {status: 400, outcome:'invalid-signature'};
  }
  if (event?.object !== 'event' || !/^evt_.+$/.test(event.id ?? '') ||
      event.livemode !== scope.livemode || event.account != null || event.context != null) {
    return {status: 400, outcome:'unexpected-destination'};
  }
  if (event.type !== 'invoice.paid') return {status: 200, outcome:'ignored-type'};

  const invoice = event.data?.object;
  if (invoice?.object !== 'invoice' || !/^in_.+$/.test(invoice.id ?? '') ||
      invoice.livemode !== scope.livemode) return {status: 400, outcome:'invalid-invoice-event'};

  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  // Persist sanitized fields needed to reconstruct the verified snapshot for the
  // policy. Do not store the request envelope, client contact details or signature.
  const receipt = {
    eventId:event.id, accountId:scope.accountId, livemode:scope.livemode,
    invoiceId:invoice.id, stripeEventType:event.type, invoiceStatus:typeof invoice.status==='string' ? invoice.status : null,
    invoiceCurrency:typeof invoice.currency==='string' && /^[a-z]{3}$/.test(invoice.currency) ? invoice.currency : null,
    invoiceAmountPaidMinor:Number.isSafeInteger(invoice.amount_paid) ? invoice.amount_paid : null,
    customerId:typeof customer==='string' && /^cus_[A-Za-z0-9_]+$/.test(customer) ? customer : null,
  };
  try {
    const result = await persistReceipt(receipt);
    if (result === 'queued' || result === 'duplicate') return {status: 200, outcome:result};
  } catch {
    // A non-2xx result permits retry of an uncommitted receipt.
  }
  return {status: 503, outcome:'receipt-unavailable'};
}
