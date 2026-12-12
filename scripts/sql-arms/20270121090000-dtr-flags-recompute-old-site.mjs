// scripts/sql-arms/20270121090000-dtr-flags-recompute-old-site.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3014 R1-B1: the CROSS-SESSION proof for supabase/migrations/20270121090000_dtr_flags_recompute_old_site.sql. The single-session behaviour (the old site's flags are recomputed when a cell
// moves) is supabase/tests/guard_soundoff_locked_writes.test.sql; this spec holds what one session cannot show.
// THE WORLD is a mini-schema: dtr_entries, the flag trigger, authorized_guards_on_date as a stand-in (site A authorizes 2 guards, site B nothing) and the LIVE bodies of trg_recompute_dtr_flags (018) and
// recompute_dtr_flags (20260924150000), cut verbatim out of their migrations, so the migration's md5 pre-check runs for real. The payload is the migration from its pre-check to its postconditions.
// SCENARIO: site A authorizes two; guards X and Y are present at A on one date (no flag). s1 MOVES X to site B (its trigger recomputes both sites) and keeps its transaction open. s2 INSERTS a present guard N at A:
// it must wait for s1, and when s1 commits A holds exactly Y and N = 2 present of 2 authorized: NO duplicate flag.
//   RACE            s2 locks the cells BEFORE it counts: it waits on s1, then counts a fresh snapshot (X gone) -> Y and N carry no flag.
//   RACE CONTROL    (the one added lock statement removed, everything else of the migration kept): s2 counts X as still at A (3 of 2), waits in its UPDATE, and after s1 commits stamps the stale verdict on Y and N:
//                   both are flagged duplicate_soundoff although only two guards are at A. This is the bug R1-B1 named.
// R2-B1 (PHANTOM): an EMPTY site C authorizing one guard; s1 and s2 each INSERT one present guard there and overlap. Row locks cannot serialize two rows that do not exist yet, so the pre-R2 recompute counts one row in each
//   session and neither flags (CONTROL: the advisory lock removed, the row lock kept: both guards unflagged although 2 are present of 1). The fix serializes on a site-date advisory lock: s2 waits for s1, then counts both and flags both.
// R2-B2 (KEY SHARE): s1 inserts a cover-up review (a foreign key to a cell Y, which holds KEY SHARE on Y) and stays open; s2 edits cell X of the same site-date, whose trigger recomputes it. With FOR UPDATE on the cells s2 waits
//   for s1 (CONTROL: it hits its lock_timeout, 'blocked'); with FOR NO KEY UPDATE, which the recompute's own UPDATE always took, it does not wait ('ok').
// R3-B1 (DATESTYLE): the phantom again with s1 on DateStyle 'ISO, MDY' and s2 on 'SQL, DMY' (p_work_date::text differs: '2026-03-17' vs '17/03/2026'): the fix's key is built with to_char and both guards are flagged
//   (CONTROL: the key built from ::text: two keys, no serialization, neither flagged).
// R4-B1 (TIMEZONE): the phantom again on 2011-12-30 (Pacific/Apia skipped that whole day) with s1 on TimeZone UTC and s2 on Pacific/Apia: to_char(date, text) resolves to to_char(timestamptz, text), so a key built from it reads
//   '2011-12-30' in one session and '2011-12-31' in the other; the fix casts the date to timestamp first (CONTROL: the key as round 3 built it: two keys, no serialization, neither flagged).
// R3-B2 (ISOLATION): a REPEATABLE READ transaction that inserts a present cell is refused (dtr_flags_isolation) instead of counting on its old snapshot; a READ COMMITTED one works and is flagged.
// Nothing is timed by sleeping: every wait is "until blocked", bounded; a race that did not happen fails the arm.
import fs from 'node:fs'
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270121090000_dtr_flags_recompute_old_site.sql'
const MIG_018 = 'supabase/migrations/018_dtr_flag_computation.sql'
const MIG_AG = 'supabase/migrations/20260924150000_authorized_guards_effective.sql'
const LIVE_TRG = slice(MIG_018, 'CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()', '$$;')
const LIVE_REC = slice(MIG_AG, 'CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(', '$function$;')
const PAYLOAD = slice(MIG, 'do $pre$', '$post$;')
// the control: the migration's restated functions with ONLY the added row-lock statement removed (a missing statement throws: never a silent no-op)
const RESTATED = slice(MIG, '-- BEGIN DTR FLAGS RESTATED', '-- END DTR FLAGS RESTATED')
const LOCK = /^[ \t]*PERFORM 1 FROM public\.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE;/m
const ADV = /^[ \t]*PERFORM pg_advisory_xact_lock\(hashtextextended\('dtr_flags:' \|\| p_detachment_id::text \|\| ':' \|\| [^;]*, 0\)\);/m
if (RESTATED.search(LOCK) < 0) throw new Error('control: the row-lock statement was not found in the restated recompute_dtr_flags')
if (RESTATED.search(ADV) < 0) throw new Error('control: the advisory-lock statement was not found in the restated recompute_dtr_flags')
// R1-B1's control is the pre-R1 recompute: BOTH locks removed (the advisory lock alone would also keep s2 from counting early)
const NO_LOCK = RESTATED.replace(ADV, () => '  -- advisory lock removed for the control arm').replace(LOCK, () => '  -- lock removed for the control arm')
// R2-B1's control: round 1's recompute (row lock, no advisory lock)
const NO_ADV = RESTATED.replace(ADV, () => '  -- advisory lock removed for the control arm')
// R3-B1's control: the advisory key as round 2 built it, with the date cast to text (follows the session's DateStyle)
const TEXT_KEY = RESTATED.replace(ADV, () => "  PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || p_work_date::text, 0));")
// R4-B1's control: the advisory key as round 3 built it, to_char over the bare date (resolves to the timestamptz overload: follows the session's TimeZone)
const TZ_KEY = RESTATED.replace(ADV, () => "  PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || to_char(p_work_date, 'YYYY-MM-DD'), 0));")
// R2-B2's control: the row lock as round 1 had it (FOR UPDATE)
const FOR_UPDATE = RESTATED.replace(LOCK, (m) => m.replace('FOR NO KEY UPDATE;', 'FOR UPDATE;'))
if (FOR_UPDATE === RESTATED) throw new Error('control: the FOR UPDATE variant is a no-op')

