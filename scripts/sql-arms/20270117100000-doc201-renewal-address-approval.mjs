// scripts/sql-arms/20270117100000-doc201-renewal-address-approval.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// F5 approver address check, PR 1 (migration 20270117100100_doc201_renewal_address_approval.sql): the CROSS-SESSION proofs. The functional proof (ACL,
// statuses, publication, replay) is supabase/tests/doc201_renewal_address_approval.test.sql; this spec holds what one session cannot show: the ORDER of
// two overlapping transactions.
//
// THE REAL CODE. The payload is the four marker migrations (the LIVE import, closer and marker lock, K) followed by the F5 migration, all sliced from the
// files, never re-typed. The fixture is the PRE-state of the sibling spec 20270107100000-doc201-marker-protocol.mjs plus the minimal tables the F5 functions
// read (address columns, claim columns, audit_log, profiles email / roles, option lists, the F4a address table, auth.users). The fixture grants service_role
// NOTHING on auth.users (unlike line 44 of the F4 spec): the check functions run as service_role and must not need it. The apply of the app is modelled by
// its one lock-relevant statement, the submission UPDATE that consumes the claim and fires the publish trigger (the full apply is proved in pgTAP).
//
// SCHEDULE (no sleeping): a HOLDER session takes a lock or runs a REAL function in an open transaction, the ARM session starts the other function ASYNC and
// is seen BLOCKED (an fx.waits row; a call that never blocks fails the arm with "race did not happen"; the arms assert THAT a wait happened, not its lock
// type), then the holder commits. Outcomes: ok, 40P01 (deadlock), 55P03 (lock timeout), 'timeout' (stuck).
//
//   smoke  the payload loads; #4 runs as service_role with no grant on auth.users.
//   a      two concurrent claims on one submission: one ok, one already_decided, one private row.
//   b      a claim vs the import's confirm of the same submission: no cycle; the import wins, the claim answers already_decided, no row.
//   c      the checked close vs an import chunk (confirm + licence write, same employee): the import holds K, the close waits on K holding nothing; no cycle;
//          the close answers already_decided, no row, no audit.
//   c-rev  the reverse schedule: the close holds K (open), the import waits; no cycle; one published row, one audit row.
//   c-ctl  CONTROL: Rev 2's first statement (employee FOR SHARE before the closer) against the import deadlocks: the arm tells the two orders apart.
//   d      two concurrent recoveries: one ok, one already_decided, one published row, one audit row.
//   f      the revert lands while the claim waits on the employee: the claim then answers cancelled; pending, no row, one tombstone.
//   f2     the revert holds the submission (tombstone uncommitted) while the claim waits on it; after the commit the claim sees the tombstone (a fresh snapshot).
//   g      a revert vs a claim in flight: the revert waits, then answers reverted; row deleted, tombstone present.
//   h      apply's publish vs the revert of the same claim: the revert waits, then answers applied; the row is published, one audit row, NO tombstone.
//   i      HR's employee delete holds the employee row (and then cascades into the check row); #8 (decide) waits on the employee FIRST (KEY SHARE) holding no
//          check row, so there is no cycle: the arm waits, the delete's cascade takes the check row, then decide proceeds.
//   j      HR holds an UNCOMMITTED address UPDATE on the employee (B over the committed A) while the apply of an NBI "matches" claim reaches the publish: the
//          publish waits on the employee row (FOR SHARE), then reads B and refuses doc201_address_changed_before_apply; nothing published or audited, claim intact.
//   k      the same wait for the RECOVERY (#5), which publishes at insert and never reaches the apply publish: it takes the employee row FOR SHARE up
//          front, waits for HR's uncommitted address UPDATE, then reads the committed address and refuses doc201_address_changed; nothing written.
//   l      the same for the checked CLOSE (#6): after the closer, the store takes the employee row FOR SHARE, waits for HR, then refuses; the close rolls back.
//   (e, #8 vs an HR employee UPDATE and vs a claim of another submission of the same employee, is not scheduled here: KEY SHARE never waits on those, so the race
//   cannot be made to happen; the lock order of #8 is argued in the migration header.)
import fs from 'node:fs'
import marker from './20270107100000-doc201-marker-protocol.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270117100100_doc201_renewal_address_approval.sql', 'utf8')
const OPTIONS = fs.readFileSync('supabase/migrations/20261006160000_option_lists.sql', 'utf8')
const a0 = OPTIONS.indexOf('CREATE OR REPLACE FUNCTION public._option_clean_text(')
const a1 = OPTIONS.indexOf('$$;', OPTIONS.indexOf('AS $$', a0)) + 3
if (a0 < 0 || a1 < a0) throw new Error('_option_clean_text slice not found')
const cleanText = OPTIONS.slice(a0, a1)

