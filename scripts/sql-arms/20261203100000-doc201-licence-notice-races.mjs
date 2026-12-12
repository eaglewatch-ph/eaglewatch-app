// scripts/sql-arms/20261203100000-doc201-licence-notice-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Licence notices (migration 20261203100000_doc201_licence_notices.sql, plan docs/superpowers/plans/2026-11-14-doc201-licence-notices-pr2.md,
// Task 1 step 1b): the CROSS-SESSION proofs for the outbox. The functional proof (eligibility, routing, cadence, lifecycle, grants) is the
// pgTAP file supabase/tests/doc201_licence_notices.test.sql; this spec holds what one session cannot show. Every race is two real psql
// sessions (race_s1 / race_s2); nothing is timed by sleeping: every wait is "until blocked" or "until a marker is committed", bounded, and
// a race that did not happen fails the arm ("race did not happen"). The fixture is a minimal copy of the tables the migration reads; the
// migration payload is sliced out of the real file (tables .. email_result), so a reworded function body can never drift from what is proven.
//
//   1  enqueue vs enqueue: two cron enqueues for the same day, s1 uncommitted when s2 starts: s2 waits on the advisory lock, then finds every
//      key held -> exactly one set of rows.                                           CONTROL: advisory lock removed -> duplicate rows.
//   2  cron vs manual (Notify now) for the same guard: the manual call waits, then reports already_queued; one notice per audience.
//                                                                                    CONTROL: advisory lock removed -> both rows exist.
//   3  claim vs claim: s1 holds its claimed rows uncommitted, s2 claims meanwhile -> disjoint ids, two rows each.
//                                                                                    CONTROL: no FOR UPDATE SKIP LOCKED -> overlapping ids.
//   4  a pending security_license submission committed between claim and deliver -> deliver_in_app is suppressed (the guard is the only
//      member), no inbox row.                                                         CONTROL: member re-check removed -> sent.
//   5  a transfer committed between claim and deliver -> members_changed, the transferred guard dropped (routing), the retry with the
//      survivor is sent and names only the survivor.                                  CONTROL: routing check removed -> sent with both.
//   6  a renewal approval (fixture stand-in with the SAME lock order as 20261115100000: record upsert first, then the employee row) against a
//      concurrent HR employees update for the same guard: both complete (this PR adds no writer locks / triggers).
//                                                                                    CONTROL: a blocking trigger on employees (the rejected design)
//                                                                                    -> deadlock detected.
//   7  a reclaimed row's OLD worker calls deliver_in_app after the new worker sent -> stale_claim, one inbox row.
//                                                                                    CONTROL: token fence removed on a sent row -> already_sent.
//   8  Notify now vs a delivery: s2's manual enqueue has judged the guards and is about to insert (a test hook parks the manual call right there); s1's
//      delivery of that guard's notice commits meanwhile -> no second notice within 24 h: the insert statement applies the 24 h rule in its
//      OWN snapshot (R1-B1).                                                          CONTROL: the old shape (24 h check in the earlier verdict
//                                                                                    statement, none in the insert) -> a second notice is queued.
//   9  Notify now vs a delivery committing AFTER the insert statement and BEFORE the final per-guard verdict (issue 2160): the guard's holding rows
//      are all delivered meanwhile (state sent) -> the verdict is already_queued, not no_recipient: the held guards are captured in the insert
//      statement's snapshot (20261229110000_doc201_licence_notice_enqueue_held_verdict.sql; the arm applies the same text edits to this
//      migration's older function body and checks the new migration carries them).   CONTROL: the verdict re-queries the outbox -> no_recipient.
//  10  Notify now vs an employee change committing between the per-guard scope verdict and the insert statement (review 1 of PR 2510): the guard
//      leaves the eligible set but its unsent notice stays -> already_queued, not no_recipient (held is read by the admitted scope, as the old
//      verdict did).                                                                CONTROL: held read by the insert's own eligible set -> no_recipient.
// Timing-dependent in principle (waits are bounded polls), so never frozen: see scripts/lib/sql-arms-frozen.mjs.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261203100000_doc201_licence_notices.sql'
// The harness's payloadFrom semantics (first line containing `from` .. first later line containing `to`), read here so the controls below
// can mutate the text. Throws if an anchor moves.
const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found: ${from}`)
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found: ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
// sections 1..8 of the migration (tables, helpers, enqueue, claim, context, deliver, verify, suppress / email result)
const payload = slice(MIG, '-- 1. tables', '-- 9. registry')

// Each mutation applies to ONE function body (from its CREATE line on) and throws if its target is absent, so a control can never silently
// become a no-op after the migration is reworded.
const mutateIn = (sql, fn, find, replacement, what) => {
  const at = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`)
  if (at === -1) throw new Error(`control: function ${fn} not found in the migration payload`)
  const head = sql.slice(0, at)
  const tail = sql.slice(at)
  const hit = typeof find === 'string' ? tail.includes(find) : find.test(tail)
  if (!hit) throw new Error(`control: ${what} not found in ${fn} - the control would be vacuous`)
  return head + (typeof find === 'string' ? tail.replace(find, () => replacement) : tail.replace(find, () => replacement))
}
const noAdvisoryLock = mutateIn(payload, 'doc201_licence_notice_enqueue',
  "PERFORM pg_advisory_xact_lock(hashtextextended('doc201_licence_notice', 0));", '-- (control) advisory lock removed', 'advisory lock')
