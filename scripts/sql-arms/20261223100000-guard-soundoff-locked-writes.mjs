// scripts/sql-arms/20261223100000-guard-soundoff-locked-writes.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #2355 (plan Revisions 1-3, F5): the CROSS-SESSION proofs for supabase/migrations/20261223100000_guard_soundoff_locked_writes.sql. The functional proofs
// (statuses, per-right patch keys, microsecond window, grants) are supabase/tests/guard_soundoff_locked_writes.test.sql; this spec holds what one session cannot show.
// THE WORLD is a mini-schema (guard_soundoffs, dtr_entries, profiles, detachments, payroll_periods) carrying the REAL soundoff_work_date and has_admin_tier_role
// (cut out of their migrations) and the payload = the migration's LOCKED WRITES + DUPLICATES RESTATED + BACKSTOP RESTATED sections (cut by markers) plus the backstop
// trigger. The DTR re-derive is MODELLED by arm_rederive(guard): it recomputes every cell's time_out from the live Ends through the real soundoff_work_date (the
// real trigger chain needs ~15 more tables); a "follow-up re-derive" after both sessions committed shows which cell the combined effect changed.
// SCENARIO (#2355): guard G, Start 14 Mar (period 1-15 Mar CLOSED), Starts 17 and 18 Mar, End 18 Mar evening. Deleting either 17th or 18th Start alone re-anchors
// the End onto an OPEN day; deleting both anchors it onto the CLOSED 14-Mar Start. Every session judges the full snapshot BEFORE the other commits.
//   a  delete || delete        locked: s2 WAITS on pg_locks advisory, then returns conflict; the 17-Mar Start is live, the End still anchors to an open day, a re-derive leaves the
//                              14-Mar cell alone.   CONTROL (lock line removed from the trash RPC): both ok, the End anchors to 14-Mar, a re-derive changes the closed cell.
//   b  delete || type change   s1 trashes the 18-Mar Start, s2 (admin tier) turns the 17-Mar Start into an End. Same shape; the control ends with an End anchored to 14-Mar.
//   c  duplicates || trash     s1 = soundoff_delete_duplicate_copy of a copy, s2 = trash of a neighbouring Start whose snapshot holds that copy: locked -> conflict;
//                              CONTROL (lock line removed from the duplicates function): s2 is not gated by an advisory lock and commits on the stale snapshot.
//   d  End insert || delete    s1 trashes the 17-Mar Start, s2 = a staff-filed End INSERT (session role) that anchors to it: locked -> the End is refused (it now anchors to the
//                              closed 14-Mar Start); CONTROL (lock line removed from the backstop): the End is inserted and anchors to 14-Mar.
// Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
import fs from 'node:fs'
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

// kit.inFn matches an upper-case 'CREATE OR REPLACE FUNCTION' head; this migration writes it lower-case. Same contract: the text must exist inside THAT function only (else throw).
const inFn = (source, name, from, to, label) => {
  const i = source.toLowerCase().indexOf(`create or replace function public.${name}(`)
  if (i < 0) throw new Error(`control ${label}: function ${name} not found`)
  const close = source.indexOf('\n$' + '$;', i)
  if (close < 0) throw new Error(`control ${label}: closing of ${name} not found`)
  const body = source.slice(i, close)
  if (body.search(from) < 0) throw new Error(`control ${label}: text not found in ${name}`)
  return source.slice(0, i) + body.replace(from, () => to) + source.slice(close)
}

