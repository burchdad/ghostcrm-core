import {processVerifiedPaymentEvent} from './stripe-payment-ledger.mjs';
/** Isolated HTTP review fixture. Never imported by the application server or exposed publicly.
 * Explicitly test-only; synthetic account binding and trusted fixture resolver are required.
 * Actual sandbox/production endpoint binding and current authoritative API provenance are separate work.
 */
const PATH='/__fixture/stripe/webhook', TOLERANCE_SECONDS=300;
const paidEvents=new Set(['checkout.session.completed','checkout.session.async_payment_succeeded','invoice.paid']);
const loopback=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
function reply(res,code,status){res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({status}));}
function signatureTimestampValid(header){
  const timestamps=header.split(',').map(x=>x.trim()).filter(x=>x.startsWith('t='));
  if(timestamps.length!==1||!/^t=\d+$/.test(timestamps[0]))return false;
  const ts=Number(timestamps[0].slice(2));
  return Number.isSafeInteger(ts)&&Math.abs(Math.floor(Date.now()/1000)-ts)<=TOLERANCE_SECONDS;
}
async function boundedRaw(req,maxBytes){
  const chunks=[];let bytes=0,oversized=false;
  for await(const chunk of req){
    bytes+=chunk.length;
    if(bytes>maxBytes)oversized=true;
    if(!oversized)chunks.push(Buffer.from(chunk));
  }
  return oversized?null:Buffer.concat(chunks,bytes);
}
export function createStripeWebhookFixture({fixtureMode,stripeClient,signingSecret,accountId,apiVersion,store,resolveEvidence,maxBodyBytes=65536}={}){
  if(fixtureMode!==true||typeof stripeClient?.webhooks?.constructEvent!=='function'||typeof signingSecret!=='string'||!signingSecret.startsWith('whsec_fixture_')||!/^acct_fixture_[A-Za-z0-9_]+$/.test(accountId??'')||typeof apiVersion!=='string'||!apiVersion||typeof store?.transaction!=='function'||typeof resolveEvidence!=='function'||!Number.isSafeInteger(maxBodyBytes)||maxBodyBytes<1||maxBodyBytes>1048576)throw new Error('Synthetic fixture configuration required');
  return async function fixtureWebhook(req,res){
    if(!loopback.has(req.socket.remoteAddress)||req.url!==PATH)return reply(res,404,'not-found');
    if(req.method!=='POST')return reply(res,405,'method-not-allowed');
    if(String(req.headers['content-type']??'').split(';')[0].trim().toLowerCase()!=='application/json')return reply(res,415,'unsupported-content-type');
    const signature=req.headers['stripe-signature'];
    const duplicates=req.rawHeaders.filter((v,n)=>n%2===0&&v.toLowerCase()==='stripe-signature').length;
    if(typeof signature!=='string'||duplicates!==1||!signatureTimestampValid(signature))return reply(res,400,'invalid-signature');
    if(Number(req.headers['content-length']??0)>maxBodyBytes){req.resume();return reply(res,413,'body-too-large');}
    let raw;
    try{raw=await boundedRaw(req,maxBodyBytes);}catch{return reply(res,400,'invalid-body');}
    if(raw===null)return reply(res,413,'body-too-large');
    let event;
    try{event=stripeClient.webhooks.constructEvent(raw,signature,signingSecret,TOLERANCE_SECONDS);}catch{return reply(res,400,'invalid-signature-or-body');}
    // All signed evidence still belongs solely to a synthetic sandbox account/version.
    if(event?.object!=='event'||event.livemode!==false||event.account!==accountId||event.api_version!==apiVersion||typeof event.type!=='string'||!/^evt_[A-Za-z0-9_]+$/.test(event.id??'')||typeof event.data?.object?.id!=='string')return reply(res,422,'scope-mismatch');
    let evidence;
    try {
      if(paidEvents.has(event.type)){
        // Trusted resolver sees only an authenticated opaque reference, not caller-supplied metadata.
        evidence=await resolveEvidence({accountId,livemode:false,apiVersion,eventId:event.id,eventType:event.type,objectId:event.data.object.id});
        if(!evidence||evidence.accountId!==accountId||evidence.livemode!==false||evidence.apiVersion!==apiVersion||evidence.objectId!==event.data.object.id)return reply(res,503,'authoritative-evidence-unavailable');
      }
      await processVerifiedPaymentEvent(event,{store,accountId,livemode:false,confirmedState:evidence?.state,confirmedPayment:evidence?.payment});
      return reply(res,200,'accepted');
    }catch{return reply(res,503,'retry-later');}
  };
}