const noSkipLocked = mutateIn(payload, 'doc201_licence_notice_claim', /LIMIT p_limit\n\s+FOR UPDATE SKIP LOCKED/, 'LIMIT p_limit', 'FOR UPDATE SKIP LOCKED')
const noRecheck = mutateIn(payload, 'doc201_licence_notice_deliver_in_app', 'AND NOT vm.valid;', 'AND false;', 'member re-check')
const noRoutingCheck = mutateIn(payload, 'doc201_licence_notice_valid_members',
  '(SELECT pe.detachment_id IS NOT DISTINCT FROM o.detachment_id FROM public.employees pe WHERE pe.id = m.employee_id)', 'true', 'detachment comparison')
const noSentFence = mutateIn(payload, 'doc201_licence_notice_deliver_in_app',
  "    IF v_n.claim_token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;\n    RETURN jsonb_build_object('status', 'already_sent'",
  "    RETURN jsonb_build_object('status', 'already_sent'", 'token fence on a sent row')

// race 9: the four text edits of 20261229110000_doc201_licence_notice_enqueue_held_verdict.sql (the fixture holds this migration's older
// function body, so the arm applies the same edits to it and proves the new migration carries every one of them)
const HELD_MIG = 'supabase/migrations/20261229110000_doc201_licence_notice_enqueue_held_verdict.sql'
const HELD_EDITS = [
  ['  v_recent     uuid[] := ARRAY[]::uuid[];\n', '  v_recent     uuid[] := ARRAY[]::uuid[];\n  v_held       uuid[] := ARRAY[]::uuid[];\n', 'the v_held declaration'],
  ['    picked AS (\n', `    held AS (
      -- guards held by an unsent row, captured in THIS statement's snapshot next to \`recent\`: a delivery committing after the insert must not turn
      -- the verdict into no_recipient (the verdict below reads this array, never the outbox again)
      -- (by the guards the manual scope check admitted, as the old verdict did, not by g: a renewal committing between the two statements can drop a guard from g)
      SELECT DISTINCT m.employee_id FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
       WHERE v_manual AND o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND m.employee_id = ANY (v_scope)
    ),
    picked AS (
`, 'the held CTE'],
  ['           (SELECT COALESCE(array_agg(r.employee_id), ARRAY[]::uuid[]) FROM recent r)\n      INTO v_rows, v_members, v_hr_unreach, v_recent;',
   '           (SELECT COALESCE(array_agg(r.employee_id), ARRAY[]::uuid[]) FROM recent r),\n           (SELECT COALESCE(array_agg(h.employee_id), ARRAY[]::uuid[]) FROM held h)\n      INTO v_rows, v_members, v_hr_unreach, v_recent, v_held;', 'the held capture'],
  [`               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'already_queued'`,
   "               WHEN (r.item ->> 'employee_id')::uuid = ANY (v_held) THEN 'already_queued'", 'the already_queued verdict'],
]
const heldMigText = fs.readFileSync(HELD_MIG, 'utf8')
const withHeldFix = HELD_EDITS.reduce((sql, [find, to, what]) => {
  if (!heldMigText.includes(to)) throw new Error(`race 9: ${HELD_MIG} does not carry ${what}`)
  return mutateIn(sql, 'doc201_licence_notice_enqueue', find, to, what)
}, payload)

const id = (kind, n) => `d0c24200-0000-4000-${kind}-${String(n).padStart(12, '0')}`
const DA = id('8000', 1), DB = id('8000', 2)
const G1 = id('9000', 1), G2 = id('9000', 2), SUP = id('9000', 101)
const U_S = id('b000', 1), U_G1 = id('b000', 2), U_HR = id('b000', 3)

