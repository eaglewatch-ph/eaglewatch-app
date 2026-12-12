// scripts/sql-arms/20270123100100-dtr-resolve-period-open-start-db.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3210 round 2: the CROSS-SESSION proof for supabase/migrations/20270123100100_dtr_resolve_period_open_start_db.sql.
// THE WORLD is a mini-schema with the LIVE bodies cut verbatim out of their migrations (so the migration's md5 pre-check runs for real): resolve_dtr_conflict (20270118130000 section 2), dar__closed_sites and the pay-membership
// lock trigger of a period write (20270116210000), dar_claim_lock, and guard_soundoffs_lock_guard with its a0 trigger (20270105110100). Stand-ins: auth.uid()/auth.role() read request.jwt.claims; the helpers resolve calls are stubbed.
//   R2-B1 CLOSE RACE  s1 closes the payroll period (uncommitted: the statement trigger holds the pay-membership lock EXCLUSIVE); s2 is resolve_dtr_conflict('use_soundoff') by a supervisor with a VALID token.
//                     FIXED: s2 is seen BLOCKED on s1, then refuses 'Payroll period is closed for this date.' and the DAR line keeps its times (none).
//                     CONTROL (the old body, no payload): s2 does not wait, amends the DAR line, and the period then commits closed: a closed day's DAR was rewritten.
//   R2-B1 ALLOW       an open period lets the resolve through; an admin-tier actor is exempt on a closed period (the app's own exemption).
//   R2-B3 CROSSED STARTS  s1 inserts a guard's own Start (uncommitted); s2 inserts another own Start with a different client_submission_id. FIXED: s2 waits on the guard lock, then is refused EWS02: one live Start.
//                     CONTROL (trigger dropped after the payload): both land, two live Starts. Replay (same client_submission_id) still answers 23505; a Start after an End, an SA-filed Start and a service-role Start are allowed.
//   R3-B3 STAFF END   a guard's own Start closed by an End another staff member filed on their behalf is closed for the trigger too (the app's readOpenStart reads that End), so the guard can start again.
//   R3-F1 BACKFILL    an SA's own backfilled Start (edit_reason_code set, active sa/supervisor profile) over an open Start is not judged; the same SA's live Start (no marker) and a plain guard that sends a marker still get EWS02.
//   R4-B3 END ORDER   an End closes the open Start only when it is already in effect (submitted_at <= now()): a future-dated staff End (the backfill's work-date noon) does NOT, so a second Start is refused EWS02; an End already in effect still does.
//   R4-F1 ADMIN TIER  an active admin-tier caller's own backfilled Start (edit_reason_code set) over an open Start is not judged either; an INACTIVE admin sending the marker is still refused EWS02.
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270123100100_dtr_resolve_period_open_start_db.sql'
const RESOLVE_OLD = slice('supabase/migrations/20270118130000_dtr_lock_order_history_scope.sql', 'CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(', '$function$;')
const CLAIMS = 'supabase/migrations/20270116210000_dar_payroll_claims.sql'
const LOCKS = slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock_key(', '$fn$;') + '\n' + slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock(', '$fn$;')
const CLOSED_SITES = slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar__closed_sites(', '$fn$;')
const PAY_LOCK = slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar__pay_membership_lock()', 'FOR EACH STATEMENT EXECUTE FUNCTION public.dar__pay_membership_lock();')
const LOCK_GUARD = slice('supabase/migrations/20270105110100_guard_soundoff_one_store_db.sql', 'create or replace function public.guard_soundoffs_lock_guard()', '$$;')
const PAYLOAD = slice(MIG, 'do $pre$', '$post$;')
const A = id(101), G = id(201), LINE = id(301), SUP = id(401), ADM = id(402), PER = id(501), BATCH = id(601)
const D = '2031-03-10'

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $$;
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $f$;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, batch_id uuid);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, batch_id uuid, start_date date, end_date date, status text NOT NULL DEFAULT 'open');
CREATE TABLE public.dar_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date NOT NULL, detachment_id uuid NOT NULL, status_code text NOT NULL, draft_or_submitted text NOT NULL DEFAULT 'submitted',
  shift text, time_in timestamptz, time_out timestamptz, time_from_schedule boolean NOT NULL DEFAULT false, updated_by_user_id uuid);
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, status text, hours_rendered numeric, hours_worked numeric,
  time_in timestamptz, time_out timestamptz, manually_edited_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (guard_id, work_date));
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean);
INSERT INTO public.dar_status_codes VALUES ('present', true);
CREATE TABLE public.dtr_conflict_resolutions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, detachment_id uuid, dar_entry_id uuid, choice text, note text,
  dar_snapshot jsonb, soundoff_snapshot jsonb, resolved_by uuid);
