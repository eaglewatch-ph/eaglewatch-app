// scripts/sql-arms/20261231100300-licence-onduty-notice-hold-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Daily expired-on-duty licence notice, migration 20261231100300_licence_onduty_notice_hold_today.sql (issue 2538, review 3 of PR 2561, item R3-S1):
// the CROSS-SESSION proof of its two lock rules. The single-session pgTAP O41 (supabase/tests/doc201_licence_notices.test.sql) only shows that the cron
// enqueue takes the row locks; it cannot tell the fix from a non-fix (the lock moved below the history read, or turned SKIP LOCKED, still passes it).
//
// WORLD: the fixture of 20261203100000-doc201-licence-notice-races.mjs (imported: the minimal tables the helpers read), plus the two columns the
// on-duty helpers add to it. PAYLOAD: the REAL function bodies, sliced from the migration files in the order production applies them:
// 20261227100000 (licence_renewal_pending / licence_posting_verdict) -> 20261203100000 (tables .. email_result) -> 20261227100200 (the on-duty stage's
// CHECKs, onduty_eligible, eligible, valid_members, deliver_in_app) -> 20261231100300 (the CHECK widenings, enqueue, claim, release; 20261229110000 and
// 20261231100000 restate enqueue only and are superseded whole by 20261231100300). Every wait is "until blocked" or "until parked at a marker"; a race
// that did not happen fails the arm ("race did not happen").
//
//   A  a worker claims (renews the lease of) a FROZEN older-day on-duty email row whose lease had expired, uncommitted; the cron enqueue of the next
//      day starts meanwhile: it must BLOCK on that row (the lock taken before the history is read), then see the live lease -> the person is held ->
//      no day-2 on-duty row (one email, not two).
//        CONTROL A1: the lock removed             -> the enqueue reads the expired lease, inserts the day-2 rows (double email).
//        CONTROL A2: the lock made SKIP LOCKED    -> same.
//        CONTROL A3: the lock moved below the history read (right before the retire loop) -> same.
//   B  lock order: two older-day on-duty rows, both `sending` on their third attempt with an expired lease, whose heap order is the REVERSE of their id
//      order; a manual-claim's lease_expired cleanup and the cron enqueue overlap on them (a fixture trigger parks the cleanup while it holds the higher id row
//      until the enqueue is blocked behind it) -> both complete, no deadlock (claim locks in id order, like the enqueue).
//        CONTROL B1: claim's lock statement removed (the pre-fix cleanup: a bare UPDATE locking rows in scan order) -> the claim locks the heap-first
//      (higher id) row, the enqueue the lower one: deadlock detected (40P01).
//   C  lock order of release: two older-day on-duty rows, both `sending` with a live lease and their claim tokens, heap order the REVERSE of id order;
//      release is called with the ids in DESCENDING order (merge joins off in its session, so only a lock statement of its own can put the lower id first)
//      while the cron enqueue overlaps (a fixture trigger on the sending -> pending transition parks release while it holds the higher id row until the
//      enqueue is blocked behind it) -> both complete, no deadlock (release locks in id order first, like the enqueue).
//        CONTROL C1: release's ordered lock statement removed (the pre-fix UPDATE ... FROM unnest(), locking in scan / call order) -> release holds the
//      higher id row, the enqueue the lower one: deadlock detected (40P01).
// Timing-dependent in principle (waits are bounded polls), so never frozen: see scripts/lib/sql-arms-frozen.mjs.
import base from './20261203100000-doc201-licence-notice-races.mjs'
import { assert, id, inFn, slice } from './lib/kit.mjs'

const MIG_POSTING = 'supabase/migrations/20261227100000_licence_posting_foundation.sql'
const MIG_NOTICES = 'supabase/migrations/20261203100000_doc201_licence_notices.sql'
const MIG_ONDUTY = 'supabase/migrations/20261227100200_licence_expired_on_duty_notices.sql'
const MIG_HOLD = 'supabase/migrations/20261231100300_licence_onduty_notice_hold_today.sql'