const fixture = `
CREATE SCHEMA fx;
-- Minimal tables with the columns the migration reads / writes (no triggers, no FKs: nothing here depends on them).
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text);
CREATE TABLE public.employees (
  id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'on_duty',
  detachment_id uuid, license_expiry_date date, license_generation uuid, full_name text, guard_code text);
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active', email text NOT NULL, full_name text, roles text[] NOT NULL DEFAULT '{}',
  admin_classifications text[] NOT NULL DEFAULT '{}', manager_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.detachment_supervisors (detachment_id uuid NOT NULL, employee_id uuid NOT NULL, PRIMARY KEY (detachment_id, employee_id));
CREATE TABLE public.document_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key text UNIQUE NOT NULL);
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL, document_type_id uuid NOT NULL, pending_renewal_id uuid, expiry_date date,
  UNIQUE (employee_id, document_type_id));
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL, document_type_id uuid NOT NULL, status text NOT NULL DEFAULT 'pending');
CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_id uuid NOT NULL, kind text NOT NULL, related_guard_id uuid,
  related_detachment_id uuid, payload jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.supervisor_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_user_id uuid NOT NULL, kind text NOT NULL, priority text NOT NULL,
  detachment_id uuid, title text NOT NULL, body text NOT NULL, payload jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL, priority text NOT NULL, title text NOT NULL, body text NOT NULL,
  resource_type text, resource_id uuid, payload jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.race_results (session text, result jsonb);
-- the two functions the payload calls that other migrations own (stand-ins; their real bodies are proven by the pgTAP file)
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS
  $f$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $f$;
CREATE FUNCTION public.doc201_admin_can_view_section(p_user_id uuid, p_section_key text) RETURNS boolean LANGUAGE sql STABLE AS
  $f$ SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_user_id AND p.status = 'active' AND 'admin' = ANY (p.roles)) $f$;
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE FUNCTION fx.today() RETURNS date LANGUAGE sql STABLE AS $f$ SELECT (now() AT TIME ZONE 'Asia/Manila')::date $f$;
CREATE FUNCTION fx.all_ch() RETURNS jsonb LANGUAGE sql IMMUTABLE AS
  $f$ SELECT '{"guard":{"expiring":["in_app","email"],"expired":["in_app","email"]},"supervisor":{"expiring":["in_app","email"],"expired":["in_app","email"]},
               "hr":{"expiring":["in_app","email"],"expired":["in_app","email"]}}'::jsonb $f$;
-- The world: detachment A with one supervisor (account U_S); detachment B without; guard G1 (account U_G1) and G2 (no account), both in A and
-- expired; an HR / admin profile U_HR. A cron enqueue then creates 4 rows: G1's guard rows (in_app, email) and A's line-up [G1, G2] (in_app, email).
CREATE FUNCTION fx.seed() RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.detachments VALUES ('${DA}', 'A'), ('${DB}', 'B');
  INSERT INTO public.profiles (id, email, full_name, roles, admin_classifications) VALUES
    ('${U_S}', 'sup@race.invalid', 'Sup', '{supervisor}', '{}'), ('${U_G1}', 'g1@race.invalid', 'Guard 1', '{guard}', '{}'),
    ('${U_HR}', 'hr@race.invalid', 'HR', '{admin}', '{hr}');
  INSERT INTO public.employees (id, user_id, detachment_id, full_name, guard_code, license_expiry_date, license_generation) VALUES
    ('${SUP}', '${U_S}', '${DA}', 'Supervisor', 'S-1', NULL, NULL),
    ('${G1}', '${U_G1}', '${DA}', 'Guard 1', 'G-1', fx.today() - 10, gen_random_uuid()),
    ('${G2}', NULL, '${DA}', 'Guard 2', 'G-2', fx.today() - 5, gen_random_uuid());
  INSERT INTO public.detachment_supervisors VALUES ('${DA}', '${SUP}');
  INSERT INTO public.document_types (key) VALUES ('security_license');
END $f$;
CREATE FUNCTION fx.enqueue() RETURNS jsonb LANGUAGE plpgsql AS $f$ BEGIN RETURN public.doc201_licence_notice_enqueue(fx.today(), fx.all_ch()); END $f$;
CREATE FUNCTION fx.rec(p_session text, p_result jsonb) RETURNS void LANGUAGE sql AS $f$ INSERT INTO public.race_results VALUES (p_session, p_result) $f$;
CREATE FUNCTION fx.res(p_session text) RETURNS jsonb LANGUAGE sql STABLE AS $f$ SELECT result FROM public.race_results WHERE session = p_session $f$;
-- Claim one row (what claim() does for it) and remember its id and token under the session name.
CREATE FUNCTION fx.claim_one(p_session text, p_role text, p_channel text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE r record;
BEGIN
  UPDATE public.doc201_licence_notice_outbox o SET state = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = o.attempts + 1
   WHERE o.id = (SELECT x.id FROM public.doc201_licence_notice_outbox x WHERE x.recipient_role = p_role AND x.channel = p_channel AND x.state = 'pending' ORDER BY x.id LIMIT 1)
  RETURNING o.id, o.claim_token INTO r;
  PERFORM fx.rec(p_session, jsonb_build_object('id', r.id, 'token', r.claim_token));
END $f$;
CREATE FUNCTION fx.deliver(p_session text, p_claim text, p_members uuid[]) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.rec(p_session, public.doc201_licence_notice_deliver_in_app(((fx.res(p_claim)) ->> 'id')::bigint, ((fx.res(p_claim)) ->> 'token')::uuid,
    'Title', 'Body', '/dashboard/documents', p_members, fx.today()));
END $f$;
-- Bounded polls (autocommit sessions see each other's committed markers; pg_stat / pg_locks need a fresh snapshot each round).
CREATE FUNCTION fx.wait_for(p_cond text, p_what text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; ok boolean;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    EXECUTE 'SELECT ' || p_cond INTO ok;
    IF ok THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: %', p_what;
END $f$;
-- Test hook (race 8 only; the production payload has no call to it): park the calling transaction until race_s1's commit marker is visible.
CREATE FUNCTION fx.gap() RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's1_committed') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: race_s1 never committed the delivery';
END $f$;
`