const MIG = 'supabase/migrations/20261223100000_guard_soundoff_locked_writes.sql'
const MIG_TIER = 'supabase/migrations/20261012200000_admin_tier_helpers.sql'
const MIG_WD = 'supabase/migrations/20260702190000_guard_soundoffs_soft_delete.sql'
const PAYLOAD = `${slice(MIG, '-- BEGIN LOCKED WRITES', '-- END BACKSTOP RESTATED')}
CREATE TRIGGER guard_soundoffs_period_backstop_trg BEFORE INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.guard_soundoffs_period_backstop();`
const WORK_DATE = slice(MIG_WD, 'CREATE OR REPLACE FUNCTION public.soundoff_work_date(', '$function$;')
const TIER = slice(MIG_TIER, 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role', 'GRANT EXECUTE ON FUNCTION public.has_admin_tier_role')

// controls: ONE advisory-lock line removed from ONE function (inFn throws when the text is missing: never a silent no-op)
const LOCK = /^[ \t]*perform pg_advisory_xact_lock\(hashtextextended\('guard_soundoff_guard:'[^;]*;/m
const REMOVED = '-- lock removed for the control arm'
const noLockTrash = inFn(PAYLOAD, 'trash_guard_soundoff_locked', LOCK, REMOVED, 'noLockTrash')
const noLockEdit = inFn(PAYLOAD, 'edit_guard_soundoff_locked', LOCK, REMOVED, 'noLockEdit')
const noLockBoth = inFn(noLockTrash, 'edit_guard_soundoff_locked', LOCK, REMOVED, 'noLockBoth')
const noLockCopy = inFn(PAYLOAD, 'soundoff_delete_duplicate_copy', LOCK, REMOVED, 'noLockCopy')
const noLockBackstop = inFn(PAYLOAD, 'guard_soundoffs_period_backstop', LOCK, REMOVED, 'noLockBackstop')

const ADMIN = 1, SA1 = 2, SA2 = 3
const D1 = id(501), BATCH = id(801)
const G1 = id(701), G2 = id(702), G3 = id(703)
const S = { S14: 14, S17: 17, S18: 18, E18: 19, C1: 31, C2: 32, S18B: 33, S14C: 41, S17C: 42 }

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $f$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active', roles text[], email text);
CREATE TABLE public.audit_log (actor_id uuid, actor_email text, actor_role text, action text, resource_type text, resource_id text, ip text, user_agent text, metadata jsonb);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, status text NOT NULL, start_date date NOT NULL, end_date date NOT NULL);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, batch_id uuid, status text NOT NULL DEFAULT 'operational', end_date date);
CREATE TABLE public.detachment_closures (detachment_id uuid, closed_from date, closed_to date);
-- the real served-day rule (20261121100000_historical_served_stores.sql), which the End-insert backstop calls (R1-B3)
CREATE FUNCTION public.detachment_served_on(p_id uuid, p_status text, p_end_date date, p_date date) RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT CASE WHEN p_status IN ('operational', 'single_post') THEN true
    WHEN p_status = 'terminated' THEN p_end_date IS NOT NULL AND p_date IS NOT NULL AND p_date <= p_end_date
      AND NOT EXISTS (SELECT 1 FROM public.detachment_closures c WHERE c.detachment_id = p_id AND p_date BETWEEN c.closed_from AND c.closed_to)
    ELSE false END $f$;
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, submitted_by uuid NOT NULL, detachment_id uuid, shift text,
  type text NOT NULL CHECK (type IN ('start', 'end', 'day_off')), submitted_at timestamptz NOT NULL DEFAULT now(), hours_rendered numeric(5,2),
  updated_at timestamptz, last_edited_by uuid, edit_reason_code text, edit_reason_detail text, deleted_at timestamptz, deleted_by uuid,
  filed_on_behalf boolean NOT NULL DEFAULT false);
CREATE TABLE public.dtr_entries (guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, time_in timestamptz, time_out timestamptz,
  confirmed_by uuid, confirmed_at timestamptz, PRIMARY KEY (guard_id, work_date));
CREATE TABLE public.race_results (session text, outcome text);
${TIER}
${WORK_DATE}
-- a staff session is an sa / supervisor; the admin tier is the real has_admin_tier_role on the profile's roles
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $f$ SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = auth.uid()), false) $f$;
-- MODEL of the DTR re-derive: every cell's time_out = the latest live End that the REAL soundoff_work_date anchors to that cell's date
CREATE FUNCTION public.arm_rederive(p_guard uuid) RETURNS void LANGUAGE sql AS $f$
  UPDATE public.dtr_entries c SET time_out = (SELECT max(e.submitted_at) FROM public.guard_soundoffs e
     WHERE e.guard_id = c.guard_id AND e.type = 'end' AND e.deleted_at IS NULL AND public.soundoff_work_date(e.guard_id, 'end', e.submitted_at) = c.work_date)
   WHERE c.guard_id = p_guard $f$;