const posting = [
  slice(MIG_POSTING, 'CREATE OR REPLACE FUNCTION public.licence_renewal_pending(', '$$;'),
  slice(MIG_POSTING, 'CREATE OR REPLACE FUNCTION public.licence_posting_verdict(', '$$;'),
].join('\n')
const notices = slice(MIG_NOTICES, '-- 1. tables', '-- 9. registry')
const onduty = [
  // sections 1..4: the stage in the CHECKs, onduty_eligible, eligible, valid_members (the section 5 enqueue is superseded whole below)
  slice(MIG_ONDUTY, '-- ---- 1. the third stage', 'GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) TO service_role;'),
  slice(MIG_ONDUTY, '-- ---- 6. deliver_in_app', 'GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_deliver_in_app('),
].join('\n')
// the migration under test, without its predecessor guard (the guard compares md5s of bodies this fixture loads from the same files)
const hold = slice(MIG_HOLD, 'ALTER TABLE public.doc201_licence_notice_members DROP CONSTRAINT doc201_lcnm_dropped_chk;',
  'GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_release(')
const assemble = (holdText) => `${posting}\n${notices}\n${onduty}\n${holdText}`
const payload = assemble(hold)

// Each control edits ONE function of the migration text (inFn throws when the function or the text is absent: a control can never go vacuous).
const ENQ = 'doc201_licence_notice_enqueue'
const ROW_LOCK = /  IF NOT v_manual THEN\n    PERFORM 1 FROM public\.doc201_licence_notice_outbox o\n     WHERE o\.stage = 'expired_on_duty' AND o\.batch_day < p_today AND o\.state IN \('pending', 'sending'\)\n     ORDER BY o\.id\n       FOR UPDATE;\n  END IF;\n/
const LATE_LOCK = `  IF NOT v_manual THEN
    PERFORM 1 FROM public.doc201_licence_notice_outbox o
     WHERE o.stage = 'expired_on_duty' AND o.batch_day < p_today AND o.state IN ('pending', 'sending')
     ORDER BY o.id
       FOR UPDATE;
  END IF;
`
const RETIRE_ANCHOR = "  -- issue 2538: an older day's still-pending on-duty row"
const noLock = inFn(hold, ENQ, ROW_LOCK, '  -- (control) row lock removed\n', 'the cron row lock')
const skipLockedLock = inFn(hold, ENQ, '     ORDER BY o.id\n       FOR UPDATE;\n  END IF;', '     ORDER BY o.id\n       FOR UPDATE SKIP LOCKED;\n  END IF;', 'the cron row lock')
const lateLock = inFn(noLock, ENQ, RETIRE_ANCHOR, `${LATE_LOCK}${RETIRE_ANCHOR}`, 'the retire loop anchor')
const claimUnlocked = inFn(hold, 'doc201_licence_notice_claim',
  /  PERFORM 1 FROM public\.doc201_licence_notice_outbox t\n   WHERE t\.state = 'sending'[^;]*?\n   ORDER BY t\.id\n     FOR UPDATE;\n/, '  -- (control) ordered lock removed\n', 'claim\'s ordered cleanup lock')

const releaseUnlocked = inFn(hold, 'doc201_licence_notice_release',
  /  PERFORM 1 FROM public\.doc201_licence_notice_outbox n\n   WHERE n\.id = ANY \(p_ids\) AND n\.state = 'sending'\n   ORDER BY n\.id\n     FOR UPDATE;\n/, '  -- (control) ordered lock removed\n', 'release\'s ordered lock')

const U_S = id(7001), U_HR = id(7002)
const DA = id(7101)
const SUP = id(7201), P = id(7202)