const TL = 'd0c20702-0000-4000-8000-000000009100', TA = 'd0c20702-0000-4000-8000-000000009001'
const ACTOR = 'd0c20702-0000-4000-8000-000000009400'
const C = '2028-01-01', Y = '2027-01-01', L0 = '2026-01-01'
const CHKM = '{"check":"matches","via_bulk":false,"expected_street":"arm a st","expected_barangay":null,"expected_city":"arm city","expected_province":null}'
const CHK = '{"check":"corrected","via_bulk":false,"street":"s","barangay":null,"city":"c","province":null,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'

const fixture = `${marker.fixture}

-- F5 fixture: what the new functions read. NO grant on auth.users to service_role.
-- the arms' ordinary document type is an ADDRESS document (the check refuses any other type)
UPDATE public.document_types SET key = 'nbi_clearance' WHERE id = '${TA}';
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('${ACTOR}');
ALTER TABLE public.profiles ADD COLUMN email text, ADD COLUMN roles text[];
UPDATE public.profiles SET email = 'Arm-Actor@Pgtap.Invalid', roles = ARRAY['admin'] WHERE id = '${ACTOR}';
ALTER TABLE public.employees ADD COLUMN street text, ADD COLUMN barangay text, ADD COLUMN city text, ADD COLUMN province text,
  ADD COLUMN latitude double precision, ADD COLUMN longitude double precision, ADD COLUMN geocode_precision text, ADD COLUMN geocoded_at timestamptz;
ALTER TABLE public.doc201_renewal_submissions ADD COLUMN claim_id uuid, ADD COLUMN applied_claim_id uuid, ADD COLUMN approved_expiry date;
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL, actor_id uuid, actor_email text, actor_role text NOT NULL,
  action text NOT NULL, resource_type text, resource_id text, ip text, user_agent text, metadata jsonb NOT NULL);
CREATE TABLE public.doc201_renewal_address (submission_id uuid PRIMARY KEY REFERENCES public.doc201_renewal_submissions(id) ON DELETE CASCADE, address_check text NOT NULL,
  address_decision text, address_decided_by uuid, address_decided_at timestamptz);
CREATE TABLE public.option_list_values (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), list_key text NOT NULL, label text NOT NULL);
CREATE TABLE public.option_list_aliases (list_key text NOT NULL, alias_norm text NOT NULL, option_id uuid NOT NULL);
${cleanText}
CREATE FUNCTION public.has_admin_tier_role(p text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT 'admin' = ANY (p) $f$;
CREATE FUNCTION public.doc201_renewal_address_waiting(p_limit int DEFAULT NULL, p_offset int DEFAULT 0) RETURNS TABLE (submission_id uuid, total_count bigint)
  LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid, 0::bigint WHERE false $f$;
CREATE FUNCTION public.doc201_renewal_address_waiting_among(p_ids uuid[]) RETURNS TABLE (submission_id uuid) LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid WHERE false $f$;
-- Supabase's service_role bypasses RLS; the runner's bare role does not
ALTER ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA fx TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

CREATE FUNCTION fx.cid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20702-0000-4000-c000-' || lpad((n)::text, 12, '0'))::uuid $f$;
-- the SQL text of each call (one text result, so a dblink session can run it)
CREATE FUNCTION fx.claim_sql(sub int, cid int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_renewal_claim_approve_checked(%L, %L, %L, %L, %L::jsonb)::text', fx.sid(sub), '${ACTOR}'::uuid, fx.cid(cid), '${C}'::date, '${CHK}') $f$;
CREATE FUNCTION fx.recover_sql(sub int, att int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_renewal_recover_approved_checked(%L, %L, %L, %L, %L::jsonb)::text', fx.sid(sub), '${ACTOR}'::uuid, fx.cid(att), '${C}'::date, '${CHK}') $f$;
CREATE FUNCTION fx.cclose_sql(sub int, att int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_close_already_current_checked(%L, %L, %L, %L, %L, %L::jsonb)::text', fx.sid(sub), '${ACTOR}'::uuid, fx.cid(att), '${C}'::date, '${C}'::date, '${CHK}') $f$;
CREATE FUNCTION fx.revert_sql(sub int, cid int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_renewal_revert_claim_checked(%L, %L)::text', fx.sid(sub), fx.cid(cid)) $f$;
CREATE FUNCTION fx.decide_sql(sub int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_renewal_decide_correction(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L)::text', fx.sid(sub), '${ACTOR}'::uuid, fx.cid(900),
        'applied', 's', NULL, 'c', NULL, NULL, NULL, NULL, NULL) $f$;
-- the apply of the app, modelled by its one lock-relevant statement: the submission UPDATE that consumes the claim (fires the publish trigger)
CREATE FUNCTION fx.apply_sql(sub int, cid int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('WITH u AS (UPDATE public.doc201_renewal_submissions SET claim_id = NULL, applied_claim_id = %L WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', fx.cid(cid), fx.sid(sub)) $f$;
-- plpgsql: these read tables the payload creates, so their bodies must not be validated at fixture time
CREATE FUNCTION fx.rows(sub int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT count(*) FROM public.doc201_renewal_address_approval WHERE submission_id = fx.sid(sub)); END $f$;
CREATE FUNCTION fx.pubd(sub int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT count(*) FROM public.doc201_renewal_address_approval WHERE submission_id = fx.sid(sub) AND published_at IS NOT NULL); END $f$;
CREATE FUNCTION fx.audits(sub int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT count(*) FROM public.audit_log WHERE resource_id = fx.sid(sub)::text); END $f$;
CREATE FUNCTION fx.tombs(sub int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT count(*) FROM public.doc201_renewal_attempt_cancel WHERE submission_id = fx.sid(sub)); END $f$;
CREATE FUNCTION fx.ev(sub int) RETURNS void LANGUAGE sql AS
  $f$ INSERT INTO public.employee_document_events (submission_id, employee_id, document_type_id, kind, new_expiry) VALUES (fx.sid(sub), fx.eid(sub), '${TA}', 'renewed', '${C}') $f$;
`