// the documented ROLLBACK, executable: the commented block of the migration with its "--   " prefix stripped (a blank line is a bare "--")
const MIG_LINES = fs.readFileSync(MIG, 'utf8').split('\n')
const ROLLBACK = MIG_LINES.slice(MIG_LINES.indexOf('--   begin;') + 1, MIG_LINES.indexOf('--   commit;')).map((l) => (l === '--' ? '' : l.replace(/^--   /, ''))).join('\n')
if (!ROLLBACK.includes('CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(')) throw new Error('rollback block not found in the migration')

const A = id(101), B = id(102), C = id(103)
const X = id(201), Y = id(202), N = id(203), P1 = id(204), P2 = id(205)
const DAY = '2026-03-17'

const fixture = `
CREATE TABLE public.dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL, detachment_id uuid, work_date date, status text,
  time_in timestamptz, time_out timestamptz, hours_rendered numeric, hours_worked numeric,
  is_extension boolean DEFAULT false, is_undertime boolean DEFAULT false, flag_type text);
CREATE TABLE public.race_results (session text, outcome text);
-- the foreign-key child of a cell (sa_coverup_reviews.dtr_entry_id, dtr_confirmation_audit.dtr_entry_id): its insert takes KEY SHARE on the parent cell
CREATE TABLE public.sa_coverup_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dtr_entry_id uuid NOT NULL REFERENCES public.dtr_entries(id));
-- the stand-in for the IDOF-derived headcount: site A authorizes two guards, site C one (and starts EMPTY), site B none (never judged)
CREATE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date) RETURNS integer LANGUAGE sql STABLE AS $f$
  SELECT CASE WHEN p_detachment_id = '${A}' THEN 2 WHEN p_detachment_id = '${C}' THEN 1 END $f$;
${LIVE_REC}
${LIVE_TRG}
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() TO service_role;
CREATE TRIGGER trg_dtr_recompute_flags AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered, status, is_extension, detachment_id
  ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_dtr_flags();
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES
  ('${X}', '${id(301)}', '${A}', '${DAY}', 'present'), ('${Y}', '${id(302)}', '${A}', '${DAY}', 'present');
`

