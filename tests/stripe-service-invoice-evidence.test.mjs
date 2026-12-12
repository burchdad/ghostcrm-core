import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readServiceInvoiceEvidence } from '../src/stripe-service-invoice-evidence.mjs';

function fixture() {
  const scope={accountId:'acct_demo', livemode:false, invoiceId:'in_pilot'};
  const invoice={id:'in_pilot', livemode:false, customer:'cus_pilot', currency:'usd', status:'paid', amount_paid:50000, amount_remaining:0};
  const payments={has_more:false, data:[{id:'inpay_pilot', invoice:'in_pilot', livemode:false, currency:'usd',
    status:'paid', amount_paid:50000, payment:{type:'payment_intent',payment_intent:'pi_pilot'}}]};
  const charge={object:'charge', status:'succeeded', paid:true, captured:true, payment_intent:'pi_pilot',
    livemode:false, customer:'cus_pilot', currency:'usd', amount_captured:50000, amount_refunded:0,
    refunded:false, disputed:false};
  const intent={id:'pi_pilot', livemode:false, status:'succeeded', customer:'cus_pilot', currency:'usd', amount_received:50000,latest_charge:charge};
  const stripe={
    invoices:{retrieve:async id=>{assert.equal(id,'in_pilot');return invoice;}},
    invoicePayments:{list:async params=>{assert.deepEqual(params,{invoice:'in_pilot',status:'paid',limit:2});return payments;}},
    paymentIntents:{retrieve:async (id,opts)=>{assert.equal(id,'pi_pilot');assert.deepEqual(opts,{expand:['latest_charge']});return intent;}},
  };
  return {stripe,scope,invoice,payments,intent,charge};
}
test('one paid invoice allocation and expanded captured charge confirm Stripe money', async()=>{
  const f=fixture();
  const v=await readServiceInvoiceEvidence(f.stripe,f.scope);
  assert.equal(v.settledByStripe,true);
  assert.equal(v.netAllocatedStripeAmountMinor,50000);
  assert.equal(v.hasRefund,false);
  assert.equal(v.hasOpenDispute,false);
});
test('partial refund is reflected in fresh evidence and is not mistaken for full funds',async()=>{
  const f=fixture();f.charge.amount_refunded=500;
  const v=await readServiceInvoiceEvidence(f.stripe,f.scope);
  assert.equal(v.netAllocatedStripeAmountMinor,49500);
  assert.equal(v.hasRefund,true);
});
for(const [name,edit] of [
  ['multi-payment invoice',f=>f.payments.has_more=true],
  ['manual payment record',f=>f.payments.data[0].payment.type='payment_record'],
  ['no invoice allocation',f=>f.payments.data=[]],
  ['payment fetched from wrong mode',f=>f.intent.livemode=true],
  ['invoice still open',f=>f.invoice.status='open'],
  ['other invoice allocation',f=>f.payments.data[0].invoice='in_other'],
  ['underpaid allocation',f=>f.payments.data[0].amount_paid=30000],
  ['other customer intent',f=>f.intent.customer='cus_other'],
  ['uncaptured charge',f=>f.charge.captured=false],
  ['unexpected overpayment allocation',f=>f.charge.amount_captured=60000],
  ['unknown dispute state',f=>delete f.charge.disputed],
]) test(name+' fails closed',async()=>{
  const f=fixture();edit(f);
  assert.equal((await readServiceInvoiceEvidence(f.stripe,f.scope)).settledByStripe,false);
});
test('provider fetch errors propagate for retry, not acknowledgement as unpaid',async()=>{
  const f=fixture();f.stripe.invoices.retrieve=async()=>{throw Error('provider unavailable');};
  await assert.rejects(readServiceInvoiceEvidence(f.stripe,f.scope),/provider unavailable/);
});
