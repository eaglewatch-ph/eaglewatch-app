// scripts/sql-arms/20261031090000-doc201-apply-import-writes.mjs
// 201 import durability (migration 20261031090000_doc201_apply_import_writes.sql): the RACE proofs for
// public.doc201_apply_import_writes and public.doc201_prune_abandoned_previews. The functional proof (outcomes, replay, atomicity,
// crash -> admin edit -> Finish, the 1,400-write scale case, confirmations, prune cases) is the pgTAP file
// supabase/tests/doc201_apply_import_writes.test.sql; this spec holds what a single-session test cannot show.
//
// Proves, each with a CONTROL that removes the lock / fence from the real migration text and must fail for the stated reason:
//   (i)   two identical calls overlapping on one batch -> exactly one event per key (the batch row lock serializes them, so the
//         NOT EXISTS event dedupe cannot race). Controls: no batch lock -> the second call never waits (race did not happen) and, with
//         no gates, really writes duplicate events; with the record locks ALSO gone the record-bound events duplicate too.
//   (ii)  takeover: s1 holds an active chunk, s2 re-stamps the claim and WAITS on the batch row lock, then s1's NEXT call raises
//         doc201_claim_lost and writes nothing. Controls: no row lock -> s2 never waits; no claim check -> s1's next call writes.
//   (iii) Discard (plan and claim cleared together) waits on an active chunk, then the next chunk raises. Controls as (ii); plus the
//         plan check is independently effective (a Discard that cleared only the plan is still refused).
//   (iv)  prune vs an in-flight writer: the batch the writer holds is skipped, not deleted (and its events are not cascaded away).
//         Control: without FOR UPDATE SKIP LOCKED the prune blocks behind the writer.
//   (v)   timing: a 12,000-write plan end to end (12 calls of 1,000) inside the 60 s action budget.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261031090000_doc201_apply_import_writes.sql'
// The harness's payloadFrom semantics (first line containing `from` .. first later line containing `to`), read here so the controls below
// can mutate the text. (Importing the runner's own lib would make the spec uncacheable: the cache tracer and the deps-completeness
// check refuse a spec that runs another lib's filesystem code at load.) Throws if an anchor moves, like the runner's.
const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found: ${from}`)
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found: ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = slice(MIG, '-- BEGIN doc201-apply-import-writes', '-- END doc201-apply-import-writes')

// Mutations for the controls. Each throws if its target text is absent, so a control can never silently become a no-op after the
// migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const noBatchLock = mutate(payload, /(WHERE b\.id = v_batch)\n\s+FOR UPDATE;/, '$1;', 'batch row lock (FOR UPDATE)')
const noLocksAtAll = mutate(noBatchLock, /PERFORM 1\n\s+FROM public\.employee_document_records r[\s\S]*?FOR NO KEY UPDATE;/, '-- record lock removed for the control arm', 'record row lock')
const noFence = mutate(payload, /IF NOT v_plan_set OR v_started IS DISTINCT FROM v_claimed THEN/, 'IF false THEN', 'claim/plan fence')
const noPlanCheck = mutate(payload, /IF NOT v_plan_set OR v_started IS DISTINCT FROM v_claimed THEN/, 'IF v_started IS DISTINCT FROM v_claimed THEN', 'plan check')
const noSkipLocked = mutate(payload, /LIMIT 50\n\s+FOR UPDATE SKIP LOCKED/, 'LIMIT 50', 'prune FOR UPDATE SKIP LOCKED')

const id = (n) => `d0c20300-0000-4000-8000-${String(n).padStart(12, '0')}`
const TA = id(9001), TL = id(9003), USER = id(9100)
const B = (n) => id(8000 + n)               // batches
const EMP = (n) => id(n)                     // employees
const C1 = '2026-10-30 10:00:00+00', C2 = '2026-10-30 10:20:00+00'

const fixture = `
CREATE SCHEMA fx;
CREATE TABLE public.employees (id uuid PRIMARY KEY, license_expiry_date date);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text UNIQUE NOT NULL);
CREATE TABLE public.doc201_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','committed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  commit_plan jsonb, commit_started_at timestamptz);
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text NOT NULL DEFAULT 'pending',
  decided_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  expiry_date date, reminded_thresholds int[] NOT NULL DEFAULT '{}',
  created_by uuid, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
  pending_renewal_id uuid REFERENCES public.doc201_renewal_submissions(id) ON DELETE SET NULL,
  UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid REFERENCES public.doc201_import_batches(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  kind text NOT NULL CHECK (kind IN ('renewed','newly_expired','new_record')),
  old_expiry date, new_expiry date, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX idx_ede_batch ON public.employee_document_events (batch_id);
-- Mimic Supabase: functions created in public are born executable by every API role (and PUBLIC); the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

INSERT INTO public.document_types VALUES ('${TA}', 'fx_a'), ('${TL}', 'fx_lesc');
INSERT INTO public.employees (id) SELECT ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(1, 20) n;
-- Batches: 1 (i unbound), 2 (i records), 3 (ii), 4 (iii), 5 (iii plan-only), all claimed C1 with a staged plan. 6 (iv) is an old,
-- planless preview with no events; 7 (iv) a second old one that the prune SHOULD delete.
INSERT INTO public.doc201_import_batches (id, status, commit_plan, commit_started_at, created_at)
  SELECT ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'preview', '{}'::jsonb, '${C1}', now() FROM generate_series(8001, 8005) n;
INSERT INTO public.doc201_import_batches (id, status, commit_plan, commit_started_at, created_at)
  VALUES ('${B(6)}', 'preview', null, null, now() - interval '30 days'), ('${B(7)}', 'preview', null, null, now() - interval '30 days');

CREATE TABLE fx.race_results (session text, outcome text, detail text);

-- Payload builders (same shape the app sends).
CREATE FUNCTION fx.w(emp int, op text, expiry date, prev date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('employeeId', ('d0c20300-0000-4000-8000-' || lpad(emp::text, 12, '0'))::uuid, 'documentTypeId', '${TA}'::uuid,
           'expiry', expiry, 'op', op, 'remindedThresholds', jsonb_build_array(7), 'prevExpiry', prev,
           'event', jsonb_build_object('kind', 'renewed', 'oldExpiry', prev, 'newExpiry', expiry)) $f$;
CREATE FUNCTION fx.pl(batch uuid, claimed timestamptz, recs jsonb DEFAULT '[]', evs jsonb DEFAULT '[]') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('batchId', batch, 'claimedAt', claimed, 'userId', '${USER}'::uuid, 'lescTypeId', '${TL}'::uuid,
           'recordWrites', recs, 'licenseWrites', '[]'::jsonb, 'events', evs, 'confirmSubmissionIds', '[]'::jsonb) $f$;
CREATE FUNCTION fx.upd(a int, b int) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_agg(fx.w(n, 'update', '2026-06-01', '2026-01-01') ORDER BY n) FROM generate_series(a, b) n $f$;
CREATE FUNCTION fx.unbound(a int, b int) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_agg(jsonb_build_object('employeeId', ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'documentTypeId', '${TA}'::uuid,
           'kind', 'newly_expired', 'oldExpiry', '2026-05-05', 'newExpiry', '2026-05-05') ORDER BY n) FROM generate_series(a, b) n $f$;
-- Runs one call and records its outcome (SQLSTATE and message on error).
CREATE FUNCTION fx.try(who text, p jsonb) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO fx.race_results VALUES (who, 'ok', public.doc201_apply_import_writes(p)::text);
EXCEPTION WHEN OTHERS THEN
  INSERT INTO fx.race_results VALUES (who, SQLSTATE, SQLERRM);
END $f$;
-- Records rows the record scenarios write against (employees 1..4 on TA at 2026-01-01).
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date)
  SELECT ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '${TA}', '2026-01-01' FROM generate_series(1, 8) n;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const evCount = (batch) => `(SELECT count(*) FROM public.employee_document_events WHERE batch_id = '${batch}')`
const dupCount = (batch) => `(SELECT count(*) FROM (SELECT 1 FROM public.employee_document_events WHERE batch_id = '${batch}' GROUP BY employee_id, document_type_id HAVING count(*) > 1) d)`
const result = (who) => `(SELECT outcome FROM fx.race_results WHERE session = '${who}')`
const detail = (who) => `(SELECT detail FROM fx.race_results WHERE session = '${who}')`

// s1 holds its transaction (and so the batch row lock) until s2 is seen BLOCKED on it; only then commits.
const WAIT_FOR_S2 = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// s2 first waits until s1 actually HOLDS an advisory lock (taken after s1's call, so s1's batch lock is already held).
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const HOLD = 'SELECT pg_advisory_xact_lock(4242);'
// Bounded waits (s1 side) for a fact s2 produces.
const WAIT_UNTIL = (cond, msg) => `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF ${cond} THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION '${msg}';
END $w$;`

// ---- (i) two identical calls on one batch ----
const P1 = `fx.pl('${B(1)}', '${C1}', '[]', fx.unbound(1, 5))`       // unbound events only: no record lock helps here
const raceI = {
  s1: `BEGIN; SELECT fx.try('s1', ${P1}); ${HOLD} ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} SELECT fx.try('s2', ${P1});`,
}
const checkI = `
${assert(`${evCount(B(1))} = 5 AND ${dupCount(B(1))} = 0`, 'race: exactly one event per key must be stored')}
${assert(`${result('s1')} = 'ok' AND ${result('s2')} = 'ok'`, 'race: both calls must succeed (one after the other)')}
${assert(`(${detail('s2')}::jsonb->>'eventsInserted')::int = 0`, 'race: the second call must find the first calls events and insert none')}`
// no gates: s2 starts while s1's transaction is open and uncommitted
const timedI = {
  s1: `BEGIN; SELECT fx.try('s1', ${P1}); SELECT pg_sleep(2); COMMIT;`,
  s2: `SELECT pg_sleep(0.5); SELECT fx.try('s2', ${P1});`,
}
const checkTimedI = assert(`${evCount(B(1))} = 5 AND ${dupCount(B(1))} = 0`, 'race: exactly one event per key must be stored')

// the same with record-bound events (conditional updates): the record locks serialize too; the control removes BOTH locks
const P2 = `fx.pl('${B(2)}', '${C1}', fx.upd(1, 4))`
const timedI2 = {
  s1: `BEGIN; SELECT fx.try('s1', ${P2}); SELECT pg_sleep(2); COMMIT;`,
  s2: `SELECT pg_sleep(0.5); SELECT fx.try('s2', ${P2});`,
}
const checkTimedI2 = assert(`${evCount(B(2))} = 4 AND ${dupCount(B(2))} = 0`, 'race: exactly one event per key must be stored (record-bound)')

// ---- (ii) takeover ----
const chunk1 = `fx.pl('${B(3)}', '${C1}', fx.upd(1, 2))`
const chunk2 = `fx.pl('${B(3)}', '${C1}', fx.upd(3, 4))`
const takeover = (restamp) => ({
  s1: `BEGIN; SELECT fx.try('s1a', ${chunk1}); ${HOLD} ${WAIT_FOR_S2} COMMIT;
${WAIT_UNTIL(`EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = '${B(3)}' AND commit_started_at = '${C2}')`, 'race setup: s2 never took the batch over')}
SELECT fx.try('s1b', ${chunk2});`,
  s2: `${S2_GATE} ${restamp.replace('$B', B(3))}`,
})
const RESTAMP = `UPDATE public.doc201_import_batches SET commit_started_at = '${C2}' WHERE id = '$B' AND status = 'preview';`
const takeoverCheck = (batch) => `
${assert(`${result('s1a')} = 'ok'`, 'race: the active chunk must commit')}
${assert(`${result('s1b')} = 'P0001' AND ${detail('s1b')} = 'doc201_claim_lost'`, 'race: the stale attempts next call must raise doc201_claim_lost')}
${assert(`(SELECT count(*) FROM public.employee_document_records WHERE document_type_id = '${TA}' AND expiry_date = '2026-06-01' AND employee_id IN ('${EMP(1)}','${EMP(2)}')) = 2`, 'race: the active chunks writes must have landed')}
${assert(`(SELECT count(*) FROM public.employee_document_records WHERE document_type_id = '${TA}' AND expiry_date = '2026-06-01' AND employee_id IN ('${EMP(3)}','${EMP(4)}')) = 0`, 'race: the stale call must have written nothing')}
${assert(`${evCount(batch)} = 2`, 'race: only the active chunks two events may exist')}`