const conn = (armSvc, holderSvc) => `
SELECT dblink_connect('holder', 'dbname=arm user=postgres password=throwaway application_name=mp_holder options=-cstatement_timeout=30000');
SELECT dblink_connect('arm', 'dbname=arm user=postgres password=throwaway application_name=mp_arm options=-cstatement_timeout=30000');
${holderSvc ? `SELECT dblink_exec('holder', 'SET ROLE service_role');` : ''}
${armSvc ? `SELECT dblink_exec('arm', 'SET ROLE service_role');` : ''}`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const status = (s) => `(${detail(s)}::jsonb ->> 'status')`
const noCycle = (arm, hold) => `DO $t$ BEGIN IF NOT (${out(arm)} = 'ok' AND ${out(hold)} = 'ok') THEN
  RAISE EXCEPTION 'deadlock or stall: ${arm} [%] (%), ${hold} [%] (%): 40P01 = lock cycle, 55P03 = lock timeout, timeout = stuck', ${out(arm)}, ${detail(arm)}, ${out(hold)}, ${detail(hold)}; END IF; END $t$;`
const waited = (s) => assert(`EXISTS (SELECT 1 FROM fx.waits WHERE step = '${s}')`, `${s}: race did not happen (the arm never waited)`)
const bites = (step, name) => `DO $t$ BEGIN
  IF ${out(step)} IN ('40P01', '55P03') OR ${out(step + '_h')} IN ('40P01', '55P03') THEN RAISE EXCEPTION 'control bites: ${name} lock cycle (40P01 / 55P03), as the Rev 2 order predicts';
  ELSE RAISE EXCEPTION 'control did not bite: ${name} outcomes [%] / [%]', ${out(step)}, ${out(step + '_h')}; END IF; END $t$;`

