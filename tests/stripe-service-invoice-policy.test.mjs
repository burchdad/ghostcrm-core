import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planServiceInvoiceReceipt } from '../src/stripe-service-invoice-policy.mjs';

function sample() {
  return {
    event: {id:'evt_demo', object:'event', type:'invoice.paid', livemode:false, data:{object:{
      object:'invoice', id:'in_demo', livemode:false, status:'paid',
      customer:'cus_demo', currency:'usd', amount_paid:50000}}},
    scope: {accountId:'acct_demo', livemode:false},
    mapping: {kind:'ghost-service', accountId:'acct_demo', livemode:false, active:true,
      invoiceId:'in_demo', customerId:'cus_demo', organizationId:'org_demo',
      engagementId:'eng_demo', dealId:'deal_demo', expectedAmountMinor:50000,
      currency:'usd', purpose:'first-service-payment'},
    verified: {accountId:'acct_demo', livemode:false, invoiceId:'in_demo', customerId:'cus_demo',
      status:'paid', currency:'usd', amountRemainingMinor:0, amountPaidMinor:50000,
      settledByStripe:true, netAllocatedStripeAmountMinor:50000, hasOpenDispute:false, hasRefund:false},
  };
}
test('allocated settled first service invoice is eligible for a single onboarding task', () => {
  const a = planServiceInvoiceReceipt(sample());
  assert.equal(a.action, 'record-payment');
  assert.equal(a.onboardingEligible, true);
  assert.equal(a.organizationId, 'org_demo');
  assert.equal(a.amountMinor, 50000);
});
test('renewals are payment records but not new onboarding', () => {
  const s = sample(); s.mapping.purpose = 'renewal';
  assert.equal(planServiceInvoiceReceipt(s).onboardingEligible, false);
});
for (const [name, mutation, action] of [
  ['unrelated event', s=>s.event.type='invoice.payment_failed','ignore'],
  ['wrong mode', s=>s.event.livemode=true,'ignore'],
  ['connected account', s=>s.event.account='acct_other','ignore'],
  ['organization event', s=>s.event.context='ctx_other','ignore'],
  ['ambiguous customer', s=>s.mapping.customerId='cus_other','review'],
  ['unmapped invoice', s=>s.mapping=null,'review'],
  ['legacy SaaS', s=>s.mapping.kind='legacy-saas','review'],
  ['wrong account on retrieved invoice', s=>s.verified.accountId='acct_other','review'],
  ['zero-dollar invoice', s=>s.event.data.object.amount_paid=0,'review'],
  ['wrong currency', s=>s.verified.currency='eur','review'],
  ['authorized but not paid', s=>s.verified.status='open','review'],
  ['out-of-band receipt', s=>s.verified.settledByStripe=false,'review'],
  ['partial credit settlement', s=>s.verified.netAllocatedStripeAmountMinor=42000,'review'],
  ['refunded receipt', s=>s.verified.hasRefund=true,'review'],
  ['disputed receipt', s=>s.verified.hasOpenDispute=true,'review'],
  ['unknown dispute status', s=>delete s.verified.hasOpenDispute,'review'],
]) test(name + ' never onboards', () => {
  const s=sample(); mutation(s);
  assert.equal(planServiceInvoiceReceipt(s).action, action);
});
