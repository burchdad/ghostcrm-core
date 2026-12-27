import { classifyPaymentEvent } from './stripe-payment-classifier.mjs';
// Only call after official Stripe SDK verification and account/mode + authoritative object inspection.
// transaction(callback) must commit/rollback atomically. query() accepts fixed SQL + bound values and returns rows.
// Do not pass webhook metadata as authoritative mapping or payment evidence.
export async function processVerifiedPaymentEvent(event, {store,accountId,livemode,confirmedState,confirmedPayment}={}) {
  if(typeof accountId!=='string'||!accountId.trim()||typeof livemode!=='boolean'||event?.livemode!==livemode||typeof event?.id!=='string'||!event.id.trim()) return {action:'ignore',reason:'environment-or-event-mismatch'};
  const mode=livemode?1:0, objectId=event.data?.object?.id;
  if(typeof objectId!=='string'||!objectId.trim()) return {action:'ignore',reason:'missing-object-id'};
  return store.transaction(async query=>{
    const rows=await query(`INSERT INTO ghost_payment_event(account_id,mode,event_id,object_id,event_type,outcome) VALUES($1,$2,$3,$4,$5,'processing') ON CONFLICT DO NOTHING RETURNING event_id`,[accountId,mode,event.id,objectId,event.type??'unknown']);
    if(!rows.length) {
      const existing=(await query('SELECT object_id,event_type,outcome FROM ghost_payment_event WHERE account_id=$1 AND mode=$2 AND event_id=$3',[accountId,mode,event.id]))[0];
      if(!existing||existing.object_id!==objectId||existing.event_type!==(event.type??'unknown')) return {action:'review',reason:'event-identity-conflict'};
      return {action:'duplicate-event',priorOutcome:existing.outcome};
    }
    const mapping=(await query(`SELECT e.engagement_id,e.currency,e.organization_id FROM ghost_payment_mapping m JOIN ghost_payment_engagement e ON e.account_id=m.account_id AND e.mode=m.mode AND e.engagement_id=m.engagement_id WHERE m.account_id=$1 AND m.mode=$2 AND m.object_id=$3`,[accountId,mode,objectId]))[0];
    const engagement=mapping?{id:mapping.engagement_id,objectIds:[objectId],currency:mapping.currency}:undefined;
    const receiptInvoiceId=event.type==='invoice.paid'?objectId:confirmedPayment?.invoiceId;
    const existingExternal=receiptInvoiceId?(await query('SELECT receipt_id,invoice_id,engagement_id,amount_minor,currency,status FROM ghost_external_receipt WHERE account_id=$1 AND mode=$2 AND invoice_id=$3',[accountId,mode,receiptInvoiceId]))[0]:undefined;
    const externalReceipt=existingExternal?{receiptId:existingExternal.receipt_id,invoiceId:existingExternal.invoice_id,engagementId:existingExternal.engagement_id,amountMinor:Number(existingExternal.amount_minor),currency:existingExternal.currency,status:existingExternal.status}:undefined;
    let result=classifyPaymentEvent(event,{livemode,engagement,confirmedState,confirmedPayment,externalReceipt});
    if(externalReceipt && result.action==='record-payment') result={action:'review',reason:'external-receipt-conflicts-with-stripe-cash'};
    if(result.action==='record-payment') {
      const inserted=await query(`INSERT INTO ghost_stripe_cash(account_id,mode,transaction_id,invoice_id,engagement_id,amount_minor,currency) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING transaction_id`,[accountId,mode,result.transactionId,result.invoiceId,result.engagementId,result.amountMinor,result.currency]);
      if(!inserted.length) {
        const matches=await query('SELECT transaction_id,invoice_id,engagement_id,amount_minor,currency FROM ghost_stripe_cash WHERE account_id=$1 AND mode=$2 AND (transaction_id=$3 OR invoice_id=$4)',[accountId,mode,result.transactionId,result.invoiceId]);
        const same=matches.length===1&&matches[0].transaction_id===result.transactionId&&matches[0].engagement_id===result.engagementId&&matches[0].invoice_id===result.invoiceId&&Number(matches[0].amount_minor)===result.amountMinor&&matches[0].currency===result.currency;
        result={action:same?'duplicate-payment':'review',reason:same?'existing-stripe-cash':'stripe-cash-identity-conflict'};
      } else {
        // The scoped task is an intent row only: no side effects or provisioning inside a webhook.
        await query(`INSERT INTO ghost_onboarding_intent(account_id,mode,engagement_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING engagement_id`,[accountId,mode,result.engagementId]);
      }
    }
    if(result.action==='reconcile-external') {
      const cash=await query('SELECT transaction_id FROM ghost_stripe_cash WHERE account_id=$1 AND mode=$2 AND invoice_id=$3',[accountId,mode,objectId]);
      if(cash.length) result={action:'review',reason:'external-receipt-conflicts-with-stripe-cash'};
    }
    await query('UPDATE ghost_payment_event SET outcome=$4 WHERE account_id=$1 AND mode=$2 AND event_id=$3 RETURNING event_id',[accountId,mode,event.id,result.action]);
    return result;
  });
}
// Optional adapter candidate; deliberately unconnected to the application.
// Fixed SQL only; values are passed separately, never concatenated.
export function createPrismaPaymentStore(prisma) {
  return {transaction:callback=>prisma.$transaction(tx=>callback((sql,values)=>tx.$queryRawUnsafe(sql,...values)))};
}
