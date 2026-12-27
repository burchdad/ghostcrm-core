/** Classify already authenticated, authoritative payment evidence. Never infer cash from invoice.paid alone. */
export function classifyPaymentEvent(event, {livemode, engagement, confirmedState, confirmedPayment, externalReceipt}={}) {
  if (!event || typeof event.id !== 'string' || !event.id.trim() || typeof livemode !== 'boolean' || event.livemode !== livemode) return {action:'ignore',reason:'environment-or-event-mismatch'};
  const object=event.data?.object;
  if (!object || !engagement?.id || !engagement.objectIds?.includes(object.id)) return {action:'reconcile',reason:'unmatched-engagement'};
  if (['charge.refunded','charge.dispute.created','radar.early_fraud_warning.created','invoice.payment_failed','customer.subscription.deleted'].includes(event.type)) return {action:'review',reason:event.type};
  if (['customer.subscription.created','customer.subscription.updated'].includes(event.type)) return {action:'reconcile',reason:'subscription-state-changed'};
  const checkout=['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type), invoice=event.type==='invoice.paid';
  if(!checkout&&!invoice) return {action:'ignore',reason:'unsupported-event'};
  const amount=checkout?object.amount_total:object.amount_paid;
  if(!Number.isSafeInteger(amount)||amount<=0||object.currency!==engagement.currency||(checkout?object.payment_status!=='paid':object.status!=='paid')) return {action:'reconcile',reason:'payment-not-confirmed'};
  if(confirmedState!=='paid') return {action:'reconcile',reason:'authoritative-state-unverified'};
  const sameEvidence=confirmedPayment?.objectId===object.id && confirmedPayment.amountMinor===amount && confirmedPayment.currency===object.currency;
  if(invoice && (object.paid_out_of_band===true||confirmedPayment?.source==='external'||externalReceipt)) {
    if(confirmedPayment?.source==='stripe' || !sameEvidence || confirmedPayment.source!=='external' || externalReceipt?.invoiceId!==object.id || externalReceipt.engagementId!==engagement.id || externalReceipt.receiptId!==confirmedPayment.receiptId || externalReceipt.amountMinor!==amount || externalReceipt.currency!==object.currency || !['received','cleared'].includes(externalReceipt.status)) return {action:'review',reason:'external-receipt-unverified-or-conflicting'};
    return {action:'reconcile-external',reason:'existing-external-receipt',engagementId:engagement.id,eventId:event.id,objectId:object.id,receiptId:externalReceipt.receiptId,receiptStatus:externalReceipt.status,suppressCollections:true};
  }
  if(!sameEvidence || confirmedPayment.source!=='stripe' || typeof confirmedPayment.transactionId!=='string' || !/^pi_[A-Za-z0-9_]+$/.test(confirmedPayment.transactionId) || (invoice && confirmedPayment.invoiceId!==object.id)) return {action:'reconcile',reason:'stripe-cash-evidence-unverified'};
  return {action:'record-payment',engagementId:engagement.id,eventId:event.id,objectId:object.id,transactionId:confirmedPayment.transactionId,invoiceId:confirmedPayment.invoiceId??null,amountMinor:amount,currency:object.currency};
}
