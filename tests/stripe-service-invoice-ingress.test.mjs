import assert from 'node:assert/strict';
import {test} from 'node:test';
import {acceptStripeServiceDelivery} from '../src/stripe-service-invoice-ingress.mjs';
const raw=Buffer.from('signed fixture bytes');
function fixture() {
  const event={object:'event',id:'evt_pilot',type:'invoice.paid',livemode:false,data:{object:{
    object:'invoice',id:'in_pilot',livemode:false,status:'paid',currency:'usd',
    amount_paid:50000,customer:'cus_demo',customer_email:'do-not-store@example.test'}}};
  const receipts=[];
  const input={rawBody:raw,signature:'fixture'};
  const cfg={stripe:{webhooks:{constructEvent:(body,sig,key,tol)=>{
    assert.equal(body,raw); assert.equal(sig,'fixture'); assert.equal(key,'whsec_fixture'); assert.equal(tol,300);
    return event;
  }}},signingSecret:'whsec_fixture',scope:{accountId:'acct_demo',livemode:false},persistReceipt:async r=>{receipts.push(r);return 'queued';}};
  return {input,cfg,event,receipts};
}
test('only sanitized event fields are durably queued after verifying raw bytes',async()=>{
  const {input,cfg,receipts}=fixture();
  assert.deepEqual(await acceptStripeServiceDelivery(input,cfg),{status:200,outcome:'queued'});
  assert.deepEqual(receipts,[{eventId:'evt_pilot',accountId:'acct_demo',livemode:false,invoiceId:'in_pilot',
    stripeEventType:'invoice.paid',invoiceStatus:'paid',invoiceCurrency:'usd',invoiceAmountPaidMinor:50000,customerId:'cus_demo'}]);
});
for(const [name,edit,expected] of [
 ['not enabled',f=>delete f.cfg.signingSecret,503],
 ['missing signature',f=>delete f.input.signature,400],
 ['invalid signature',f=>f.cfg.stripe.webhooks.constructEvent=()=>{throw Error('verification failed');},400],
 ['wrong mode',f=>f.event.livemode=true,400],
 ['connected account event',f=>f.event.account='acct_other',400],
 ['organization event',f=>f.event.context='ctx_other',400],
 ['unsupported event',f=>f.event.type='invoice.created',200],
 ['invalid invoice shape',f=>f.event.data.object.object='payment_intent',400],
 ['raw body too large',f=>f.input.rawBody=Buffer.alloc(256*1024+1),400],
]) test(name+' never queues',async()=>{
 const f=fixture();edit(f);
 assert.equal((await acceptStripeServiceDelivery(f.input,f.cfg)).status,expected);
 assert.equal(f.receipts.length,0);
});
test('unconfirmed persistence is retryable',async()=>{
  const f=fixture();f.cfg.persistReceipt=async()=>undefined;
  assert.equal((await acceptStripeServiceDelivery(f.input,f.cfg)).status,503);
});
test('known duplicate may be acknowledged',async()=>{
  const f=fixture();f.cfg.persistReceipt=async()=>'duplicate';
  assert.deepEqual(await acceptStripeServiceDelivery(f.input,f.cfg),{status:200,outcome:'duplicate'});
});