// the holder runs a REAL function in an open transaction (holding everything it takes), the arm starts, is seen blocked, the holder commits
const openHolder = (step, armSvc, holderSvc, seed, holderExpr, armExpr, tail) => `
${conn(armSvc, holderSvc)}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'mp_arm');
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`
// the holder takes a FIRST lock (a raw statement text), the arm starts and is seen blocked, the holder then calls its REAL function, then commits
const cycle = (step, armSvc, holderSvc, seed, holderLock, armExpr, holderExpr, tail) => `
${conn(armSvc, false)}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${holderLock});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'mp_arm');
${holderSvc ? `SELECT dblink_exec('holder', 'SET ROLE service_role');` : ''}
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`

const seedSub = (n) => `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}');`
const seedLesc = (n) => `SELECT fx.emp(${n}, '${C}'); SELECT fx.sub(${n}, ${n}, '${TL}', true); SELECT fx.stub(${n}, '${TL}', ${n});`
const seedRec = (n) => `${seedSub(n)} SELECT fx.rec(${n}, '${TA}', '${C}', ${n});`
const K = (n) => `fx.mlock_of(fx.sid(${n}))`
const IMP = (n) => `fx.imp_sql(fx.confirm(${n}) || fx.lic_write(${n}, '${C}', '${Y}'))`