// The world: detachment A with one supervisor (account U_S, licence valid) and one on-duty guard P with an expired licence and no account of its own.
// A cron enqueue creates exactly the supervisor's two on-duty rows (in_app, email).
const fixture = `${base.fixture}
ALTER TABLE public.employees ADD COLUMN employee_type text NOT NULL DEFAULT 'guard', ADD COLUMN is_placeholder boolean NOT NULL DEFAULT false;
ALTER TABLE public.doc201_renewal_submissions ADD COLUMN old_expiry date, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE FUNCTION fx.ch() RETURNS jsonb LANGUAGE sql IMMUTABLE AS
  $f$ SELECT '{"guard":{"expiring":["in_app","email"],"expired":["in_app","email"],"expired_on_duty":[]},
               "supervisor":{"expiring":["in_app","email"],"expired":["in_app","email"],"expired_on_duty":["in_app","email"]},
               "hr":{"expiring":["in_app","email"],"expired":["in_app","email"],"expired_on_duty":["in_app","email"]}}'::jsonb $f$;
CREATE FUNCTION fx.seed_od() RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.detachments VALUES ('${DA}', 'A');
  INSERT INTO public.profiles (id, email, full_name, roles) VALUES ('${U_S}', 'sup@race.invalid', 'Sup', '{supervisor}'), ('${U_HR}', 'hr@race.invalid', 'HR', '{super_admin}');
  INSERT INTO public.employees (id, user_id, detachment_id, full_name, guard_code, license_expiry_date, license_generation) VALUES
    ('${SUP}', '${U_S}', '${DA}', 'Supervisor', 'S-1', fx.today() + 365, gen_random_uuid()),
    ('${P}', NULL, '${DA}', 'Guard P', 'G-P', fx.today() - 10, gen_random_uuid());
  INSERT INTO public.detachment_supervisors VALUES ('${DA}', '${SUP}');
  INSERT INTO public.document_types (key) VALUES ('security_license');
END $f$;
-- the cron enqueue of the previous PHT day, and of today
CREATE FUNCTION fx.day1() RETURNS jsonb LANGUAGE plpgsql AS $f$ BEGIN RETURN public.doc201_licence_notice_enqueue(fx.today() - 1, fx.ch()); END $f$;
CREATE FUNCTION fx.day2() RETURNS jsonb LANGUAGE plpgsql AS $f$ BEGIN RETURN public.doc201_licence_notice_enqueue(fx.today(), fx.ch()); END $f$;
-- Arms B and C only: park claim's lease_expired cleanup / release while it holds the lock of the HIGHER-id row (a BEFORE ROW trigger fires with that row's lock held)
-- until race_s2 (the cron enqueue) is blocked on a lock. Always sleeps once first, so race_s2 can wait for "race_s1 is parked here". The lower-id
-- row is not parked on: once the deadlock victim is gone nobody is blocked any more.
CREATE FUNCTION fx.hold_cleanup() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  IF OLD.id <> (SELECT max(o.id) FROM public.doc201_licence_notice_outbox o) THEN RETURN NEW; END IF;
  FOR i IN 1..200 LOOP
    PERFORM pg_sleep(0.1);
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock') THEN RETURN NEW; END IF;
  END LOOP;
  RAISE EXCEPTION 'race did not happen: race_s2 (the cron enqueue) never blocked behind the claim cleanup / release';
END $f$;
`

const OUTBOX = 'public.doc201_licence_notice_outbox'
const wait = (cond, what) => `SELECT fx.wait_for($w$${cond}$w$, '${what}');`
const waitBlockedOrDone = (app, marker) => wait(`EXISTS (SELECT 1 FROM public.race_results WHERE session = '${marker}') OR EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = '${app}' AND a.wait_event_type = 'Lock')`, `${app} neither blocked nor finished`)
// race_s1 is parked in a bounded wait whose text names the marker (its statement is already executed and uncommitted)
const waitS1Parked = (marker) => wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep' AND a.query LIKE '%${marker}%')`, `race_s1 never parked at ${marker}`)

// ---- A: the claim renews a frozen older-day row's lease while the cron enqueue judges the person ----------------------------------------------
// Day 1 made the supervisor's two rows; the in-app one is suppressed (out of the way), the email one is frozen (email_payload) and `sending` with a
// lease that expired 20 minutes ago: hist (the person's holding rows) would read it as "not delivering any more" if it ran before the claim commits.
const injectA = `SELECT fx.seed_od(); SELECT fx.day1();
UPDATE ${OUTBOX} SET state = 'suppressed', suppressed_reason = 'registry_off', updated_at = now() WHERE channel = 'in_app';
UPDATE ${OUTBOX} SET state = 'sending', claimed_at = now() - interval '20 minutes', claim_token = gen_random_uuid(), attempts = 1,
  email_payload = '{"to":"sup@race.invalid"}', payload_version = 1, updated_at = now() WHERE channel = 'email';`
const raceA = {
  s1: `BEGIN;
SELECT fx.rec('s1', (SELECT COALESCE(jsonb_agg(c.id), '[]'::jsonb) FROM public.doc201_licence_notice_claim(500) c));
${waitBlockedOrDone('race_s2', 's2')}
COMMIT;`,
  s2: `${wait(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep' AND a.query LIKE '%race_s2 neither blocked%')`, 'race_s1 never claimed the frozen row')}