// ---- (iii) Discard: plan and claim cleared together ----
const DISCARD = `UPDATE public.doc201_import_batches SET commit_plan = NULL, commit_started_at = NULL WHERE id = '$B' AND status = 'preview';`
const DISCARD_PLAN_ONLY = `UPDATE public.doc201_import_batches SET commit_plan = NULL WHERE id = '$B' AND status = 'preview';`
const discardRace = (stmt, batch) => ({
  s1: `BEGIN; SELECT fx.try('s1a', fx.pl('${batch}', '${C1}', fx.upd(1, 2))); ${HOLD} ${WAIT_FOR_S2} COMMIT;
${WAIT_UNTIL(`EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = '${batch}' AND commit_plan IS NULL)`, 'race setup: s2 never discarded the batch')}
SELECT fx.try('s1b', fx.pl('${batch}', '${C1}', fx.upd(3, 4)));`,
  s2: `${S2_GATE} ${stmt.replace('$B', batch)}`,
})
const discardCheck = (batch) => `
${assert(`${result('s1a')} = 'ok'`, 'race: the active chunk must commit')}
${assert(`${result('s1b')} = 'P0001' AND ${detail('s1b')} = 'doc201_claim_lost'`, 'race: the chunk after a Discard must raise doc201_claim_lost')}
${assert(`(SELECT count(*) FROM public.employee_document_records WHERE document_type_id = '${TA}' AND expiry_date = '2026-06-01' AND employee_id IN ('${EMP(3)}','${EMP(4)}')) = 0`, 'race: nothing may be written after the Discard')}
${assert(`${evCount(batch)} = 2`, 'race: only the active chunks two events may exist')}`

