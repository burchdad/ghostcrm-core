import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer,request} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import Stripe from 'stripe';
import {createStripeWebhookFixture} from '../../src/stripe-webhook-fixture.mjs';
const apiVersion='2026-12-16.endive',accountId='acct_fixture_http',signingSecret='whsec_fixture_'+randomBytes(32).toString('hex');
const stripeClient=new Stripe('synthetic-fixture-not-an-api-key',{apiVersion});
let db,server,port,resolverCalls=0,failResolver=false,invalidScope=false,failStore=false;
const schema=readFileSync(new URL('../../docs/stripe-payment-ledger.review.sql',import.meta.url),'utf8');
const store={async transaction(cb){db.exec('BEGIN IMMEDIATE');try{const result=await cb(async(sql,values)=>{if(failStore&&sql.startsWith('UPDATE ghost_payment_event'))throw new Error('synthetic');const params={};values.forEach((v,n)=>params['$'+(n+1)]=v);return db.prepare(sql).all(params)});db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}};
const count=table=>db.prepare('SELECT count(*) n FROM '+table).get().n;
const fixtureEvent=(id='evt_http',extra={})=>({id,object:'event',type:'invoice.paid',livemode:false,account:accountId,api_version:apiVersion,data:{object:{id:'in_http',amount_paid:40000,status:'paid',currency:'usd',paid_out_of_band:true,metadata:{paymentSource:'stripe',receiptId:'untrusted'}}},...extra});
const header=(payload,timestamp)=>stripeClient.webhooks.generateTestHeaderString({payload,secret:signingSecret,...(timestamp===undefined?{}:{timestamp})});
const cfg={fixtureMode:true,stripeClient,signingSecret,accountId,apiVersion,store,maxBodyBytes:4096,resolveEvidence:async(ref)=>{
 resolverCalls++;
 assert.deepEqual(Object.keys(ref).sort(),['accountId','apiVersion','eventId','eventType','livemode','objectId']);
 if(failResolver)throw new Error('synthetic resolver failure');
 return {accountId:invalidScope?'acct_fixture_other':accountId,livemode:false,apiVersion,objectId:ref.objectId,state:'paid',payment:ref.objectId==='in_cash'?{source:'stripe',objectId:ref.objectId,transactionId:'pi_http',invoiceId:'in_cash',amountMinor:40000,currency:'usd'}:{source:'external',objectId:ref.objectId,amountMinor:40000,currency:'usd',receiptId:'rec_http'}};
}};
before(async()=>{
 db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON;'+schema);
 db.prepare('INSERT INTO ghost_payment_engagement VALUES(?,?,?,?,?,?)').run(accountId,0,'eng_http','org_http','deal_http','usd');
 db.prepare('INSERT INTO ghost_payment_mapping VALUES(?,?,?,?)').run(accountId,0,'in_http','eng_http');
 db.prepare('INSERT INTO ghost_payment_engagement VALUES(?,?,?,?,?,?)').run(accountId,0,'eng_cash','org_http','deal_cash','usd');
 db.prepare('INSERT INTO ghost_payment_mapping VALUES(?,?,?,?)').run(accountId,0,'in_cash','eng_cash');
 db.prepare('INSERT INTO ghost_external_receipt VALUES(?,?,?,?,?,?,?,?)').run(accountId,0,'rec_http','in_http','eng_http',40000,'usd','received');
 server=createServer({requestTimeout:5000,headersTimeout:5000},createStripeWebhookFixture(cfg));
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});port=server.address().port;
});
after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));if(db)db.close()});
async function send(payload,{signature=header(payload),method='POST',path='/__fixture/stripe/webhook',type='application/json',includeLength=true}={}){
 const headers={'content-type':type};if(signature!==null)headers['stripe-signature']=signature;if(includeLength)headers['content-length']=Buffer.byteLength(payload);
 return new Promise((resolve,reject)=>{
 const req=request({host:'127.0.0.1',port,path,method,headers},res=>{let response='';res.on('data',c=>response+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(response)}))});req.on('error',reject);req.end(payload);
 });
}
test('fixture cannot be configured with production account, real-signing-secret-shaped config, or fixtureMode off',()=>{
 for(const extra of [{accountId:'acct_live_unknown'},{signingSecret:'whsec_non_fixture'},{fixtureMode:false}])assert.throws(()=>createStripeWebhookFixture({...cfg,...extra}),/Synthetic fixture/);
});
test('wrong route, method and content type are rejected before evidence or DB access',async()=>{
 const payload=JSON.stringify(fixtureEvent());const start=resolverCalls;
 assert.equal((await send(payload,{path:'/stripe/webhook'})).status,404);assert.equal((await send(payload,{method:'PUT'})).status,405);assert.equal((await send(payload,{type:'text/plain'})).status,415);
 assert.equal(resolverCalls,start);assert.equal(count('ghost_payment_event'),0);
});
test('missing, tampered, invalid, old, future or duplicate signatures fail without evidence/ledger calls',async()=>{
 const payload=JSON.stringify(fixtureEvent()),start=resolverCalls,now=Math.floor(Date.now()/1000);
 for(const [body,sig] of [[payload,null],[payload,'t='+now+',v1=bad'],[payload+' ',header(payload)],[payload,header(payload,now-600)],[payload,header(payload,now+600)],[payload,[header(payload),header(payload)]]])assert.equal((await send(body,{signature:sig})).status,400);
 assert.equal(resolverCalls,start);assert.equal(count('ghost_payment_event'),0);
});
test('oversize signed body is refused with and without known Content-Length',async()=>{
 const payload=JSON.stringify({...fixtureEvent(),padding:'x'.repeat(5000)});
 assert.equal((await send(payload)).status,413);assert.equal((await send(payload,{includeLength:false})).status,413);assert.equal(count('ghost_payment_event'),0);
});
test('even correctly signed wrong account, live event and unexpected API version are rejected',async()=>{
 const start=resolverCalls;
 for(const extra of [{account:'acct_fixture_other'},{livemode:true},{api_version:'2025-01-01'}])assert.equal((await send(JSON.stringify(fixtureEvent('evt_wrong',extra)))).status,422);
 assert.equal(resolverCalls,start);assert.equal(count('ghost_payment_event'),0);
});
test('authoritative resolver failure or wrong scope returns retryable error without committing',async()=>{
 const payload=JSON.stringify(fixtureEvent());
 failResolver=true;try{assert.equal((await send(payload)).status,503)}finally{failResolver=false}
 invalidScope=true;try{assert.equal((await send(payload)).status,503)}finally{invalidScope=false}
 assert.equal(count('ghost_payment_event'),0);assert.equal(count('ghost_stripe_cash'),0);
});
test('valid raw signed external check event with exact same and distinct IDs: one receipt, no cash or intent',async()=>{
 const payload=JSON.stringify(fixtureEvent(),null,2); // Raw bytes differ from canonical JSON.
 for(let i=0;i<3;i++)assert.deepEqual(await send(payload),{status:200,body:{status:'accepted'}});
 assert.equal((await send(JSON.stringify(fixtureEvent('evt_http_distinct')))).status,200);
 assert.equal(count('ghost_payment_event'),2);assert.equal(count('ghost_external_receipt'),1);assert.equal(count('ghost_stripe_cash'),0);assert.equal(count('ghost_onboarding_intent'),0);assert.equal(db.prepare('SELECT status FROM ghost_external_receipt').get().status,'received');
});
test('transaction error yields retry and redelivery succeeds without leaking error details',async()=>{
 const payload=JSON.stringify(fixtureEvent('evt_http_rollback'));
 failStore=true;try{assert.deepEqual(await send(payload),{status:503,body:{status:'retry-later'}})}finally{failStore=false}
 assert.equal(count('ghost_payment_event'),2);assert.equal((await send(payload)).status,200);assert.equal(count('ghost_payment_event'),3);assert.equal(count('ghost_stripe_cash'),0);
});

test('valid signed, correctly mapped and authoritative Stripe payment fixture records exactly one cash and onboarding intent',async()=>{
 const event=id=>fixtureEvent(id,{data:{object:{id:'in_cash',amount_paid:40000,status:'paid',currency:'usd',paid_out_of_band:false,metadata:{paymentSource:'external'}}}});
 for(const id of ['evt_http_cash','evt_http_cash','evt_http_cash_distinct'])assert.equal((await send(JSON.stringify(event(id)))).status,200);
 assert.equal(count('ghost_stripe_cash'),1);assert.equal(count('ghost_onboarding_intent'),1);assert.equal(count('ghost_external_receipt'),1);assert.equal(count('ghost_payment_event'),5);
});