SELECT fx.rec('s2', fx.day2());`,
}
const checkA = `
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE stage = 'expired_on_duty' AND batch_day = fx.today()) = 0`, 'race A: a day-2 on-duty row was queued although a worker renewed the lease of the frozen row of the person (double email)')}
${assert(`jsonb_array_length(fx.res('s1')) = 1`, 'race A: the claim must have taken the one frozen email row')}
${assert(`(fx.res('s2') ->> 'rows')::int = 0`, 'race A: the cron enqueue must create nothing for a person a worker is delivering')}
${assert(`(SELECT state = 'sending' AND claimed_at > now() - interval '5 minutes' AND attempts = 2 FROM ${OUTBOX} WHERE channel = 'email')`, 'race A: the renewed row must stay sending (not superseded)')}`

// ---- B: lock order of the claim cleanup and the cron enqueue ---------------------------------------------------------------------------------
// Both day-1 rows become third-attempt `sending` rows with an expired lease. The second UPDATE moves the LOWER id's tuple behind the other one, so a
// sequential scan (index and bitmap scans are off in race_s1) visits the HIGHER id first: heap order is the reverse of id order.
const injectB = `SELECT fx.seed_od(); SELECT fx.day1();
-- (the outbox table exists only after the payload, so the trigger is created here, not in the fixture)
CREATE TRIGGER trg_hold_cleanup BEFORE UPDATE ON ${OUTBOX} FOR EACH ROW
  WHEN (OLD.state = 'sending' AND NEW.last_error_code = 'lease_expired') EXECUTE FUNCTION fx.hold_cleanup();
UPDATE ${OUTBOX} SET state = 'sending', claimed_at = now() - interval '20 minutes', claim_token = gen_random_uuid(), attempts = 3, updated_at = now()
 WHERE id = (SELECT max(id) FROM ${OUTBOX});
UPDATE ${OUTBOX} SET state = 'sending', claimed_at = now() - interval '20 minutes', claim_token = gen_random_uuid(), attempts = 3, updated_at = now()
 WHERE id = (SELECT min(id) FROM ${OUTBOX});
${assert(`(SELECT count(*) FROM ${OUTBOX}) = 2`, 'race B setup: the day-1 enqueue must create the two on-duty rows of the supervisor')}
${assert(`(SELECT ctid FROM ${OUTBOX} WHERE id = (SELECT max(id) FROM ${OUTBOX})) < (SELECT ctid FROM ${OUTBOX} WHERE id = (SELECT min(id) FROM ${OUTBOX}))`, 'race B setup: heap order must be the reverse of id order')}`
const raceB = {
  s1: `SET enable_indexscan = off; SET enable_bitmapscan = off;
SELECT fx.rec('s1_claim', (SELECT COALESCE(jsonb_agg(c.id), '[]'::jsonb) FROM public.doc201_licence_notice_claim(500) c));`,
  s2: `${waitS1Parked('s1_claim')}
SELECT fx.rec('s2', fx.day2());`,
}
const checkB = `
${assert(`fx.res('s1_claim') IS NOT NULL AND fx.res('s2') IS NOT NULL`, 'race B: the claim cleanup and the cron enqueue must both complete')}
${assert(`(SELECT count(*) FROM ${OUTBOX} WHERE batch_day < fx.today() AND state = 'sending') = 0`, 'race B: no older-day row may be left sending (failed lease_expired or superseded)')}`