const OUTBOX = 'public.doc201_licence_notice_outbox'
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const wait = (cond, what) => `SELECT fx.wait_for($w$${cond}$w$, '${what}');`
const waitBlockedOrDone = (app, marker) => wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = '${marker}') OR EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${app}' AND a.wait_event_type = 'Lock')`, `${app} neither blocked nor finished`)
const waitS1Wrote = wait(`EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'race_s1' AND l.locktype = 'relation' AND l.relation = '${OUTBOX}'::regclass AND l.mode = 'RowExclusiveLock' AND l.granted)`, 'race_s1 never wrote to the outbox')

// ---- 1: enqueue vs enqueue ------------------------------------------------------------------------------------------------------------
const race1 = {
  s1: `BEGIN; SELECT fx.rec('s1', fx.enqueue());
${waitBlockedOrDone('race_s2', 's2')}
COMMIT;`,
  s2: `${waitS1Wrote}
SELECT fx.rec('s2', fx.enqueue());`,
}
const check1 = `
${assert(`(fx.res('s1') ->> 'rows')::int = 4`, 'race 1: the first enqueue must create the 4 rows')}
${assert(`(fx.res('s2') ->> 'rows')::int = 0`, 'race 1: the second enqueue must create nothing (it waited, then found every key held)')}
${assert(`(SELECT count(*) FROM ${OUTBOX}) = 4`, 'race 1: duplicate rows: exactly one set per cadence key')}
${assert(`(SELECT count(*) FROM (SELECT m.employee_id, m.audience FROM public.doc201_licence_notice_members m GROUP BY 1, 2 HAVING count(DISTINCT m.outbox_id) > 2) d) = 0`, 'race 1: a guard is named by more rows than channels x accounts')}`

// ---- 2: cron vs manual ----------------------------------------------------------------------------------------------------------------
const ids = (n) => `ARRAY['${n}'::uuid]`
const race2 = {
  s1: `BEGIN; SELECT fx.rec('s1', fx.enqueue());
${waitBlockedOrDone('race_s2', 's2')}
COMMIT;`,
  s2: `${waitS1Wrote}
SELECT fx.rec('s2', public.doc201_licence_notice_enqueue(fx.today(), fx.all_ch(), '${U_HR}', ${ids(G1)}, 'manual:' || gen_random_uuid()));`,
}
const check2 = `
${assert(`(fx.res('s1') ->> 'rows')::int = 4`, 'race 2: the cron enqueue must create the 4 rows')}
${assert(`fx.res('s2') -> 'results' -> 0 ->> 'status' = 'already_queued'`, 'race 2: the manual call must report already_queued')}
${assert(`(SELECT count(*) FROM ${OUTBOX}) = 4`, 'race 2: the manual call must add no row: one notice per audience')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE batch_key LIKE 'manual:%') = 0`, 'race 2: a manual batch row exists next to the cron rows')}`

// ---- 3: claim vs claim ----------------------------------------------------------------------------------------------------------------
const race3 = {
  s1: `BEGIN; SELECT fx.rec('s1', (SELECT jsonb_agg(c.id ORDER BY c.id) FROM public.doc201_licence_notice_claim(2) c));
${waitBlockedOrDone('race_s2', 's2')}
COMMIT;`,
  s2: `${waitS1Wrote}
SELECT fx.rec('s2', (SELECT jsonb_agg(c.id ORDER BY c.id) FROM public.doc201_licence_notice_claim(2) c));`,
}
const check3 = `
${assert(`jsonb_array_length(fx.res('s1')) = 2 AND jsonb_array_length(fx.res('s2')) = 2`, 'race 3: each claim must return two rows')}
${assert(`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(fx.res('s1')) a JOIN jsonb_array_elements(fx.res('s2')) b ON a = b)`, 'race 3: the two overlapping claims returned the same row')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE state = 'sending' AND attempts = 1) = 4`, 'race 3: all four rows must be sending with attempts = 1')}`