-- what the app would send: the stored target row and the judged neighbourhood (same window rule as the pin; written out here independently of the payload)
CREATE FUNCTION public.arm_exp(p_id uuid) RETURNS jsonb LANGUAGE sql STABLE AS $f$
  SELECT jsonb_build_object('guard_id', guard_id, 'type', type, 'detachment_id', detachment_id,
    'submitted_at', to_char(submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'submitted_by', submitted_by, 'filed_on_behalf', filed_on_behalf)
  FROM public.guard_soundoffs WHERE id = p_id $f$;
CREATE FUNCTION public.arm_snap(p_id uuid) RETURNS jsonb LANGUAGE sql STABLE AS $f$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'type', s.type, 'detachment_id', s.detachment_id,
    'submitted_at', to_char(s.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))), '[]'::jsonb)
  FROM public.guard_soundoffs s, public.guard_soundoffs t
  WHERE t.id = p_id AND s.guard_id = t.guard_id AND s.deleted_at IS NULL AND s.type IN ('start', 'end')
    AND s.submitted_at BETWEEN t.submitted_at - interval '31 days' AND t.submitted_at + interval '2 days' $f$;

INSERT INTO public.profiles VALUES ('${id(ADMIN)}', 'active', '{admin}'), ('${id(SA1)}', 'active', '{sa}'), ('${id(SA2)}', 'active', '{sa}');
INSERT INTO public.payroll_periods (batch_id, status, start_date, end_date) VALUES ('${BATCH}', 'closed', '2026-03-01', '2026-03-15'), ('${BATCH}', 'open', '2026-03-16', '2026-03-31');
INSERT INTO public.detachments VALUES ('${D1}', '${BATCH}');
INSERT INTO public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) VALUES
  ('${id(S.S14)}', '${G1}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-14 08:00+08'),
  ('${id(S.S17)}', '${G1}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-17 08:00+08'),
  ('${id(S.S18)}', '${G1}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-18 08:00+08'),
  ('${id(S.E18)}', '${G1}', '${id(SA1)}', '${D1}', 'DS', 'end',   '2026-03-18 17:00+08'),
  ('${id(S.C1)}',  '${G2}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-17 08:00:00+08'),
  ('${id(S.C2)}',  '${G2}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-17 08:00:20+08'),
  ('${id(S.S18B)}','${G2}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-18 08:00+08'),
  ('${id(S.S14C)}','${G3}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-14 08:00+08'),
  ('${id(S.S17C)}','${G3}', '${id(SA1)}', '${D1}', 'DS', 'start', '2026-03-17 08:00+08');
INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, time_in, time_out) VALUES
  ('${G1}', '2026-03-14', '${D1}', '2026-03-14 08:00+08', NULL), ('${G1}', '2026-03-17', '${D1}', '2026-03-17 08:00+08', NULL), ('${G1}', '2026-03-18', '${D1}', '2026-03-18 08:00+08', '2026-03-18 17:00+08'),
  ('${G2}', '2026-03-17', '${D1}', '2026-03-17 08:00+08', NULL), ('${G2}', '2026-03-18', '${D1}', '2026-03-18 08:00+08', NULL),
  ('${G3}', '2026-03-14', '${D1}', '2026-03-14 08:00+08', NULL), ('${G3}', '2026-03-17', '${D1}', '2026-03-17 08:00+08', NULL);