CREATE FUNCTION public.dar_owns_hours(p_det uuid, p_date date) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
-- stand-in for the live caller_owns_employee (20261219100000): the account U1 owns the guard GD, nobody else does
CREATE FUNCTION public.caller_owns_employee(p_employee uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_employee = '${id(703)}'::uuid AND auth.uid() = '${id(701)}'::uuid $$;
CREATE FUNCTION public.dar_code_propagates_to_dtr(p_code text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.soundoff_sessions_for(p_dets uuid[], p_from date, p_to date)
  RETURNS TABLE (guard_id uuid, start_at timestamptz, end_at timestamptz, is_day_off boolean, hours_rendered numeric) LANGUAGE sql AS
  $$ SELECT '${G}'::uuid, TIMESTAMPTZ '${D} 08:00+08', TIMESTAMPTZ '${D} 16:00+08', false, 8::numeric $$;
${LOCKS}
${CLOSED_SITES}
${PAY_LOCK}
${RESOLVE_OLD}
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, submitted_by uuid, type text NOT NULL, filed_on_behalf boolean NOT NULL DEFAULT false,
  submitted_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, client_submission_id text UNIQUE, edit_reason_code text);
${LOCK_GUARD}
CREATE TRIGGER a0_guard_soundoff_lock_trg BEFORE INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.guard_soundoffs_lock_guard();
`
const setup = `
INSERT INTO public.profiles VALUES ('${SUP}', ARRAY['supervisor']), ('${ADM}', ARRAY['admin']);
INSERT INTO public.detachments VALUES ('${A}', '${BATCH}');
INSERT INTO public.payroll_periods VALUES ('${PER}', '${BATCH}', '2031-03-01', '2031-03-15', 'open');
INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status) VALUES ('${G}', '${D}', '${A}', 'present');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code) VALUES ('${LINE}', '${G}', '${D}', '${A}', 'present');
`
// a valid token: what the page would have read (the stub's session and the cell's updated_at)
const RESOLVE = (actor) => `PERFORM public.resolve_dtr_conflict('${G}', DATE '${D}', '${A}', '${LINE}', 'use_soundoff', '${actor}',
    jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id = '${G}'), 'start_at', TIMESTAMPTZ '${D} 08:00+08', 'end_at', TIMESTAMPTZ '${D} 16:00+08', 'is_day_off', false, 'hours', 8), NULL);`
const CALL = (session, actor) => `DO $e$ BEGIN
  BEGIN ${RESOLVE(actor)} INSERT INTO public.race_results VALUES ('${session}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${session}', SQLERRM); END;
END $e$;`
// s1 holds its transaction until s2 is seen BLOCKED on it (recorded 'blocked') or has finished ('done')
const WAIT = (key) => `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN INSERT INTO public.race_results VALUES ('wait', 'done'); RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN INSERT INTO public.race_results VALUES ('wait', 'blocked'); RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished (${key})';
END $w$;`
const S2_GATE = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`
const claims = (sub, role = 'authenticated') => `SELECT set_config('request.jwt.claims', '{"sub":"${sub}","role":"${role}"}', false);`