// ---- 4: a renewal goes into review between claim and deliver ---------------------------------------------------------------------------
const race4 = {
  s1: `SELECT fx.claim_one('s1_claim', 'guard', 'in_app');
${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2_review')`, 'the renewal never went into review')}
SELECT fx.deliver('s1_deliver', 's1_claim', ARRAY['${G1}'::uuid]);`,
  s2: `${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's1_claim')`, 'race_s1 never claimed')}
INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status) SELECT '${G1}', id, 'pending' FROM public.document_types WHERE key = 'security_license';
SELECT fx.rec('s2_review', '{}');`,
}
const check4 = `
${assert(`fx.res('s1_deliver') ->> 'status' = 'suppressed'`, 'race 4: a renewal committed between claim and deliver must suppress the notice (status suppressed)')}
${assert(`(SELECT state || ':' || suppressed_reason FROM ${OUTBOX} WHERE id = (fx.res('s1_claim') ->> 'id')::bigint) = 'suppressed:ineligible'`, 'race 4: the row must be suppressed ineligible')}
${assert(`(SELECT count(*) FROM public.notifications) = 0`, 'race 4: no inbox row may be written for the guard in review')}`

// ---- 5: a transfer between claim and deliver ------------------------------------------------------------------------------------------
const race5 = {
  s1: `SELECT fx.claim_one('s1_claim', 'supervisor', 'in_app');
${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2_transfer')`, 'the transfer never committed')}
SELECT fx.deliver('s1_d1', 's1_claim', ARRAY['${G1}'::uuid, '${G2}'::uuid]);
SELECT fx.deliver('s1_d2', 's1_claim', ARRAY['${G1}'::uuid]);`,
  s2: `${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's1_claim')`, 'race_s1 never claimed')}
UPDATE public.employees SET detachment_id = '${DB}' WHERE id = '${G2}';
SELECT fx.rec('s2_transfer', '{}');`,
}
const check5 = `
${assert(`fx.res('s1_d1') ->> 'status' = 'members_changed'`, 'race 5: the first delivery must be members_changed (G2 was transferred)')}
${assert(`(SELECT dropped_reason FROM public.doc201_licence_notice_members WHERE outbox_id = (fx.res('s1_claim') ->> 'id')::bigint AND employee_id = '${G2}') = 'routing'`, 'race 5: G2 must be dropped with reason routing')}
${assert(`fx.res('s1_d2') ->> 'status' = 'sent'`, 'race 5: the retry with the survivor must be sent')}
${assert(`(SELECT payload -> 'employee_ids' FROM public.supervisor_notifications) = jsonb_build_array('${G1}'::text)`, 'race 5: the notice must name only G1')}`

// ---- 6: approval vs HR employees update ------------------------------------------------------------------------------------------------
// The approval stand-in has the lock order of 20261115100000 (the record is upserted at l.623, the employee row locked at l.664); the HR
// action updates employees directly. The migration adds no trigger or lock to either table, so both finish. The CONTROL installs the
// rejected design (a blocking trigger on employees that locks the guard's record) and the same schedule deadlocks.
const race6 = {
  s1: `BEGIN;
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date) SELECT '${G1}', id, '2031-01-01' FROM public.document_types WHERE key = 'security_license'
  ON CONFLICT (employee_id, document_type_id) DO UPDATE SET expiry_date = EXCLUDED.expiry_date;
${wait(`EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND objid = 8806) OR EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock')`, 'race_s2 neither updated the employee nor blocked')}
SELECT 1 FROM public.employees WHERE id = '${G1}' FOR UPDATE;
UPDATE public.employees SET license_expiry_date = '2031-01-01' WHERE id = '${G1}';
COMMIT;
SELECT fx.rec('s1_done', '{}');`,
  s2: `${wait(`EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'race_s1' AND l.locktype = 'relation' AND l.relation = 'public.employee_document_records'::regclass AND l.mode = 'RowExclusiveLock' AND l.granted)`, 'race_s1 never upserted the record')}
BEGIN;
UPDATE public.employees SET full_name = 'Guard 1 (HR edit)' WHERE id = '${G1}';
SELECT pg_advisory_xact_lock(8806);
${wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event_type = 'Lock')`, 'race_s1 never waited for the employee row')}
COMMIT;
SELECT fx.rec('s2_done', '{}');`,
}
const check6 = `
${assert(`fx.res('s1_done') IS NOT NULL AND fx.res('s2_done') IS NOT NULL`, 'race 6: the approval and the HR update must both complete')}
${assert(`(SELECT full_name = 'Guard 1 (HR edit)' AND license_expiry_date = '2031-01-01' FROM public.employees WHERE id = '${G1}')`, 'race 6: both writes must have landed')}
${assert(`NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.employees'::regclass, 'public.employee_document_records'::regclass, 'public.doc201_renewal_submissions'::regclass))`, 'race 6: the notices migration must add no trigger to the employee / renewal tables')}`
const blockingTrigger = `
CREATE FUNCTION fx.block_on_record() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM 1 FROM public.employee_document_records r WHERE r.employee_id = NEW.id FOR UPDATE;
  RETURN NEW;
END $f$;
CREATE TRIGGER trg_block_on_record AFTER UPDATE ON public.employees FOR EACH ROW EXECUTE FUNCTION fx.block_on_record();`