-- the mini-world's stand-in for actor_scope_detachment_ids (R1-B4): every actor is assigned to D1
CREATE FUNCTION public.actor_scope_detachment_ids(p_actor uuid) RETURNS uuid[] LANGUAGE sql STABLE AS $sc$ SELECT ARRAY['${D1}']::uuid[] $sc$;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT SELECT, INSERT ON public.guard_soundoffs TO authenticated;
GRANT INSERT ON public.race_results TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
`

const cell = (d) => `jsonb_build_array(jsonb_build_object('detachment_id', '${D1}', 'work_date', '${d}'))`
const cells1718 = `jsonb_build_array(jsonb_build_object('detachment_id', '${D1}', 'work_date', '2026-03-17'), jsonb_build_object('detachment_id', '${D1}', 'work_date', '2026-03-18'))`
const trashCall = (actor, target, cells, dates) =>
  `(public.trash_guard_soundoff_locked('${id(actor)}', '${id(target)}', 'own-site', public.arm_exp('${id(target)}'), public.arm_snap('${id(target)}'), ${cells}, ARRAY[${dates}]::date[]))->>'status'`
const editTypeCall = (target) =>
  `(public.edit_guard_soundoff_locked('${id(ADMIN)}', '${id(target)}', 'admin', '{"type":"end","edit_reason_code":"incorrect_soundoff_data"}'::jsonb, public.arm_exp('${id(target)}'), public.arm_snap('${id(target)}'), ${cell('2026-03-17')}, ARRAY['2026-03-17']::date[], NULL))->>'status'`
const record = (session, call) => `INSERT INTO public.race_results SELECT '${session}', ${call};`

// s1 holds its transaction open until s2 is seen BLOCKED on it; `strict` demands an ADVISORY wait (wait_event 'advisory'), so a row-lock wait is no lock proof.
const WAIT_ADVISORY = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on an advisory lock';
END $w$;`
// CONTROL: s1 commits once s2 has FINISHED or waits on a NON-advisory lock; an advisory wait here means the control still holds a lock (fails the arm).
const WAIT_CONTROL = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RAISE EXCEPTION 'control still has an advisory lock: s2 waits on it'; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither finished nor blocked';
END $w$;`
// s2 starts once s1 holds an advisory lock (locked arms) / once s1 has touched its row (controls: no advisory lock exists to wait for)
const S2_GATE_LOCKED = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const touchedGate = (n) => `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  IF EXISTS (SELECT 1 FROM public.guard_soundoffs WHERE id = '${id(n)}' AND xmax::text <> '0') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never touched the row'; END $g$;`
const s1Locked = (call) => `BEGIN; ${asService} ${record('s1', call)} ${WAIT_ADVISORY} COMMIT;`
const s1Control = (call) => `BEGIN; ${asService} ${record('s1', call)} ${WAIT_CONTROL} COMMIT;`
const s2Locked = (call) => `${S2_GATE_LOCKED} ${asService} ${record('s2', call)}`
const s2Control = (gateRow, call) => `${touchedGate(gateRow)} ${asService} ${record('s2', call)}`
const insEnd = `DO $i$ BEGIN
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf)
    VALUES ('${G3}', '${id(SA2)}', '${D1}', 'DS', 'end', '2026-03-17 17:00+08', true);
  INSERT INTO public.race_results VALUES ('s2', 'inserted');
EXCEPTION WHEN raise_exception THEN INSERT INTO public.race_results VALUES ('s2', 'refused:' || SQLERRM);
END $i$;`

