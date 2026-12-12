import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const SQL=readFileSync(new URL('../db/review/ghost-stripe-invoice-pilot.sql',import.meta.url),'utf8');

async function make(t) {
  const db=await PGlite.create();
  t.after(()=>db.close());
  // Minimal CRM parent relations, using the exact quoted column names/types.
  await db.exec(`
    CREATE TABLE "Organization"(id text PRIMARY KEY);
    CREATE TABLE "Deal"(id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES "Organization"(id));
    INSERT INTO "Organization" VALUES('org_demo'),('org_other');
    INSERT INTO "Deal" VALUES('deal_demo','org_demo'),('deal_other','org_other');
  `);
  await db.exec(SQL);
  await db.exec(`
    INSERT INTO "Deal" VALUES('deal_other_alt','org_other');
    INSERT INTO ghost_stripe.engagement VALUES('org_demo','eng_demo','deal_demo'),('org_other','eng_other','deal_other'),('org_other','eng_wrong','deal_other_alt');
    INSERT INTO ghost_stripe.invoice_mapping VALUES
      ('acct_demo',false,'in_first','org_demo','eng_demo','cus_demo',50000,'usd','first-service-payment',true),
      ('acct_demo',false,'in_renew','org_demo','eng_demo','cus_demo',25000,'usd','renewal',true),
      ('acct_demo',true,'in_live','org_demo','eng_demo','cus_demo',50000,'usd','first-service-payment',true),
      ('acct_demo',false,'in_wrong_owner','org_other','eng_wrong','cus_demo',50000,'usd','first-service-payment',true)
  `);
  const capture=async (event, opts={})=>(await db.query(
    'SELECT ghost_stripe.enqueue_invoice_paid($1,$2,$3,$4,$5,$6,$7,$8) AS outcome',
    [opts.account??'acct_demo',opts.mode??false,event,opts.invoice??'in_first',opts.status??'paid',opts.currency??'usd',opts.amount??50000,opts.customer??'cus_demo'])).rows[0].outcome;
  const record=async (event,opts={})=>(await db.query(
    'SELECT ghost_stripe.record_verified_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) AS outcome',
    [opts.account??'acct_demo',opts.mode??false,event,opts.invoice??'in_first',opts.org??'org_demo',opts.eng??'eng_demo',opts.deal??'deal_demo',opts.amount??50000,opts.currency??'usd'])).rows[0].outcome;
  const counts=async ()=>(await db.query(`SELECT
    (SELECT count(*)::int FROM ghost_stripe.receipt WHERE state='queued') queued,
    (SELECT count(*)::int FROM ghost_stripe.receipt WHERE state='processed') processed,
    (SELECT count(*)::int FROM ghost_stripe.payment) payments,
    (SELECT count(*)::int FROM ghost_stripe.onboarding) onboarding`)).rows[0];
  return {db,capture,record,counts};
}

test('one verified first payment records the receipt, payment, and obligation',async t=>{
 const s=await make(t);
 assert.equal(await s.capture('evt_a'),'queued');
 assert.equal(await s.record('evt_a'),'recorded-onboarding');
 assert.deepEqual(await s.counts(),{queued:0,processed:1,payments:1,onboarding:1});
});
test('same event replay, different event for same invoice: no duplicate payment or onboarding',async t=>{
 const s=await make(t);
 await s.capture('evt_a');
 assert.equal(await s.capture('evt_a'),'duplicate');
 await s.capture('evt_b');
 assert.equal(await s.record('evt_a'),'recorded-onboarding');
 assert.equal(await s.record('evt_a'),'duplicate-event');
 assert.equal(await s.record('evt_b'),'duplicate-invoice');
 assert.deepEqual(await s.counts(),{queued:0,processed:2,payments:1,onboarding:1});
});
test('same event identifier with a conflicting snapshot fails closed',async t=>{
 const s=await make(t);
 await s.capture('evt_a');
 await assert.rejects(s.capture('evt_a',{amount:25000}),/scope conflicts/);
 assert.deepEqual(await s.counts(),{queued:1,processed:0,payments:0,onboarding:0});
});
test('a renewal records payment and does not create onboarding',async t=>{
 const s=await make(t);
 const renewal={invoice:'in_renew',amount:25000};
 await s.capture('evt_renew',renewal);
 assert.equal(await s.record('evt_renew',renewal),'recorded-payment');
 assert.deepEqual(await s.counts(),{queued:0,processed:1,payments:1,onboarding:0});
});
test('unqueued, wrong mode, account, organization, or amounts do not write',async t=>{
 const s=await make(t); await s.capture('evt_a');
 assert.equal(await s.record('evt_missing'),'missing-receipt');
 assert.equal(await s.record('evt_a',{mode:true}),'missing-receipt');
 assert.equal(await s.record('evt_a',{account:'acct_other'}),'missing-receipt');
 assert.equal(await s.record('evt_a',{org:'org_other',deal:'deal_other',eng:'eng_other'}),'mapping-mismatch');
 assert.equal(await s.record('evt_a',{amount:49999}),'snapshot-mismatch');
 assert.deepEqual(await s.counts(),{queued:1,processed:0,payments:0,onboarding:0});
});
test('mapping detached from the deal owner is rejected even with a matched event',async t=>{
 const s=await make(t);
 await s.db.exec('UPDATE "Deal" SET "organizationId" = \'org_demo\' WHERE id = \'deal_other_alt\';');
 const data={invoice:'in_wrong_owner',org:'org_other',eng:'eng_wrong',deal:'deal_other_alt'};
 await s.capture('evt_a',data);
 assert.equal(await s.record('evt_a',data),'mapping-mismatch');
 assert.deepEqual(await s.counts(),{queued:1,processed:0,payments:0,onboarding:0});
});
test('onboarding insertion failure rolls back payment and permits replay',async t=>{
 const s=await make(t); await s.capture('evt_a');
 await s.db.exec(`CREATE FUNCTION ghost_stripe.test_fail_obligation() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'fixture abort'; END $$;
 CREATE TRIGGER test_fail BEFORE INSERT ON ghost_stripe.onboarding FOR EACH ROW
 EXECUTE FUNCTION ghost_stripe.test_fail_obligation();`);
 await assert.rejects(s.record('evt_a'),/fixture abort/);
 assert.deepEqual(await s.counts(),{queued:1,processed:0,payments:0,onboarding:0});
 await s.db.exec('DROP TRIGGER test_fail ON ghost_stripe.onboarding;');
 assert.equal(await s.record('evt_a'),'recorded-onboarding');
 assert.deepEqual(await s.counts(),{queued:0,processed:1,payments:1,onboarding:1});
});

test('cross-org mapping cannot be registered on the wrong deal',async t=>{
 const s=await make(t);
 await assert.rejects(s.db.query("INSERT INTO ghost_stripe.engagement VALUES ('org_other','eng_cross','deal_demo')"),/outside the engagement organization/);
});