// ---- 7: a reclaimed row's old worker -----------------------------------------------------------------------------------------------------
const race7 = {
  s1: `SELECT fx.claim_one('s1_claim', 'supervisor', 'in_app');
${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2_sent')`, 'the new worker never sent')}
SELECT fx.deliver('s1_late', 's1_claim', ARRAY['${G1}'::uuid, '${G2}'::uuid]);`,
  s2: `${wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = 's1_claim')`, 'race_s1 never claimed')}
UPDATE ${OUTBOX} SET claimed_at = now() - interval '16 minutes' WHERE id = (fx.res('s1_claim') ->> 'id')::bigint;
SELECT fx.rec('s2_claim', (SELECT jsonb_build_object('id', c.id, 'token', c.claim_token) FROM public.doc201_licence_notice_claim(500) c WHERE c.id = (fx.res('s1_claim') ->> 'id')::bigint));
SELECT fx.deliver('s2_sent', 's2_claim', ARRAY['${G1}'::uuid, '${G2}'::uuid]);`,
}
const check7 = `
${assert(`fx.res('s2_sent') ->> 'status' = 'sent'`, 'race 7: the reclaiming worker must send')}
${assert(`fx.res('s1_late') ->> 'status' = 'stale_claim'`, 'race 7: the old worker must get stale_claim after the new worker sent')}
${assert(`(SELECT count(*) FROM public.supervisor_notifications) = 1`, 'race 7: exactly one inbox row')}
${assert(`(SELECT attempts FROM ${OUTBOX} WHERE id = (fx.res('s1_claim') ->> 'id')::bigint) = 2`, 'race 7: the row was claimed twice (the reclaim happened)')}`

// ---- 8: Notify now vs a delivery committing between the verdict and the insert ------------------------------------------------------------
// Every row but G1's guard in-app row is suppressed, so the only thing standing between the manual call and a second notice for G1 is the
// 24 h rule. The hook parks s2 after its per-guard verdict (G1 'ok': the delivery is still uncommitted) and before the insert statement.
const GAP_ANCHOR = 'SELECT count(*) INTO v_hr_n FROM public.doc201_licence_hr_users();'
const withGap = mutateIn(payload, 'doc201_licence_notice_enqueue', GAP_ANCHOR, `${GAP_ANCHOR}\n  IF v_manual THEN PERFORM fx.gap(); END IF;`, 'the gap hook anchor')
const oldShapeA = mutateIn(withGap, 'doc201_licence_notice_enqueue', "                 ELSE 'ok'",
  "                 WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m WHERE m.employee_id = i.id AND m.delivered_at > now() - interval '24 hours')\n                   THEN 'recently_sent'\n                 ELSE 'ok'", 'the verdict ELSE')
const oldShape = mutateIn(oldShapeA, 'doc201_licence_notice_enqueue', 'AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.employee_id = k.employee_id)', 'AND true', 'the 24 h rule in picked')
const seedForRace8 = `SELECT fx.seed(); SELECT fx.enqueue();
UPDATE ${OUTBOX} SET state = 'suppressed', suppressed_reason = 'registry_off' WHERE NOT (recipient_role = 'guard' AND channel = 'in_app');`
const race8 = {
  s1: `BEGIN;
SELECT fx.claim_one('s1_claim', 'guard', 'in_app');
SELECT fx.deliver('s1_deliver', 's1_claim', ARRAY['${G1}'::uuid]);
${wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event = 'PgSleep' AND a.query LIKE '%s2_manual%')`, 'race_s2 never reached the gap between its verdict and its insert')}
COMMIT;
SELECT fx.rec('s1_committed', '{}');`,
  s2: `${waitS1Wrote}
SELECT fx.rec('s2_manual', public.doc201_licence_notice_enqueue(fx.today(), fx.all_ch(), '${U_HR}', ${ids(G1)}, 'manual:' || gen_random_uuid()));`,
}
const check8 = `
${assert(`fx.res('s1_deliver') ->> 'status' = 'sent'`, 'race 8: the delivery must have been sent')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE batch_key LIKE 'manual:%') = 0`, 'race 8: a second notice was queued within 24 h of the delivery')}
${assert(`fx.res('s2_manual') -> 'results' -> 0 ->> 'status' = 'recently_sent'`, 'race 8: the manual call must report recently_sent')}`