const res = (session, want) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = '${want}'`, `race: ${session} must be ${want}`)
const live = (n) => `(SELECT deleted_at IS NULL FROM public.guard_soundoffs WHERE id = '${id(n)}')`
const anchorOfEnd = (g, n) => `(SELECT public.soundoff_work_date(guard_id, 'end', submitted_at) FROM public.guard_soundoffs WHERE id = '${id(n)}')`
const cell14TimeOut = (g) => `(SELECT time_out FROM public.dtr_entries WHERE guard_id = '${g}' AND work_date = '2026-03-14')`
const rederive = (g) => `${asPostgres} SELECT public.arm_rederive('${g}');`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    // ---- a. delete || delete -------------------------------------------------------------------------------------------------------------------------
    {
      name: 'RACE a: two deletes of one guard judged on the same snapshot -> s2 waits on the ADVISORY lock, then conflict; the End never reaches the closed 14-Mar Start',
      race: { s1: s1Locked(trashCall(SA1, S.S18, cells1718, "'2026-03-17','2026-03-18'")), s2: s2Locked(trashCall(SA2, S.S17, cells1718, "'2026-03-17','2026-03-18'")) },
      check: `${asPostgres}
        ${res('s1', 'ok')} ${res('s2', 'conflict')}
        ${assert(`${live(S.S17)} AND NOT ${live(S.S18)}`, 'race: only the 18-Mar Start may be deleted')}
        ${assert(`${anchorOfEnd(G1, S.E18)} = '2026-03-17'`, 'race: the End must still anchor to an open day')}
        ${rederive(G1)}
        ${assert(`${cell14TimeOut(G1)} IS NULL`, 'race: the closed 14-Mar cell must be unchanged')}`,
      expect: 'pass',
    },
    {
      name: 'RACE a CONTROL (trash lock removed): both deletes are ok, the End anchors to the CLOSED 14-Mar Start and a re-derive changes the closed cell',
      payload: noLockTrash,
      race: { s1: s1Control(trashCall(SA1, S.S18, cells1718, "'2026-03-17','2026-03-18'")), s2: s2Control(S.S18, trashCall(SA2, S.S17, cells1718, "'2026-03-17','2026-03-18'")) },
      check: `${asPostgres}
        ${res('s1', 'ok')} ${res('s2', 'ok')}
        ${assert(`NOT ${live(S.S17)} AND NOT ${live(S.S18)}`, 'control: both Starts must be deleted (the race did not happen)')}
        ${assert(`${anchorOfEnd(G1, S.E18)} = '2026-03-14'`, 'control: the End must anchor to the closed 14-Mar day')}
        ${rederive(G1)}
        ${assert(`${cell14TimeOut(G1)} IS NOT NULL`, 'control: the closed 14-Mar cell must have changed')}`,
      expect: 'pass',
    },
    // ---- b. delete || type change --------------------------------------------------------------------------------------------------------------------
    {
      name: 'RACE b: delete of the 18-Mar Start || admin type change of the 17-Mar Start -> s2 waits on the advisory lock, then conflict; the 17-Mar row stays a Start',
      race: { s1: s1Locked(trashCall(SA1, S.S18, cells1718, "'2026-03-17','2026-03-18'")), s2: s2Locked(editTypeCall(S.S17)) },
      check: `${asPostgres}
        ${res('s1', 'ok')} ${res('s2', 'conflict')}
        ${assert(`(SELECT type = 'start' FROM public.guard_soundoffs WHERE id = '${id(S.S17)}')`, 'race: the 17-Mar row must still be a Start')}
        ${rederive(G1)}
        ${assert(`${cell14TimeOut(G1)} IS NULL`, 'race: the closed 14-Mar cell must be unchanged')}`,
      expect: 'pass',
    },
    {
      name: 'RACE b CONTROL (both RPC locks removed): both are ok, the new 17-Mar End anchors to the CLOSED 14-Mar Start and a re-derive changes the closed cell',
      payload: noLockBoth,
      race: { s1: s1Control(trashCall(SA1, S.S18, cells1718, "'2026-03-17','2026-03-18'")), s2: s2Control(S.S18, editTypeCall(S.S17)) },
      check: `${asPostgres}
        ${res('s1', 'ok')} ${res('s2', 'ok')}
        ${assert(`(SELECT type = 'end' FROM public.guard_soundoffs WHERE id = '${id(S.S17)}') AND NOT ${live(S.S18)}`, 'control: both writes must have landed (the race did not happen)')}
        ${assert(`${anchorOfEnd(G1, S.S17)} = '2026-03-14'`, 'control: the new End must anchor to the closed 14-Mar day')}
        ${rederive(G1)}
        ${assert(`${cell14TimeOut(G1)} IS NOT NULL`, 'control: the closed 14-Mar cell must have changed')}`,
      expect: 'pass',
    },
    // ---- c. duplicates || trash ----------------------------------------------------------------------------------------------------------------------
    {
      name: 'RACE c: delete-one-copy (holds the guard lock) || trash judged with that copy in its snapshot -> s2 waits on the advisory lock, then conflict, no deadlock, no lock_timeout',
      race: { s1: s1Locked(`public.soundoff_delete_duplicate_copy('guard', '${id(S.C2)}', '${id(ADMIN)}')`), s2: s2Locked(trashCall(SA2, S.S18B, cell('2026-03-18'), "'2026-03-18'")) },
      check: `${asPostgres} ${res('s1', 'deleted')} ${res('s2', 'conflict')}
        ${assert(`NOT ${live(S.C2)} AND ${live(S.S18B)} AND ${live(S.C1)}`, 'race: only the copy may be deleted')}`,
      expect: 'pass',
    },
    {
      name: 'RACE c CONTROL (duplicates lock removed): s2 is not gated by an advisory lock and commits on the stale snapshot (both writes land)',
      payload: noLockCopy,
      race: { s1: s1Control(`public.soundoff_delete_duplicate_copy('guard', '${id(S.C2)}', '${id(ADMIN)}')`), s2: s2Control(S.C2, trashCall(SA2, S.S18B, cell('2026-03-18'), "'2026-03-18'")) },
      check: `${asPostgres} ${res('s1', 'deleted')} ${res('s2', 'ok')}
        ${assert(`NOT ${live(S.C2)} AND NOT ${live(S.S18B)}`, 'control: both writes must have landed (the race did not happen)')}`,
      expect: 'pass',
    },
    // ---- d. End insert || delete ---------------------------------------------------------------------------------------------------------------------
    {
      name: 'RACE d: staff-filed End INSERT || delete of the Start it anchors to -> the INSERT waits on the advisory lock, then is REFUSED (it now anchors to the closed 14-Mar Start)',
      race: { s1: s1Locked(trashCall(SA1, S.S17C, cell('2026-03-17'), "'2026-03-17'")), s2: `${S2_GATE_LOCKED} ${asAuth(SA2)} ${insEnd}` },
      check: `${asPostgres} ${res('s1', 'ok')} ${res('s2', 'refused:soundoff_period_closed')}
        ${assert(`NOT ${live(S.S17C)} AND (SELECT count(*) FROM public.guard_soundoffs WHERE guard_id = '${G3}' AND type = 'end') = 0`, 'race: the End must not be written')}`,
      expect: 'pass',
    },
    {
      name: 'RACE d CONTROL (backstop lock removed): the End is inserted on the still-live Start, then the Start goes: the End anchors to the CLOSED 14-Mar Start',
      payload: noLockBackstop,
      race: { s1: s1Control(trashCall(SA1, S.S17C, cell('2026-03-17'), "'2026-03-17'")), s2: `${touchedGate(S.S17C)} ${asAuth(SA2)} ${insEnd}` },
      check: `${asPostgres} ${res('s1', 'ok')} ${res('s2', 'inserted')}
        ${assert(`NOT ${live(S.S17C)}`, 'control: the Start must be deleted (the race did not happen)')}
        ${assert(`(SELECT public.soundoff_work_date(guard_id, 'end', submitted_at) FROM public.guard_soundoffs WHERE guard_id = '${G3}' AND type = 'end') = '2026-03-14'`, 'control: the End must anchor to the closed 14-Mar day')}`,
      expect: 'pass',
    },
    // ---- catalog -------------------------------------------------------------------------------------------------------------------------------------
    {
      name: 'grants: no session role can EXECUTE the four new functions; service_role can',
      check: `${assert(`NOT has_function_privilege('authenticated', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE')
        AND NOT has_function_privilege('anon', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
        AND NOT has_function_privilege('authenticated', 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)', 'EXECUTE')
        AND NOT has_function_privilege('authenticated', 'public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])', 'EXECUTE')
        AND has_function_privilege('service_role', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE')`, 'grants wrong')}`,
      expect: 'pass',
    },
  ],
}