// ---- (iv) prune vs an in-flight writer ----
// The writer (an event insert takes the FK key-share lock on the batch row, like the apply function's FOR UPDATE) is in flight on
// batch 6: committed state = old, planless, eventless, so it LOOKS prunable. The prune must skip it (not wait, not delete it).
const WAIT_FOR_S2_RESULT = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..50 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM fx.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'prune blocked behind the writer';
END $w$;`
const prune = {
  s1: `BEGIN; INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind) VALUES ('${B(6)}', '${EMP(1)}', '${TA}', 'renewed');
${HOLD} ${WAIT_FOR_S2_RESULT} COMMIT;`,
  s2: `${S2_GATE} INSERT INTO fx.race_results VALUES ('s2', 'ok', public.doc201_prune_abandoned_previews(NULL, now() - interval '7 days')::text);`,
}
const pruneCheck = `
${assert(`${detail('s2')} = '1'`, 'race: the prune must delete only the unlocked old batch (batch 7)')}
${assert(`EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = '${B(6)}')`, 'race: the batch the writer holds must not be deleted')}
${assert(`NOT EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = '${B(7)}')`, 'race: an unlocked abandoned batch is still pruned')}
${assert(`${evCount(B(6))} = 1`, 'race: the writers event must survive the prune')}`

// ---- (v) timing: 12,000 writes in 12 calls of 1,000 ----
const timing = `
INSERT INTO public.employees (id) SELECT ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(100, 12099) n;
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date)
  SELECT ('d0c20300-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '${TA}', '2026-01-01' FROM generate_series(100, 12099) n;
INSERT INTO public.doc201_import_batches (id, status, commit_plan, commit_started_at) VALUES ('${B(20)}', 'preview', '{}', '${C1}');
DO $tm$ DECLARE t0 timestamptz := clock_timestamp(); t1 timestamptz; g int; worst numeric := 0; r jsonb; ms numeric; applied int := 0;
BEGIN
  FOR g IN 0..11 LOOP
    t1 := clock_timestamp();
    r := public.doc201_apply_import_writes(fx.pl('${B(20)}', '${C1}', fx.upd(100 + g * 1000, 1099 + g * 1000)));
    ms := extract(epoch from clock_timestamp() - t1) * 1000;
    worst := greatest(worst, ms); applied := applied + (r->>'applied')::int;
  END LOOP;
  RAISE NOTICE 'TIMING 12,000-write plan, 12 calls of 1,000: total % ms, slowest call % ms', round(extract(epoch from clock_timestamp() - t0) * 1000), round(worst);
  IF applied <> 12000 THEN RAISE EXCEPTION 'timing: expected 12000 applied, got %', applied; END IF;
  IF extract(epoch from clock_timestamp() - t0) > 30 THEN RAISE EXCEPTION 'timing: the 12,000-write plan took % ms (budget 30000)', round(extract(epoch from clock_timestamp() - t0) * 1000); END IF;
  IF worst > 5000 THEN RAISE EXCEPTION 'timing: a 1,000-write call took % ms (budget 5000)', round(worst); END IF;
END $tm$;
${assert(`(SELECT count(*) FROM public.employee_document_events WHERE batch_id = '${B(20)}') = 12000`, 'timing: 12,000 events expected')}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the migration payload loads and a plain call writes record + event', check: `${assert(`(public.doc201_apply_import_writes(fx.pl('${B(2)}', '${C1}', fx.upd(5, 5)))->>'applied')::int = 1`, 'smoke: one write applied')}
${assert(`${evCount(B(2))} = 1`, 'smoke: its event stored')}`, expect: 'pass' },

    // ---- (i) ----
    { name: '(i) RACE: two identical calls on one batch -> exactly one event per key (second waits on the batch lock, then dedupes)', race: raceI, check: checkI, expect: 'pass' },
    { name: '(i) RACE CONTROL: without the batch row lock the second call never waits (race did not happen)', payload: noBatchLock, race: raceI, check: checkI, expectError: 'race did not happen', alsoExpect: ['race: '] },
    { name: '(i) RACE (timed, no gates) WITH the lock: still one event per key', race: timedI, check: checkTimedI, expect: 'pass' },
    { name: '(i) RACE CONTROL (timed): without the batch lock an overlapping identical call really stores duplicate events', payload: noBatchLock, race: timedI, check: checkTimedI, expectError: 'exactly one event per key' },
    { name: '(i) RACE (timed) record-bound events WITH the locks: one event per key', race: timedI2, check: checkTimedI2, expect: 'pass' },
    { name: '(i) RACE CONTROL (timed): without the batch AND record locks the record-bound events duplicate', payload: noLocksAtAll, race: timedI2, check: checkTimedI2, expectError: 'exactly one event per key' },

    // ---- (ii) ----
    { name: '(ii) RACE: takeover waits on the active chunk, then the stale attempt\'s next call raises doc201_claim_lost and writes nothing', race: takeover(RESTAMP), check: takeoverCheck(B(3)), expect: 'pass' },
    { name: '(ii) RACE CONTROL: without the batch row lock the takeover never waits (race did not happen)', payload: noBatchLock, race: takeover(RESTAMP), check: takeoverCheck(B(3)), expectError: 'race did not happen', alsoExpect: ['race: ', 'race setup: '] },
    { name: '(ii) RACE CONTROL: without the claim check the stale attempt keeps writing after the takeover', payload: noFence, race: takeover(RESTAMP), check: takeoverCheck(B(3)), expectError: 'must raise doc201_claim_lost', alsoExpect: ['race: '] },

    // ---- (iii) ----
    { name: '(iii) RACE: Discard waits on the active chunk, then the next chunk raises doc201_claim_lost', race: discardRace(DISCARD, B(4)), check: discardCheck(B(4)), expect: 'pass' },
    { name: '(iii) RACE CONTROL: without the batch row lock the Discard never waits (race did not happen)', payload: noBatchLock, race: discardRace(DISCARD, B(4)), check: discardCheck(B(4)), expectError: 'race did not happen', alsoExpect: ['race: ', 'race setup: '] },
    { name: '(iii) RACE CONTROL: without the fence the chunk after a Discard still writes', payload: noFence, race: discardRace(DISCARD, B(4)), check: discardCheck(B(4)), expectError: 'must raise doc201_claim_lost', alsoExpect: ['race: '] },
    { name: '(iii) RACE: a Discard that cleared only the plan is still refused by the plan check', race: discardRace(DISCARD_PLAN_ONLY, B(5)), check: discardCheck(B(5)), expect: 'pass' },
    { name: '(iii) RACE CONTROL: without the plan check a plan-only Discard is NOT caught (the claim stamp still matches)', payload: noPlanCheck, race: discardRace(DISCARD_PLAN_ONLY, B(5)), check: discardCheck(B(5)), expectError: 'must raise doc201_claim_lost', alsoExpect: ['race: '] },

    // ---- (iv) ----
    { name: '(iv) RACE: prune skips the batch an in-flight writer holds (and still prunes the unlocked one)', race: prune, check: pruneCheck, expect: 'pass' },
    { name: '(iv) RACE CONTROL: without FOR UPDATE SKIP LOCKED the prune blocks behind the writer', payload: noSkipLocked, race: prune, check: pruneCheck, expectError: 'prune blocked behind the writer', alsoExpect: ['race: '] },

    // ---- (v) ----
    { name: '(v) TIMING: a 12,000-write plan (12 calls of 1,000) completes well inside the action budget', check: timing, expect: 'pass' },
  ],
}
