import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {processVerifiedPaymentEvent,createPrismaPaymentStore} from '../src/stripe-payment-ledger.mjs';
const schema=readFileSync(new URL('../docs/stripe-payment-ledger.review.sql',import.meta.url),'utf8');
const engine=process.env.GHOSTCRM_REPLAY_ENGINE;
const replayTest=engine?test:test.skip;
const fixtureUrl='postgresql://fixture:fixture@localhost:5432/fixture';
let db,query,store,close,seq=0;
before(async()=>{
 if(!engine)return;
 if(engine==='pglite'){
   const {PGlite}=await import('@electric-sql/pglite');db=new PGlite();
   await db.exec(schema);
   query=async(sql,params)=>(await db.query(sql,params)).rows;
   store={transaction:callback=>db.transaction(tx=>callback(async(sql,params)=>(await tx.query(sql,params)).rows))};
   close=()=>db.close();
 }else if(engine==='prisma'){
   // Reject every non-fixture URL; never inspect or connect to the application's database.
   if(process.env.DATABASE_URL!==fixtureUrl) throw new Error('Only explicitly configured localhost synthetic fixture is permitted');
   const {PrismaClient}=await import('@prisma/client');db=new PrismaClient({datasourceUrl:fixtureUrl});
   await db.$connect();
   for(const statement of schema.replace(/^\s*--.*$/gm,'').split(';').filter(s=>s.trim())) await db.$executeRawUnsafe(statement);
   query=(sql,params)=>db.$queryRawUnsafe(sql,...params);store=createPrismaPaymentStore(db);
   close=()=>db.$disconnect();
 }else throw new Error('Specify GHOSTCRM_REPLAY_ENGINE=pglite or prisma');
});
after(async()=>{if(close)await close()});
async function fixture(external=true){
 const accountId='acct_fixture_'+(++seq),eng='eng_fixture',mode=0;
 await query('INSERT INTO ghost_payment_engagement VALUES($1,$2,$3,$4,$5,$6) RETURNING engagement_id',[accountId,mode,eng,'org_fixture','deal_fixture','usd']);
 for(const objectId of ['in_fixture','cs_fixture']) await query('INSERT INTO ghost_payment_mapping VALUES($1,$2,$3,$4) RETURNING object_id',[accountId,mode,objectId,eng]);
 if(external) await query('INSERT INTO ghost_external_receipt VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING receipt_id',[accountId,mode,'rec_fixture','in_fixture',eng,40000,'usd','received']);
 const count=async(table)=>Number((await query('SELECT count(*) n FROM '+table+' WHERE account_id=$1',[accountId]))[0].n);
 return {accountId,count};
}
const invoice=(id,external=true)=>({id,type:'invoice.paid',livemode:false,data:{object:{id:'in_fixture',amount_paid:40000,status:'paid',currency:'usd',paid_out_of_band:external}}});
const ext={source:'external',objectId:'in_fixture',receiptId:'rec_fixture',amountMinor:40000,currency:'usd'};
const cash={source:'stripe',objectId:'in_fixture',transactionId:'pi_fixture',invoiceId:'in_fixture',amountMinor:40000,currency:'usd'};
const options=(f,evidence=ext,s=store)=>({store:s,accountId:f.accountId,livemode:false,confirmedState:'paid',confirmedPayment:evidence});
replayTest('PostgreSQL: external receipt original, two same-event replays, distinct event id; no new cash or onboarding',async()=>{
 const f=await fixture();
 const a=await processVerifiedPaymentEvent(invoice('evt_first'),options(f));assert.equal(a.action,'reconcile-external');assert.equal(a.suppressCollections,true);assert.equal(a.receiptStatus,'received');
 for(let i=0;i<2;i++)assert.equal((await processVerifiedPaymentEvent(invoice('evt_first'),options(f))).action,'duplicate-event');
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_other'),options(f))).action,'reconcile-external');
 assert.equal(await f.count('ghost_external_receipt'),1);assert.equal(await f.count('ghost_stripe_cash'),0);assert.equal(await f.count('ghost_onboarding_intent'),0);assert.equal(await f.count('ghost_payment_event'),2);
 const row=(await query('SELECT status FROM ghost_external_receipt WHERE account_id=$1',[f.accountId]))[0];assert.equal(row.status,'received');
});
replayTest('PostgreSQL: same and distinct concurrent event deliveries make exactly one payment and onboarding intent',async()=>{
 const f=await fixture(false);
 const results=await Promise.all(['evt_cash','evt_cash','evt_other'].map(id=>processVerifiedPaymentEvent(invoice(id,false),options(f,cash))));
 assert.equal(results.filter(r=>r.action==='record-payment').length,1);
 assert.equal(results.filter(r=>r.action==='duplicate-event').length,1);
 assert.equal(results.filter(r=>r.action==='duplicate-payment').length,1);
 assert.equal(await f.count('ghost_stripe_cash'),1);assert.equal(await f.count('ghost_onboarding_intent'),1);assert.equal(await f.count('ghost_payment_event'),2);
});
replayTest('PostgreSQL: rollback removes cash and event on failed intent; retry succeeds exactly once',async()=>{
 const f=await fixture(false);
 const faulty={transaction:callback=>store.transaction(q=>callback((sql,params)=>{if(sql.startsWith('INSERT INTO ghost_onboarding_intent'))throw new Error('synthetic failure');return q(sql,params)}))};
 await assert.rejects(processVerifiedPaymentEvent(invoice('evt_fail',false),options(f,cash,faulty)),/synthetic failure/);
 for(const table of ['ghost_payment_event','ghost_stripe_cash','ghost_onboarding_intent'])assert.equal(await f.count(table),0);
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_fail',false),options(f,cash))).action,'record-payment');
 for(const table of ['ghost_payment_event','ghost_stripe_cash','ghost_onboarding_intent'])assert.equal(await f.count(table),1);
});
replayTest('PostgreSQL: distinct transaction claiming same invoice is reviewed, cash/intent stay at one',async()=>{
 const f=await fixture(false);
 await processVerifiedPaymentEvent(invoice('evt_first',false),options(f,cash));
 assert.equal((await processVerifiedPaymentEvent(invoice('evt_other',false),options(f,{...cash,transactionId:'pi_other'}))).action,'review');
 assert.equal(await f.count('ghost_stripe_cash'),1);assert.equal(await f.count('ghost_onboarding_intent'),1);
});