const S1_CLOSE = `BEGIN;
  UPDATE public.payroll_periods SET status = 'closed' WHERE id = '${PER}';
  ${WAIT('close')}
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'closed');`
const S2_RESOLVE = `${S2_GATE}\n${CALL('s2', SUP)}`
const res = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`
const lineAmended = `(SELECT time_in IS NOT NULL FROM public.dar_entries WHERE id = '${LINE}')`

const U1 = id(701), U2 = id(702), GD = id(703)
const START = (csid, sub = U1) => `INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id) VALUES ('${GD}', '${sub}', 'start', '${csid}');`
const S1_START = `${claims(U1)}\nBEGIN;\n  ${START('cs-a')}\n  ${WAIT('start')}\nCOMMIT;\nINSERT INTO public.race_results VALUES ('s1', 'filed');`
const S2_START = `${S2_GATE}\n${claims(U1)}\nDO $e$ BEGIN
  BEGIN ${START('cs-b')} INSERT INTO public.race_results VALUES ('s2', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('s2', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`
const liveStarts = `(SELECT count(*) FROM public.guard_soundoffs WHERE guard_id = '${GD}' AND type = 'start' AND deleted_at IS NULL)`
const tryInsert = (cols, vals) => `DO $t$ BEGIN
  BEGIN INSERT INTO public.guard_soundoffs (${cols}) VALUES (${vals}); INSERT INTO public.race_results VALUES ('t', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('t', SQLSTATE); END;
END $t$;`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'R2-B1 CLOSE RACE: s1 closes the period (uncommitted), s2 resolves with a valid token -> s2 is seen BLOCKED, then refuses "Payroll period is closed for this date." and the DAR line is untouched',
      setup, race: { s1: S1_CLOSE, s2: S2_RESOLVE },
      check: `${assert(`(SELECT count(*) FROM public.race_results) = 3`, 'close race: s1, s2 and the wait record must all be there')}
        ${assert(`${res('wait')} = 'blocked'`, 'close race: s2 must have waited on the close')}
        ${assert(`${res('s2')} = 'Payroll period is closed for this date.'`, 'close race: the resolve must be refused with the closed-period text')}
        ${assert(`NOT ${lineAmended}`, 'close race: the DAR line must not have been amended')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B1 CLOSE RACE CONTROL (the old body, migration not applied): s2 does not wait, amends the DAR line, and the period then closes over the amended day',
      setup, payload: 'SELECT 1;', race: { s1: S1_CLOSE, s2: S2_RESOLVE },
      check: `${assert(`${res('wait')} = 'done' AND ${res('s2')} = 'ok'`, 'control: the old body must have finished without waiting (the race did not happen)')}
        ${assert(`${lineAmended} AND (SELECT status FROM public.payroll_periods WHERE id = '${PER}') = 'closed'`, 'control: the closed day must have been amended')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B1 ALLOW: an open period lets a supervisor resolve; an admin-tier actor resolves on a CLOSED period (exempt, as in the app)',
      setup: `${setup}
UPDATE public.payroll_periods SET status = 'closed' WHERE id = '${PER}';`,
      payload: `${PAYLOAD}
UPDATE public.payroll_periods SET status = 'open' WHERE id = '${PER}';
DO $a$ BEGIN ${RESOLVE(SUP)} END $a$;
UPDATE public.dar_entries SET time_in = NULL, time_out = NULL WHERE id = '${LINE}';
UPDATE public.payroll_periods SET status = 'closed' WHERE id = '${PER}';
DO $a$ BEGIN ${RESOLVE(ADM)} END $a$;`,
      check: `${assert(`${lineAmended}`, 'allow: the admin resolve on a closed period must have amended the line')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B1 DENY: a supervisor on a closed period is refused with the closed-period text (nothing written)',
      setup: `${setup}
UPDATE public.payroll_periods SET status = 'closed' WHERE id = '${PER}';`,
      payload: PAYLOAD,
      check: `${assert(`(SELECT count(*) FROM public.dtr_conflict_resolutions) = 0`, 'deny: no resolution row yet')}
        DO $d$ BEGIN ${RESOLVE(SUP)} EXCEPTION WHEN OTHERS THEN IF SQLERRM <> 'Payroll period is closed for this date.' THEN RAISE EXCEPTION 'deny: wrong refusal %', SQLERRM; END IF; RETURN; END $d$;
        ${assert(`NOT ${lineAmended}`, 'deny: the DAR line must be untouched')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B3 CROSSED STARTS: two own Starts with different submission ids, s1 uncommitted -> s2 waits on the guard lock, then is refused EWS02; ONE live Start',
      race: { s1: S1_START, s2: S2_START },
      check: `${assert(`${res('wait')} = 'blocked' AND ${res('s2')} = 'EWS02 open_start_exists'`, 'crossed starts: s2 must have waited, then been refused EWS02')}
        ${assert(`${liveStarts} = 1`, 'crossed starts: exactly one live Start')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B3 CROSSED STARTS CONTROL (trigger dropped after the payload): both Starts land, two live Starts (the bug)',
      inject: `DROP TRIGGER guard_soundoffs_open_start_trg ON public.guard_soundoffs;`,
      race: { s1: S1_START, s2: S2_START },
      check: `${assert(`${res('s2')} = 'ok' AND ${liveStarts} = 2`, 'control: the second Start must have been filed (two live Starts)')}`,
      expect: 'pass',
    },
    {
      name: 'R2-B3 ALLOW + DENY: a replay answers 23505 (not EWS02); a Start after an End, a staff-filed Start and a service-role Start pass; an own Start over an open one is EWS02',
      setup: `${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 days'), ('${GD}', '${U1}', 'end', 'cs-2', now() - interval '1 day');`,
      check: `${claims(U1)}
        ${tryInsert('guard_soundoffs.guard_id, submitted_by, type, client_submission_id'.replaceAll('guard_soundoffs.', ''), `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a Start after an End must be filed')}
        DELETE FROM public.race_results;
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = '23505'`, 'replay: the same client_submission_id must answer 23505, never EWS02')}
        DELETE FROM public.race_results;
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-4'`)}
        ${assert(`${res('t')} = 'EWS02'`, 'deny: an own Start over an open Start must be refused EWS02')}
        DELETE FROM public.race_results;
        ${tryInsert('guard_id, submitted_by, type, filed_on_behalf, client_submission_id', `'${GD}', '${U2}', 'start', true, 'cs-5'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a staff-filed Start is outside the rule')}
        DELETE FROM public.race_results;
        ${claims(U2)}
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U2}', 'start', 'cs-7'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a caller who does not own the guard is never judged (RLS answers 42501 in the real schema)')}
        DELETE FROM public.race_results;
        ${claims(U1, 'service_role')}
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-6'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: the service role is outside the rule')}`,
      expect: 'pass',
    },
    {
      name: 'R3-B3 ALLOW: an End another staff member filed on the guard\'s behalf closes the guard\'s own Start (the app reads it), so the guard can start again',
      setup: `${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 days');
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, filed_on_behalf, client_submission_id, submitted_at) VALUES ('${GD}', '${U2}', 'end', true, 'cs-2', now() - interval '1 day');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a Start after a staff-filed End must be filed, not refused EWS02')}`,
      expect: 'pass',
    },
    {
      name: 'R3-F1 ALLOW + DENY: an SA backfilling their OWN Start (edit_reason_code set) over an open Start is not refused; their live Start (no marker) over it still is',
      setup: `INSERT INTO public.profiles VALUES ('${U1}', ARRAY['sa']);
${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 days');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, edit_reason_code, client_submission_id', `'${GD}', '${U1}', 'start', 'forgot_to_file', 'cs-2'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a staff backfill of their own Start must not be refused EWS02')}
        DELETE FROM public.race_results;
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = 'EWS02'`, 'deny: the same SA live Start (no backfill marker) over an open Start is still refused')}`,
      expect: 'pass',
    },
    {
      name: 'R3-F1 DENY: a plain guard (no staff role) cannot use edit_reason_code to skip the rule: their Start over an open Start is still EWS02',
      setup: `${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 days');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, edit_reason_code, client_submission_id', `'${GD}', '${U1}', 'start', 'forgot_to_file', 'cs-2'`)}
        ${assert(`${res('t')} = 'EWS02'`, 'deny: a guard setting edit_reason_code must still be refused')}`,
      expect: 'pass',
    },
    {
      name: 'R4-B3 DENY: an End another staff member filed on the guard\'s behalf but dated in the FUTURE (a backfill\'s work-date noon) does not close the open Start: the second Start is refused EWS02',
      setup: `${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 hours');
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, filed_on_behalf, client_submission_id, submitted_at) VALUES ('${GD}', '${U2}', 'end', true, 'cs-2', now() + interval '6 hours');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = 'EWS02'`, 'deny: a future-dated staff End must not close the open Start')}`,
      expect: 'pass',
    },
    {
      name: 'R4-B3 ALLOW: a staff End already in effect (after the open Start) closes it, so the guard can start again',
      setup: `${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '3 hours');
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, filed_on_behalf, client_submission_id, submitted_at) VALUES ('${GD}', '${U2}', 'end', true, 'cs-2', now() - interval '1 hour');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, client_submission_id', `'${GD}', '${U1}', 'start', 'cs-3'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: a Start after an earlier staff End must be filed')}`,
      expect: 'pass',
    },
    {
      name: 'R4-F1 ALLOW + DENY: an active ADMIN backfilling their OWN Start (edit_reason_code set) over an open Start is not refused; an inactive admin sending the same marker is still EWS02',
      setup: `INSERT INTO public.profiles VALUES ('${U1}', ARRAY['admin']);
${claims(U1)}
INSERT INTO public.guard_soundoffs (guard_id, submitted_by, type, client_submission_id, submitted_at) VALUES ('${GD}', '${U1}', 'start', 'cs-1', now() - interval '2 days');`,
      check: `${claims(U1)}
        ${tryInsert('guard_id, submitted_by, type, edit_reason_code, client_submission_id', `'${GD}', '${U1}', 'start', 'forgot_to_file', 'cs-2'`)}
        ${assert(`${res('t')} = 'ok'`, 'allow: the backfill of an active admin own Start must not be refused EWS02')}
        DELETE FROM public.race_results;
        UPDATE public.profiles SET status = 'inactive' WHERE id = '${U1}';
        ${tryInsert('guard_id, submitted_by, type, edit_reason_code, client_submission_id', `'${GD}', '${U1}', 'start', 'forgot_to_file', 'cs-3'`)}
        ${assert(`${res('t')} = 'EWS02'`, 'deny: an inactive admin sending the marker is still refused')}`,
      expect: 'pass',
    },
    {
      name: 'a resolve body that differs from the one this file was written against is refused (md5 pre-check), nothing overwritten',
      setup: `CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(p_guard_id uuid, p_work_date date, p_detachment_id uuid, p_dar_entry_id uuid, p_choice text, p_actor uuid, p_expected jsonb, p_note text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $f$ SELECT '{}'::jsonb $f$;`,
      expectError: 'resolve_dtr_conflict is missing or not the body this migration was written against',
    },
  ],
}