export default {
  fixture,
  payload: `${marker.payload}\n${MIG}`,
  arms: [
    { name: 'smoke: the payload loads and a claim runs as service_role, which holds NO grant on auth.users',
      check: `
${seedSub(1)}
${assert(`NOT has_table_privilege('service_role', 'auth.users', 'SELECT')`, 'smoke: the fixture must not grant service_role anything on auth.users')}
SET ROLE service_role;
CREATE TEMP TABLE smoke AS SELECT public.doc201_renewal_claim_approve_checked(fx.sid(1), '${ACTOR}', fx.cid(1), '${C}', '${CHK}'::jsonb) AS r;
RESET ROLE;
${assert(`(SELECT r ->> 'status' FROM smoke) = 'ok' AND fx.rows(1) = 1 AND fx.pubd(1) = 0 AND fx.audits(1) = 0`, 'smoke: the claim wrote one PRIVATE row and no audit row')}`,
      expect: 'pass' },
    { name: 'a. RACE: two concurrent claims on one submission: one ok, one already_decided, one private row',
      check: openHolder('a', true, true, seedSub(11), `fx.claim_sql(11, 1)`, `fx.claim_sql(11, 2)`, `
${noCycle('a', 'a_h')}
${waited('a')}
${assert(`${status('a_h')} = 'ok' AND ${status('a')} = 'already_decided' AND fx.rows(11) = 1 AND fx.pubd(11) = 0`, 'a: one winner, one loser, one private row')}`),
      expect: 'pass' },
    { name: 'b. RACE: a claim vs the import confirming the same submission (batch -> K -> record -> employee -> submission): the import wins, the claim is already_decided, no row',
      check: openHolder('b', true, false, seedRec(12), `fx.imp_sql(fx.confirm(12))`, `fx.claim_sql(12, 1)`, `
${noCycle('b', 'b_h')}
${waited('b')}
${assert(`${status('b')} = 'already_decided' AND fx.status(12) = 'confirmed_by_import' AND fx.rows(12) = 0`, 'b: the import confirmed, the claim lost and recorded nothing')}`),
      expect: 'pass' },
    { name: 'c. RACE: the checked close vs an import chunk with confirm + licence write for the same employee: the close waits on K holding nothing; no cycle; already_decided, no row, no audit',
      check: cycle('c', true, false, seedLesc(13), K(13), `fx.cclose_sql(13, 1)`, IMP(13), `
${noCycle('c', 'c_h')}
${waited('c')}
${assert(`${status('c')} = 'already_decided' AND fx.rows(13) = 0 AND fx.audits(13) = 0 AND fx.status(13) = 'confirmed_by_import' AND fx.lic(13) = '${Y}'`, 'c: the import won; the close recorded nothing')}`),
      expect: 'pass' },
    { name: 'c-rev. RACE: the checked close holds K (open); the import chunk waits; no cycle; one published row and one audit row, the import skips the closed submission',
      check: cycle('crev', false, true, seedLesc(14), K(14), IMP(14), `fx.cclose_sql(14, 1)`, `
${noCycle('crev', 'crev_h')}
${waited('crev')}
${assert(`${status('crev_h')} = 'ok' AND fx.pubd(14) = 1 AND fx.audits(14) = 1 AND fx.status(14) = 'confirmed_by_import' AND fx.lic(14) = '${Y}'`, 'c-rev: the close committed with its row and audit; the import ran after it')}`),
      expect: 'pass' },
    { name: 'c-ctl. RACE CONTROL: Rev 2 first took the employee FOR SHARE, then the closer: against the import (K, record, employee) that is a lock cycle',
      check: cycle('cctl', false, false, seedLesc(15), `format('SELECT 1::text FROM public.employees WHERE id = %L FOR SHARE', fx.eid(15))`, IMP(15), `fx.cclose_sql(15, 1)`, bites('cctl', 'c-ctl')),
      expectError: 'control bites: c-ctl lock cycle' },
    { name: 'd. RACE: two concurrent recoveries: one ok, one already_decided, one published row, one audit row',
      check: openHolder('d', true, true, `${seedSub(16)} SELECT fx.ev(16);`, `fx.recover_sql(16, 1)`, `fx.recover_sql(16, 2)`, `
${noCycle('d', 'd_h')}
${waited('d')}
${assert(`${status('d_h')} = 'ok' AND ${status('d')} = 'already_decided' AND fx.pubd(16) = 1 AND fx.audits(16) = 1`, 'd: one winner, one published row, one audit row')}`),
      expect: 'pass' },
    { name: 'f. RACE: a revert lands while the claim waits on the employee: the claim then answers cancelled, pending, no row, one tombstone',
      check: cycle('f', true, true, seedSub(17), `format('SELECT 1::text FROM public.employees WHERE id = %L FOR UPDATE', fx.eid(17))`, `fx.claim_sql(17, 1)`, `fx.revert_sql(17, 1)`, `
${noCycle('f', 'f_h')}
${waited('f')}
${assert(`${status('f_h')} = 'cancelled' AND ${status('f')} = 'cancelled' AND fx.status(17) = 'pending' AND fx.rows(17) = 0 AND fx.tombs(17) = 1`, 'f: the delayed claim was refused after its revert')}`),
      expect: 'pass' },
    { name: 'f2. RACE: the revert holds the submission with its tombstone uncommitted; the claim waits on it; after the commit the claim sees the tombstone (a fresh snapshot): cancelled',
      check: openHolder('f2', true, true, seedSub(18), `fx.revert_sql(18, 1)`, `fx.claim_sql(18, 1)`, `
${noCycle('f2', 'f2_h')}
${waited('f2')}
${assert(`${status('f2_h')} = 'cancelled' AND ${status('f2')} = 'cancelled' AND fx.status(18) = 'pending' AND fx.rows(18) = 0 AND fx.tombs(18) = 1`, 'f2: a tombstone read sharing the snapshot of the lock statement would have claimed')}`),
      expect: 'pass' },
    { name: 'g. RACE: a revert vs a claim in flight: the revert waits on the submission, then answers reverted; row deleted, tombstone present',
      check: openHolder('g', true, true, seedSub(19), `fx.claim_sql(19, 1)`, `fx.revert_sql(19, 1)`, `
${noCycle('g', 'g_h')}
${waited('g')}
${assert(`${status('g_h')} = 'ok' AND ${status('g')} = 'reverted' AND fx.status(19) = 'pending' AND fx.rows(19) = 0 AND fx.tombs(19) = 1`, 'g: the revert undid the claim in flight and tombstoned it')}`),
      expect: 'pass' },
    { name: 'h. RACE: the apply publish (open) vs the revert of the same claim: the revert waits, then answers applied; the row is published, one audit row, NO tombstone',
      check: openHolder('h', true, false, `${seedSub(20)} SELECT public.doc201_renewal_claim_approve_checked(fx.sid(20), '${ACTOR}', fx.cid(1), '${C}', '${CHK}'::jsonb);`, `fx.apply_sql(20, 1)`, `fx.revert_sql(20, 1)`, `
${noCycle('h', 'h_h')}
${waited('h')}
${assert(`${status('h')} = 'applied' AND fx.pubd(20) = 1 AND fx.audits(20) = 1 AND fx.tombs(20) = 0`, 'h: the publish committed first; the revert touched nothing')}`),
      expect: 'pass' },
    { name: 'i. RACE: HR deletes the employee (holds the employee row, then cascades into the check row) while decide waits: no cycle, decide waits on the employee first and holds no check row',
      check: cycle('i', true, false, `${seedSub(21)} INSERT INTO public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id, new_city)
  VALUES (fx.sid(21), 'corrected', 'claim', '${ACTOR}', now(), now(), false, fx.cid(1), 'c');`,
        `format('SELECT 1::text FROM public.employees WHERE id = %L FOR UPDATE', fx.eid(21))`, `fx.decide_sql(21)`,
        `format('SELECT 1::text FROM public.doc201_renewal_address_approval WHERE submission_id = %L FOR UPDATE', fx.sid(21))`, `
${noCycle('i', 'i_h')}
${waited('i')}
${assert(`${status('i')} = 'not_decidable' AND fx.pubd(21) = 1`, 'i: decide ran after the delete released the employee and found the row undecidable (the stubbed waiting rule); nothing written')}`),
      expect: 'pass' },
    { name: 'j. RACE: HR holds an uncommitted address UPDATE on the employee; the apply publish of an NBI "matches" claim waits for it, then refuses (the address changed): nothing published, no audit row, claim intact',
      check: cycle('j', true, false, `${seedSub(22)} UPDATE public.employees SET street = 'arm a st', city = 'arm city' WHERE id = fx.eid(22);
  SET ROLE service_role; SELECT public.doc201_renewal_claim_approve_checked(fx.sid(22), '${ACTOR}', fx.cid(1), '${C}', '${CHKM}'::jsonb); RESET ROLE;`,
        `format('UPDATE public.employees SET street = %L WHERE id = %L RETURNING 1::text', 'arm b st', fx.eid(22))`, `fx.apply_sql(22, 1)`, `'SELECT 1::text'`, `
${waited('j')}
${assert(`${out('j_h')} = 'ok' AND ${out('j')} = 'P0001' AND ${detail('j')} LIKE '%doc201_address_changed_before_apply%'`, 'j: the publish must wait for HR, then refuse with doc201_address_changed_before_apply')}
${assert(`fx.rows(22) = 1 AND fx.pubd(22) = 0 AND fx.audits(22) = 0 AND (SELECT claim_id = fx.cid(1) AND applied_claim_id IS NULL FROM public.doc201_renewal_submissions WHERE id = fx.sid(22))`, 'j: the refused apply left the claim private and intact')}`),
      expect: 'pass' },
    { name: 'k. RACE: HR holds an uncommitted address UPDATE on the employee; the checked recovery waits for it, then refuses (the address changed): nothing published, no audit row, submission still pending',
      check: cycle('k', true, false, `${seedRec(23)} SELECT fx.ev(23);`,
        `format('UPDATE public.employees SET street = %L WHERE id = %L RETURNING 1::text', 'arm b st', fx.eid(23))`, `fx.recover_sql(23, 1)`, `'SELECT 1::text'`, `
${waited('k')}
${assert(`${out('k_h')} = 'ok' AND ${out('k')} = 'P0001' AND ${detail('k')} LIKE '%doc201_address_changed%'`, 'k: the recovery must wait for HR, then refuse with doc201_address_changed')}
${assert(`fx.rows(23) = 0 AND fx.audits(23) = 0 AND (SELECT status = 'pending' FROM public.doc201_renewal_submissions WHERE id = fx.sid(23))`, 'k: the refused recovery left the submission pending, no row, no audit row')}`),
      expect: 'pass' },
    { name: 'l. RACE: HR holds an uncommitted address UPDATE on the employee; the checked close waits for it, then refuses (the address changed): nothing published, no audit row, submission still pending',
      check: cycle('l', true, false, seedRec(24),
        `format('UPDATE public.employees SET street = %L WHERE id = %L RETURNING 1::text', 'arm b st', fx.eid(24))`, `fx.cclose_sql(24, 1)`, `'SELECT 1::text'`, `
${waited('l')}
${assert(`${out('l_h')} = 'ok' AND ${out('l')} = 'P0001' AND ${detail('l')} LIKE '%doc201_address_changed%'`, 'l: the close must wait for HR, then refuse with doc201_address_changed')}
${assert(`fx.rows(24) = 0 AND fx.audits(24) = 0 AND (SELECT status = 'pending' FROM public.doc201_renewal_submissions WHERE id = fx.sid(24))`, 'l: the refused close left the submission pending, no row, no audit row')}`),
      expect: 'pass' },
  ],
}