// s1 holds its transaction open until s2 is seen BLOCKED on it
const WAIT_BLOCKED = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
const S1 = `BEGIN;
  UPDATE public.dtr_entries SET detachment_id = '${B}' WHERE id = '${X}';
  ${WAIT_BLOCKED}
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'moved');`
// s2 starts once s1's move AND its recompute of the old site are done (Y is locked by it: the control's UPDATE and the fix's FOR UPDATE both stamp xmax), so s2 can only wait, never cross s1 into a deadlock
const S2_GATE = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM public.dtr_entries WHERE id = '${Y}' AND xmax::text <> '0') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never recomputed the old site'; END $g$;`
const S2 = `${S2_GATE}
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${N}', '${id(303)}', '${A}', '${DAY}', 'present');
INSERT INTO public.race_results VALUES ('s2', 'inserted');`

const flag = (rowId) => `(SELECT flag_type FROM public.dtr_entries WHERE id = '${rowId}')`
const settled = `${assert(`(SELECT count(*) FROM public.race_results) = 2`, 'race: both sessions must have finished')}
  ${assert(`(SELECT detachment_id FROM public.dtr_entries WHERE id = '${X}') = '${B}' AND (SELECT count(*) FROM public.dtr_entries WHERE detachment_id = '${A}' AND work_date = '${DAY}' AND status = 'present') = 2`, 'race: X must have moved to B and A must hold exactly Y and N')}`

// R2-B1 / R2-B2: s1 holds its transaction open until s2 has finished, or (orBlocked: the phantom arms, where s2 must wait for s1 to commit) until s2 is seen BLOCKED on it; s2 starts only when s1 is in its wait (the marker comment in the DO text). The key-share arms wait for s2 to FINISH: s2's own 2 s lock_timeout then decides 'ok' or 'blocked'.
const WAIT_S2_DONE_OR_BLOCKED = (orBlocked) => `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    ${orBlocked ? `IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN RETURN; END IF;` : ""}
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished';
END $w$;`
const S2_WAITS_FOR_S1_IN_WAIT = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`
// R2-B1: both sessions insert ONE present guard at the empty site C (authorizes 1)
const S1_PHANTOM = `BEGIN;
  INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${P1}', '${id(311)}', '${C}', '${DAY}', 'present');
  ${WAIT_S2_DONE_OR_BLOCKED(true)}
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'inserted');`
const S2_PHANTOM = `${S2_WAITS_FOR_S1_IN_WAIT}
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${P2}', '${id(312)}', '${C}', '${DAY}', 'present');
INSERT INTO public.race_results VALUES ('s2', 'inserted');`
const settledPhantom = `${assert(`(SELECT count(*) FROM public.race_results) = 2`, 'phantom: both sessions must have finished')}
  ${assert(`(SELECT count(*) FROM public.dtr_entries WHERE detachment_id = '${C}' AND work_date = '${DAY}' AND status = 'present') = 2`, 'phantom: C must hold exactly P1 and P2')}`
// R2-B2: s1 holds KEY SHARE on Y (a foreign-key insert); s2 edits X (its trigger recomputes the site-date) under a 2 s lock_timeout and records whether it waited
const S1_KEYSHARE = `BEGIN;
  INSERT INTO public.sa_coverup_reviews (dtr_entry_id) VALUES ('${Y}');
  ${WAIT_S2_DONE_OR_BLOCKED(false)}
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'reviewed');`
const S2_KEYSHARE = `${S2_WAITS_FOR_S1_IN_WAIT}
DO $e$ BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  UPDATE public.dtr_entries SET hours_worked = 8 WHERE id = '${X}';
  INSERT INTO public.race_results VALUES ('s2', 'ok');
EXCEPTION WHEN lock_not_available THEN
  INSERT INTO public.race_results VALUES ('s2', 'blocked');
