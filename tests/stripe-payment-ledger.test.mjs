import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {processVerifiedPaymentEvent} from '../src/stripe-payment-ledger.mjs';
const schema=readFileSync(new URL('../docs/stripe-payment-ledger.review.sql',import.meta.url),'utf8');
const acct='acct_fixture', mode=0, engagement='eng_fixture';
function fixture({external=true}={}) {
 const db=new DatabaseSync(':memory:');
 db.exec('PRAGMA foreign_keys=ON;'+schema);
 db.prepare('INSERT INTO ghost_payment_engagement VALUES(?,?,?,?,?,?)').run(acct,mode,engagement,'org_fixture','deal_fixture','usd');
 for (const object of ['in_fixture','cs_fixture']) db.prepare('INSERT INTO ghost_payment_mapping VALUES(?,?,?,?)').run(acct,mode,object,engagement);
 if(external) db.prepare('INSERT INTO ghost_external_receipt VALUES(?,?,?,?,?,?,?,?)').run(acct,mode,'rec_fixture','in_fixture',engagement,40000,'usd','received');
 let injectedFailure=false;
 const store={async transaction(callback){
   db.exec('BEGIN IMMEDIATE');
   try {
     const result=await callback(async(sql,values)=>{
       if(injectedFailure && sql.startsWith('INSERT INTO ghost_onboarding_intent')) throw new Error('synthetic crash after cash insert');
       // Same SQL statements and schema; only binding adapts SQLite to PostgreSQL-style parameters.
       const params={}; values.forEach((v,n)=>{params['$'+(n+1)]=v});
       return db.prepare(sql).all(params);
     });
     db.exec('COMMIT');return result;
   } catch(e) {db.exec('ROLLBACK');throw e;}
 }};
 return {db,store,count:table=>db.prepare('SELECT count(*) n FROM '+table).get().n,setFailure:x=>injectedFailure=x,close:()=>db.close()};
}
const invoice=(id='evt_first',outOfBand=true)=>({id,type:'invoice.paid',livemode:false,data:{object:{id:'in_fixture',amount_paid:40000,status:'paid',currency:'usd',paid_out_of_band:outOfBand}}});
const externalEvidence={source:'external',objectId:'in_fixture',receiptId:'rec_fixture',amountMinor:40000,currency:'usd'};
const cashEvidence={source:'stripe',objectId:'in_fixture',transactionId:'pi_fixture',invoiceId:'in_fixture',amountMinor:40000,currency:'usd'};
const options=(f,confirmedPayment=externalEvidence)=>({store:f.store,accountId:acct,livemode:false,confirmedState:'paid',confirmedPayment});
test('external check already recorded: same event twice + distinct event id = exactly one receipt, zero Stripe cash or onboarding, uncleared remains received',async()=>{
 const f=fixture();try {
 const first=await processVerifiedPaymentEvent(invoice(),options(f));
 assert.equal(first.action,'reconcile-external');assert.equal(first.suppressCollections,true);
 for(let i=0;i<2;i++) assert.equal((await processVerifiedPaymentEvent(invoice(),options(f))).action,'duplicate-event');
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_distinct'),options(f))).action,'reconcile-external');
 assert.equal(f.count('ghost_external_receipt'),1);assert.equal(f.count('ghost_stripe_cash'),0);assert.equal(f.count('ghost_onboarding_intent'),0);assert.equal(f.count('ghost_payment_event'),2);
 assert.equal(f.db.prepare('SELECT status FROM ghost_external_receipt').get().status,'received');
 }finally{f.close()}
});
test('external check without verified receipt or with wrong amount cannot provision',async()=>{
 const f=fixture({external:false});try{
 assert.equal((await processVerifiedPaymentEvent(invoice(),options(f))).action,'review');
 assert.equal(f.count('ghost_stripe_cash'),0);assert.equal(f.count('ghost_onboarding_intent'),0);assert.equal(f.count('ghost_external_receipt'),0);
 }finally{f.close()}
});
test('out-of-band positive amount with misleading Stripe cash evidence is review',async()=>{
 const f=fixture();try{
 assert.equal((await processVerifiedPaymentEvent(invoice(),options(f,cashEvidence))).action,'review');
 assert.equal(f.count('ghost_stripe_cash'),0);assert.equal(f.count('ghost_onboarding_intent'),0);
 }finally{f.close()}
});
test('normal verified Stripe invoice: repeated and distinct event IDs, one cash receipt and one intent',async()=>{
 const f=fixture({external:false});try{
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence))).action,'record-payment');
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence))).action,'duplicate-event');
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_new',false),options(f,cashEvidence))).action,'duplicate-payment');
 assert.equal(f.count('ghost_stripe_cash'),1);assert.equal(f.count('ghost_onboarding_intent'),1);
 }finally{f.close()}
});
test('different verified event type, same Stripe payment intent: no second cash entry',async()=>{
 const f=fixture({external:false});try{
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence))).action,'record-payment');
 const checkout={id:'evt_checkout',type:'checkout.session.completed',livemode:false,data:{object:{id:'cs_fixture',amount_total:40000,payment_status:'paid',currency:'usd'}}};
 assert.equal((await processVerifiedPaymentEvent(checkout,options(f,{...cashEvidence,objectId:'cs_fixture'}))).action,'duplicate-payment');
 assert.equal(f.count('ghost_stripe_cash'),1);assert.equal(f.count('ghost_onboarding_intent'),1);
 }finally{f.close()}
});
test('different payment intent claiming the same invoice goes to review',async()=>{
 const f=fixture({external:false});try{
 await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence));
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_new',false),options(f,{...cashEvidence,transactionId:'pi_other'}))).action,'review');
 assert.equal(f.count('ghost_stripe_cash'),1);assert.equal(f.count('ghost_onboarding_intent'),1);
 }finally{f.close()}
});
test('transaction rollback failure after insert leaves no event/cash/intent and retry creates exactly one each',async()=>{
 const f=fixture({external:false});try{
 f.setFailure(true);await assert.rejects(processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence)),/synthetic crash/);
 assert.equal(f.count('ghost_payment_event'),0);assert.equal(f.count('ghost_stripe_cash'),0);assert.equal(f.count('ghost_onboarding_intent'),0);
 f.setFailure(false);assert.equal((await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence))).action,'record-payment');
 assert.equal(f.count('ghost_payment_event'),1);assert.equal(f.count('ghost_stripe_cash'),1);assert.equal(f.count('ghost_onboarding_intent'),1);
 }finally{f.close()}
});
test('wrong account/mode never accesses mapped engagement or creates cash',async()=>{
 const f=fixture({external:false});try{
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_cash',false),{...options(f,cashEvidence),accountId:'acct_other'})).action,'reconcile');
 assert.equal((await processVerifiedPaymentEvent({...invoice('evt_live',false),livemode:true},options(f,cashEvidence))).action,'ignore');
 assert.equal(f.count('ghost_stripe_cash'),0);assert.equal(f.count('ghost_onboarding_intent'),0);
 }finally{f.close()}
});
test('same event id with different object is review, not new payment',async()=>{
 const f=fixture({external:false});try{
 await processVerifiedPaymentEvent(invoice('evt_cash',false),options(f,cashEvidence));
 const checkout={id:'evt_cash',type:'checkout.session.completed',livemode:false,data:{object:{id:'cs_fixture',amount_total:40000,payment_status:'paid',currency:'usd'}}};
 assert.equal((await processVerifiedPaymentEvent(checkout,options(f,{...cashEvidence,objectId:'cs_fixture'}))).action,'review');
 assert.equal(f.count('ghost_stripe_cash'),1);
 }finally{f.close()}
});