// ---- C: lock order of release and the cron enqueue ---------------------------------------------------------------------------------------------
// Both day-1 rows become `sending` rows with a live lease and a claim token (what a worker that was handed them holds); the second UPDATE moves the LOWER
// id's tuple behind the other one, as in B. release gets the ids in descending order, so a plain UPDATE ... FROM unnest() (nested loop over the arrays,
// or a hash join scanning the heap) starts at the higher id; merge joins are off in race_s1 (a merge join sorts by id and would hide the missing lock).
const injectC = `SELECT fx.seed_od(); SELECT fx.day1();
CREATE TRIGGER trg_hold_release BEFORE UPDATE ON ${OUTBOX} FOR EACH ROW
  WHEN (OLD.state = 'sending' AND NEW.state = 'pending') EXECUTE FUNCTION fx.hold_cleanup();
UPDATE ${OUTBOX} SET state = 'sending', claimed_at = now() - interval '1 minute', claim_token = gen_random_uuid(), attempts = 1, updated_at = now()
 WHERE id = (SELECT max(id) FROM ${OUTBOX});
UPDATE ${OUTBOX} SET state = 'sending', claimed_at = now() - interval '1 minute', claim_token = gen_random_uuid(), attempts = 1, updated_at = now()
 WHERE id = (SELECT min(id) FROM ${OUTBOX});
${assert(`(SELECT count(*) FROM ${OUTBOX}) = 2`, 'race C setup: the day-1 enqueue must create the two on-duty rows of the supervisor')}
${assert(`(SELECT ctid FROM ${OUTBOX} WHERE id = (SELECT max(id) FROM ${OUTBOX})) < (SELECT ctid FROM ${OUTBOX} WHERE id = (SELECT min(id) FROM ${OUTBOX}))`, 'race C setup: heap order must be the reverse of id order')}`
const raceC = {
  s1: `SET enable_mergejoin = off;
SELECT fx.rec('s1_release', to_jsonb(public.doc201_licence_notice_release((SELECT array_agg(o.id ORDER BY o.id DESC) FROM ${OUTBOX} o), (SELECT array_agg(o.claim_token ORDER BY o.id DESC) FROM ${OUTBOX} o))));`,
  s2: `${waitS1Parked('s1_release')}
SELECT fx.rec('s2', fx.day2());`,
}
const checkC = `
${assert(`fx.res('s1_release') IS NOT NULL AND fx.res('s2') IS NOT NULL`, 'race C: release and the cron enqueue must both complete')}
${assert(`(fx.res('s1_release') #>> '{}')::int = 2`, 'race C: release must have given both rows back')}`

export default {
  image: base.image,
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the real payload loads; the day-1 cron enqueue creates the supervisor\'s two on-duty rows (in_app, email)',
      inject: 'SELECT fx.seed_od(); SELECT fx.day1();',
      check: assert(`(SELECT count(*) FROM ${OUTBOX} WHERE stage = 'expired_on_duty' AND recipient_role = 'supervisor' AND batch_day = fx.today() - 1) = 2`, 'smoke: two on-duty supervisor rows'),
      expect: 'pass' },

    { name: 'A. RACE: a claim renews the lease of a frozen older-day on-duty row (uncommitted) -> the cron enqueue blocks on the row, then holds the person: no day-2 row',
      inject: injectA, race: raceA, check: checkA, expect: 'pass' },
    { name: 'A1. RACE CONTROL: the cron row lock removed -> the enqueue reads the expired lease and queues a day-2 row (double email)',
      payload: assemble(noLock), inject: injectA, race: raceA, check: checkA, expectError: 'race A: a day-2 on-duty row was queued' },
    { name: 'A2. RACE CONTROL: the cron row lock made SKIP LOCKED -> the enqueue does not wait and queues a day-2 row',
      payload: assemble(skipLockedLock), inject: injectA, race: raceA, check: checkA, expectError: 'race A: a day-2 on-duty row was queued' },
    { name: 'A3. RACE CONTROL: the cron row lock moved below the history read -> the day-2 row is already queued when it waits',
      payload: assemble(lateLock), inject: injectA, race: raceA, check: checkA, expectError: 'race A: a day-2 on-duty row was queued' },

    { name: 'B. RACE: claim\'s lease_expired cleanup vs the cron enqueue over two expired third-attempt on-duty rows (heap order reversed) -> both complete, no deadlock',
      inject: injectB, race: raceB, check: checkB, expect: 'pass' },
    { name: 'B1. RACE CONTROL: claim\'s ordered lock removed (pre-fix cleanup) -> the claim and the enqueue lock the two rows in opposite orders: deadlock detected',
      payload: assemble(claimUnlocked), inject: injectB, race: raceB, check: checkB, expectError: 'deadlock detected', alsoExpect: ['race B:'] },

    { name: 'C. RACE: release (ids descending) vs the cron enqueue over two sending on-duty rows (heap order reversed) -> both complete, no deadlock',
      inject: injectC, race: raceC, check: checkC, expect: 'pass' },
    { name: 'C1. RACE CONTROL: release\'s ordered lock removed (pre-fix UPDATE ... FROM unnest()) -> release and the enqueue lock the two rows in opposite orders: deadlock detected',
      payload: assemble(releaseUnlocked), inject: injectC, race: raceC, check: checkC, expectError: 'deadlock detected', alsoExpect: ['race C:'] },
  ],
}