// ---- 9: Notify now vs a delivery committing between the insert statement and the final verdict ---------------------------------------------
// The hook parks s2 right before the verdict statement, i.e. AFTER the insert statement took its snapshot (every row of G1 pending, uncommitted
// delivery invisible) and before the verdict statement takes a fresh one. s1 then commits the delivery of all four rows (state sent, members
// delivered) -> the fresh snapshot shows no holding row, which the old verdict read as no_recipient.
const VERDICT_ANCHOR = "  IF v_manual THEN\n    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', r.item ->> 'employee_id',"
const gapBeforeVerdict = (sql) => mutateIn(sql, 'doc201_licence_notice_enqueue', VERDICT_ANCHOR, `  IF v_manual THEN PERFORM fx.gap(); END IF;\n${VERDICT_ANCHOR}`, 'the verdict anchor')
const fixedWithGap = gapBeforeVerdict(withHeldFix)
const oldWithGap = gapBeforeVerdict(payload)
const race9 = {
  s1: `BEGIN;
UPDATE ${OUTBOX} SET state = 'sent', sent_at = now(), updated_at = now();
UPDATE public.doc201_licence_notice_members SET delivered_at = now(), delivered_day = fx.today();
${wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event = 'PgSleep' AND a.query LIKE '%s2_manual%')`, 'race_s2 never reached the gap before its verdict')}
COMMIT;
SELECT fx.rec('s1_committed', '{}');`,
  s2: `${waitS1Wrote}
SELECT fx.rec('s2_manual', public.doc201_licence_notice_enqueue(fx.today(), fx.all_ch(), '${U_HR}', ${ids(G1)}, 'manual:' || gen_random_uuid()));`,
}
const check9 = `
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE state = 'sent') = 4`, 'race 9: the delivery must have committed all four rows')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE batch_key LIKE 'manual:%') = 0`, 'race 9: the manual call queued a row although every notice of the guard was held')}
${assert(`fx.res('s2_manual') -> 'results' -> 0 ->> 'status' = 'already_queued'`, 'race 9: the manual call must report already_queued')}`

// ---- 10: a guard leaves the eligible set between the scope verdict and the insert statement ------------------------------------------------
// The hook (before the insert) parks s2 after its verdict said G1 'ok'; s1 then commits G1's resignation: the insert statement's eligible set no
// longer holds G1, but G1's cron notices are still pending.
const withHeldFixAndGap = mutateIn(withHeldFix, 'doc201_licence_notice_enqueue', GAP_ANCHOR, `${GAP_ANCHOR}\n  IF v_manual THEN PERFORM fx.gap(); END IF;`, 'the gap hook anchor')
const heldByEligibleSet = mutateIn(withHeldFixAndGap, 'doc201_licence_notice_enqueue', 'm.employee_id = ANY (v_scope)', 'm.employee_id IN (SELECT g.employee_id FROM g)', 'the held scope')
const race10 = {
  s1: `BEGIN;
UPDATE public.employees SET status = 'resigned' WHERE id = '${G1}';
${wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event = 'PgSleep' AND a.query LIKE '%s2_manual%')`, 'race_s2 never reached the gap before its insert')}
COMMIT;
SELECT fx.rec('s1_committed', '{}');`,
  s2: `${wait(`EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'race_s1' AND l.locktype = 'relation' AND l.relation = 'public.employees'::regclass AND l.mode = 'RowExclusiveLock' AND l.granted)`, 'race_s1 never wrote to employees')}
SELECT fx.rec('s2_manual', public.doc201_licence_notice_enqueue(fx.today(), fx.all_ch(), '${U_HR}', ${ids(G1)}, 'manual:' || gen_random_uuid()));`,
}
const check10 = `
${assert(`(SELECT status FROM public.employees WHERE id = '${G1}') = 'resigned'`, 'race 10: the change must have committed')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE batch_key LIKE 'manual:%') = 0`, 'race 10: the manual call queued a row')}
${assert(`fx.res('s2_manual') -> 'results' -> 0 ->> 'status' = 'already_queued'`, 'race 10: the manual call must report already_queued')}`

const seedAndEnqueue = 'SELECT fx.seed(); SELECT fx.enqueue();'
// race 6: the guard's record already exists, so the approval's upsert really locks a row (an uncommitted INSERT would be invisible to the other session)
const seedWithRecord = `SELECT fx.seed();
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date) SELECT '${G1}', id, '2026-01-01' FROM public.document_types WHERE key = 'security_license';`

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the payload loads; a cron enqueue creates the 4 rows; grants are service_role only',
      inject: 'SELECT fx.seed();',
      check: `