END $e$;`
// R3-B1: the phantom of R2-B1 with the two sessions on DIFFERENT DateStyle settings (p_work_date::text is '2026-03-17' in one and '17/03/2026' in the other)
const DS = (style) => `SET datestyle = '${style}';\n`
// R4-B1: the phantom on a day one zone skipped entirely; s1 and s2 run in different TimeZones
const APIA_DAY = '2011-12-30'
const onApia = (s) => s.replaceAll(DAY, APIA_DAY)
const TZ = (zone) => `SET timezone = '${zone}';\n`
// R3-B2: a REPEATABLE READ transaction (snapshot taken first) writes a present cell: its trigger's recompute must refuse, not count on the old snapshot
const RR_WRITE = `BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM public.dtr_entries;
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${P1}', '${id(311)}', '${C}', '${DAY}', 'present');
COMMIT;`
const settledKeyShare = `${assert(`(SELECT count(*) FROM public.race_results) = 2 AND (SELECT count(*) FROM public.sa_coverup_reviews) = 1`, 'keyshare: both sessions must have finished and the review must be committed')}`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'RACE: s1 moves a cell away from A (uncommitted), s2 inserts a present guard at A -> s2 waits, then counts a fresh snapshot: A holds 2 present of 2 authorized, NO duplicate flag',
      race: { s1: S1, s2: S2 },
      check: `${settled}
        ${assert(`${flag(Y)} IS NULL AND ${flag(N)} IS NULL`, 'race: Y and N must carry no duplicate flag (2 present of 2 authorized)')}`,
      expect: 'pass',
    },
    {
      name: 'RACE CONTROL (both added locks removed, the pre-R1 recompute): s2 counted the uncommitted mover (3 of 2) and stamps duplicate_soundoff on both guards that are left at A (the R1-B1 bug)',
      payload: NO_LOCK,
      race: { s1: S1, s2: S2 },
      check: `${settled}
        ${assert(`${flag(Y)} = 'duplicate_soundoff' AND ${flag(N)} = 'duplicate_soundoff'`, 'control: the stale duplicate verdict must have landed on Y and N (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM (R2-B1): two sessions each insert one present guard at an EMPTY site that authorizes 1 -> s2 waits for s1, then counts both: BOTH are flagged duplicate_soundoff',
      race: { s1: S1_PHANTOM, s2: S2_PHANTOM },
      check: `${settledPhantom}
        ${assert(`${flag(P1)} = 'duplicate_soundoff' AND ${flag(P2)} = 'duplicate_soundoff'`, 'phantom: both guards must be flagged (2 present of 1 authorized)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM CONTROL (the site-date advisory lock removed, the row lock kept): each session counts only its own row, so two present guards at a one-guard site carry NO flag (the R2-B1 bug)',
      payload: NO_ADV,
      race: { s1: S1_PHANTOM, s2: S2_PHANTOM },
      check: `${settledPhantom}
        ${assert(`${flag(P1)} IS NULL AND ${flag(P2)} IS NULL`, 'control: the missed duplicate must have happened (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM, DIFFERENT DateStyle (R3-B1): s1 on ISO, MDY and s2 on SQL, DMY still serialize on the one site-date: BOTH are flagged duplicate_soundoff',
      race: { s1: `${DS('ISO, MDY')}${S1_PHANTOM}`, s2: `${DS('SQL, DMY')}${S2_PHANTOM}` },
      check: `${settledPhantom}
        ${assert(`${flag(P1)} = 'duplicate_soundoff' AND ${flag(P2)} = 'duplicate_soundoff'`, 'datestyle: both guards must be flagged (2 present of 1 authorized)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM, DIFFERENT DateStyle CONTROL (the key built from p_work_date::text, as in round 2): the two sessions take different advisory keys, so two present guards at a one-guard site carry NO flag (the R3-B1 bug)',
      payload: TEXT_KEY,
      race: { s1: `${DS('ISO, MDY')}${S1_PHANTOM}`, s2: `${DS('SQL, DMY')}${S2_PHANTOM}` },
      check: `${settledPhantom}
        ${assert(`${flag(P1)} IS NULL AND ${flag(P2)} IS NULL`, 'control: the missed duplicate must have happened (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM, DIFFERENT TimeZone (R4-B1): s1 on UTC and s2 on Pacific/Apia, on 2011-12-30 (a day Apia skipped), still serialize on the one site-date: BOTH are flagged duplicate_soundoff',
      race: { s1: onApia(`${TZ('UTC')}${S1_PHANTOM}`), s2: onApia(`${TZ('Pacific/Apia')}${S2_PHANTOM}`) },
      check: `${onApia(settledPhantom)}
        ${assert(`${flag(P1)} = 'duplicate_soundoff' AND ${flag(P2)} = 'duplicate_soundoff'`, 'timezone: both guards must be flagged (2 present of 1 authorized)')}`,
      expect: 'pass',
    },
    {
      name: 'PHANTOM, DIFFERENT TimeZone CONTROL (the key built from to_char over the bare date, as in round 3): the two sessions take different advisory keys, so two present guards at a one-guard site carry NO flag (the R4-B1 bug)',
      payload: TZ_KEY,
      race: { s1: onApia(`${TZ('UTC')}${S1_PHANTOM}`), s2: onApia(`${TZ('Pacific/Apia')}${S2_PHANTOM}`) },
      check: `${onApia(settledPhantom)}
        ${assert(`${flag(P1)} IS NULL AND ${flag(P2)} IS NULL`, 'control: the missed duplicate must have happened (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'a REPEATABLE READ writer is refused (R3-B2): its recompute cannot see what another recompute committed during the lock wait, so it raises instead of counting on the old snapshot',
      inject: RR_WRITE,
      expectError: 'dtr_flags_isolation',
    },
    {
      name: 'a READ COMMITTED writer still works and is flagged (R3-B2 allow side)',
      inject: `BEGIN ISOLATION LEVEL READ COMMITTED;
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${P1}', '${id(311)}', '${C}', '${DAY}', 'present'), ('${P2}', '${id(312)}', '${C}', '${DAY}', 'present');
COMMIT;`,
      check: `${assert(`${flag(P1)} = 'duplicate_soundoff' AND ${flag(P2)} = 'duplicate_soundoff'`, 'read committed: both guards at the one-guard site must be flagged')}`,
      expect: 'pass',
    },
    {
      name: 'KEY SHARE (R2-B2): a session holding a foreign-key KEY SHARE on a cell (an uncommitted cover-up review) does NOT block another session\'s DTR edit and its recompute',
      race: { s1: S1_KEYSHARE, s2: S2_KEYSHARE },
      check: `${settledKeyShare}
        ${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'keyshare: the recompute must not have waited on the foreign-key KEY SHARE')}`,
      expect: 'pass',
    },
    {
      name: 'KEY SHARE CONTROL (the cells locked FOR UPDATE, as in round 1): the recompute waits on the foreign-key KEY SHARE and hits its lock_timeout (the R2-B2 bug)',
      payload: FOR_UPDATE,
      race: { s1: S1_KEYSHARE, s2: S2_KEYSHARE },
      check: `${settledKeyShare}
        ${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'blocked'`, 'control: the recompute must have waited on the KEY SHARE (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'a re-apply of the migration over its own bodies is accepted',
      setup: PAYLOAD,
      payload: PAYLOAD,
      check: `${assert(`(SELECT count(*) FROM pg_proc WHERE proname IN ('trg_recompute_dtr_flags', 'recompute_dtr_flags')) = 2`, 'both functions must exist after the re-apply')}`,
      expect: 'pass',
    },
    {
      name: 'the documented ROLLBACK restores both live bodies byte for byte (their md5s), and the migration can then be applied again (R1-B4)',
      setup: `${PAYLOAD}
${ROLLBACK}
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'trg_recompute_dtr_flags') = 'c189200c9c2311487220f49d80ce1615' AND (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'recompute_dtr_flags') = '983f5fb33b2a24442c9aad6ab57cb59a'`, 'rollback: the live bodies must be restored byte for byte')}`,
      payload: PAYLOAD,
      check: `${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'recompute_dtr_flags') = 'd21079ceacff3c86a6e47345e19391ac'`, 'the re-apply after the rollback must install the new body')}`,
      expect: 'pass',
    },
    {
      name: 'a trigger body that keeps the old-site call but differs from this file\'s body is refused (exact md5, R1-B3), nothing is overwritten',
      setup: `${PAYLOAD}
CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN
  IF NEW.guard_id IS NULL THEN RETURN NEW; END IF;
  PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
  IF TG_OP = 'UPDATE' AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN PERFORM public.recompute_dtr_flags(OLD.detachment_id, OLD.work_date); END IF;
  RETURN NEW;
END;
$f$;`,
      payload: PAYLOAD,
      expectError: 'dtr_flags_old_site: trg_recompute_dtr_flags is missing, overloaded or not the body this migration was written against',
    },
  ],
}