${assert(`(fx.enqueue() ->> 'rows')::int = 4`, 'smoke: the enqueue must create 4 rows')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_licence_notice_enqueue(date,jsonb,uuid,uuid[],text)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.doc201_licence_notice_enqueue(date,jsonb,uuid,uuid[],text)', 'EXECUTE')
          AND has_function_privilege('service_role', 'public.doc201_licence_notice_enqueue(date,jsonb,uuid,uuid[],text)', 'EXECUTE')`, 'smoke: grants')}
${assert(`NOT has_table_privilege('authenticated', '${OUTBOX}', 'SELECT') AND has_table_privilege('service_role', '${OUTBOX}', 'SELECT')`, 'smoke: table grants')}`,
      expect: 'pass' },

    { name: '1. RACE: two cron enqueues for the same day -> the second waits on the advisory lock, then finds every key held: one set of rows',
      inject: 'SELECT fx.seed();', race: race1, check: check1, expect: 'pass' },
    { name: '1. RACE CONTROL: advisory lock removed -> the second enqueue does not wait and duplicates the rows',
      payload: noAdvisoryLock, inject: 'SELECT fx.seed();', race: race1, check: check1, expectError: 'race 1: the second enqueue must create nothing' },

    { name: '2. RACE: cron vs manual (Notify now) for the same guard -> the manual call waits and reports already_queued; one notice per audience',
      inject: 'SELECT fx.seed();', race: race2, check: check2, expect: 'pass' },
    { name: '2. RACE CONTROL: advisory lock removed -> the manual call does not wait and queues a second set of rows',
      payload: noAdvisoryLock, inject: 'SELECT fx.seed();', race: race2, check: check2, expectError: 'race 2: the manual call must report already_queued' },

    { name: '3. RACE: two overlapping claims -> disjoint ids, two rows each',
      inject: seedAndEnqueue, race: race3, check: check3, expect: 'pass' },
    { name: '3. RACE CONTROL: no FOR UPDATE SKIP LOCKED -> the second claim takes the first claim\'s rows',
      payload: noSkipLocked, inject: seedAndEnqueue, race: race3, check: check3, expectError: 'race 3: the two overlapping claims returned the same row' },

    { name: '4. RACE: a renewal goes into review between claim and deliver -> deliver_in_app is suppressed, no inbox row',
      inject: seedAndEnqueue, race: race4, check: check4, expect: 'pass' },
    { name: '4. RACE CONTROL: member re-check removed -> the notice is sent for the guard in review',
      payload: noRecheck, inject: seedAndEnqueue, race: race4, check: check4, expectError: 'race 4: a renewal committed between claim and deliver' },

    { name: '5. RACE: a transfer between claim and deliver -> members_changed, the transferred guard dropped (routing), the retry names only the survivor',
      inject: seedAndEnqueue, race: race5, check: check5, expect: 'pass' },
    { name: '5. RACE CONTROL: routing check removed -> the first delivery goes out naming the transferred guard',
      payload: noRoutingCheck, inject: seedAndEnqueue, race: race5, check: check5, expectError: 'race 5: the first delivery must be members_changed' },

    { name: '6. RACE: a renewal approval (record upsert, then the employee row) against a concurrent HR employees update -> both complete (no writer locks)',
      inject: seedWithRecord, race: race6, check: check6, expect: 'pass' },
    { name: '6. RACE CONTROL: a blocking trigger on employees (the rejected design) -> the same schedule deadlocks',
      inject: `${seedWithRecord}\n${blockingTrigger}`, race: race6, check: check6, expectError: 'deadlock detected', alsoExpect: ['race 6:', 'race did not happen'] },

    { name: '7. RACE: a reclaimed row\'s old worker calls deliver_in_app after the new worker sent -> stale_claim, one inbox row',
      inject: seedAndEnqueue, race: race7, check: check7, expect: 'pass' },
    { name: '7. RACE CONTROL: token fence removed on a sent row -> the old worker is told already_sent',
      payload: noSentFence, inject: seedAndEnqueue, race: race7, check: check7, expectError: 'race 7: the old worker must get stale_claim' },

    { name: '8. RACE: a delivery commits between the manual verdict and the insert -> no second notice within 24 h, recently_sent',
      payload: withGap, inject: seedForRace8, race: race8, check: check8, expect: 'pass' },
    { name: '8. RACE CONTROL: the 24 h check back in the earlier statement (old shape) -> a second notice is queued',
      payload: oldShape, inject: seedForRace8, race: race8, check: check8, expectError: 'race 8: a second notice was queued within 24 h' },

    { name: '9. RACE: the holding rows are delivered between the insert statement and the final verdict -> already_queued (held guards captured in the insert snapshot)',
      payload: fixedWithGap, inject: 'SELECT fx.seed(); SELECT fx.enqueue();', race: race9, check: check9, expect: 'pass' },
    { name: '9. RACE CONTROL: the verdict re-queries the outbox (old shape) -> no_recipient',
      payload: oldWithGap, inject: 'SELECT fx.seed(); SELECT fx.enqueue();', race: race9, check: check9, expectError: 'race 9: the manual call must report already_queued' },

    { name: '10. RACE: the guard leaves the eligible set between the scope verdict and the insert -> already_queued (held read by the admitted scope)',
      payload: withHeldFixAndGap, inject: 'SELECT fx.seed(); SELECT fx.enqueue();', race: race10, check: check10, expect: 'pass' },
    { name: '10. RACE CONTROL: held read by the insert\'s own eligible set -> no_recipient',
      payload: heldByEligibleSet, inject: 'SELECT fx.seed(); SELECT fx.enqueue();', race: race10, check: check10, expectError: 'race 10: the manual call must report already_queued' },
  ],
}
