// scripts/sql-arms/20270211100100-dtr-resolve-actor-authority-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3250: the CROSS-SESSION proof for the LAST step of resolve_dtr_conflict in supabase/migrations/20270211100100_dtr_resolve_actor_authority.sql (the re-read of the actor's authority over the site and date,
// placed just before the RETURN). The single-session pgTAP file (supabase/tests/dtr_resolve_conflict_period.test.sql) proves the first check; none of it fails if the re-read is dropped, because a role change
// DURING the save only shows in a resolve that is waiting: the resolution INSERT takes a KEY SHARE on the site's detachments row through its foreign key and WAITS behind a FOR UPDATE holder.
// THE WORLD is a mini-schema (profiles, employees, detachments, the assignment and coverage tables, the DAR line, the DTR cell, the resolutions table with its real FK to detachments) with stubbed helpers; the
// payload is the LIVE body of resolve_dtr_conflict and the LIVE dar__actor_amend_refusal, both cut verbatim out of the migration.
//   COVERAGE RACE   the actor is a supervisor who holds the site only through a covering window. s1 holds FOR UPDATE on the site row; s2 resolves (use_soundoff, a valid token) and is seen BLOCKED on s1 at the
//                   resolution INSERT, after the first authority check; s1 revokes the window and commits.
//                   FIXED: s2 is refused 42501 dtr_resolve_not_authorised, no resolution row and no DAR change remain.
//                   CONTROL (the new re-read cut out): s2 resumes, writes the resolution and amends the line for an actor who no longer holds the site (the bug).
//   TIER RACE       the actor is an admin-tier user (not the record's owner). Same shape, s1 demotes the actor to a plain guard login.
//                   FIXED: s2 is refused 42501 dtr_resolve_not_authorised.  CONTROL (both re-reads of the actor cut out: the new one and the older lost-tier one): s2 writes.
//   ALLOW           a supervisor covered for the date with no revocation resolves (the re-read does not refuse every actor).
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270211100100_dtr_resolve_actor_authority.sql'
const BODY = slice(MIG, 'CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(', '$function$;')
const HELPER = slice(MIG, 'CREATE OR REPLACE FUNCTION public.dar__actor_amend_refusal(', '$fn$;')

// the controls: text cuts of the live body (a missing anchor throws: never a silent no-op)
const NEW_START = '  v_ref := public.dar__actor_amend_refusal(p_actor, p_detachment_id, p_work_date);\n  IF v_ref IS NOT NULL THEN\n    IF coalesce(v_owns, false) AND NOT v_now THEN'
const OLD_START = '  IF v_admin AND NOT v_now THEN'
const RET = '\n  RETURN jsonb_build_object('
const cut = (body, from, to, label) => {
  const a = body.lastIndexOf(from)
  const b = body.indexOf(to, a)
  if (a < 0 || b < a) throw new Error(`control ${label}: anchors not found in the migration body`)
  return body.slice(0, a) + body.slice(b)
}
// the new re-read only (the first block between NEW_START and the older lost-tier check)
const NO_NEW_REREAD = cut(BODY, NEW_START, OLD_START, 'no new re-read')
// both re-reads of the actor: from the v_now read down to the RETURN
const NO_REREAD = cut(BODY, '  v_now := coalesce((SELECT public.has_admin_tier_role(', RET, 'no re-read at all')

const A = id(101), G = id(201), LINE = id(301), ADM = id(402), SUP = id(403), SUPE = id(502), COV = id(601)
const D = '2031-03-10'

const fixture = `
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active', admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $f$;
-- stub: the Manhour edit right is its own function (20270124140100), proved by supabase/tests/biometric_audit_in_txn.test.sql; here every active admin may edit
CREATE FUNCTION public.can_edit_admin_section_for(p_actor uuid, p_key text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
CREATE TABLE public.dar_supervisor_coverage (id uuid PRIMARY KEY, detachment_id uuid NOT NULL, covering_employee_id uuid NOT NULL, covering_from date NOT NULL, covering_until date NOT NULL, revoked_at timestamptz);
CREATE TABLE public.dar_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date NOT NULL, detachment_id uuid NOT NULL, status_code text NOT NULL, draft_or_submitted text NOT NULL DEFAULT 'submitted',
  shift text, time_in timestamptz, time_out timestamptz, time_from_schedule boolean NOT NULL DEFAULT false, updated_by_user_id uuid);
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, status text, hours_rendered numeric, hours_worked numeric,
  time_in timestamptz, time_out timestamptz, manually_edited_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (guard_id, work_date));
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean);
INSERT INTO public.dar_status_codes VALUES ('present', true);
-- the real table's detachment_id is REFERENCES public.detachments(id): the INSERT's KEY SHARE on the site row is what the race waits on
CREATE TABLE public.dtr_conflict_resolutions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL, dar_entry_id uuid, choice text, note text,
  dar_snapshot jsonb, soundoff_snapshot jsonb, resolved_by uuid);
CREATE FUNCTION public.dar_owns_hours(p_det uuid, p_date date) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.dar_code_propagates_to_dtr(p_code text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.dar_claim_lock(p_guard uuid, p_date date) RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;
-- the payroll period is open for every site here (a non-admin actor reaches the closed-period block)
CREATE FUNCTION public.dar__closed_sites(p_sites uuid[], p_date date, p_lock boolean) RETURNS uuid[] LANGUAGE sql AS $$ SELECT '{}'::uuid[] $$;
CREATE FUNCTION public.soundoff_sessions_for(p_dets uuid[], p_from date, p_to date)
  RETURNS TABLE (guard_id uuid, start_at timestamptz, end_at timestamptz, is_day_off boolean, hours_rendered numeric) LANGUAGE sql AS
  $$ SELECT '${G}'::uuid, TIMESTAMPTZ '${D} 08:00+08', TIMESTAMPTZ '${D} 16:00+08', false, 8::numeric $$;
${HELPER}
`
const common = `
INSERT INTO public.employees VALUES ('${G}', NULL, '{}');
INSERT INTO public.detachments VALUES ('${A}');
INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status) VALUES ('${G}', '${D}', '${A}', 'present');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code) VALUES ('${LINE}', '${G}', '${D}', '${A}', 'present');
`
// an admin-tier actor who does not own the record
const setupAdmin = `${common}INSERT INTO public.profiles VALUES ('${ADM}', ARRAY['admin']);`
// a supervisor who holds the site only through a covering window that holds the date
const setupSup = `${common}INSERT INTO public.profiles VALUES ('${SUP}', ARRAY['supervisor']);
INSERT INTO public.employees VALUES ('${SUPE}', '${SUP}', '{}');
INSERT INTO public.dar_supervisor_coverage VALUES ('${COV}', '${A}', '${SUPE}', DATE '2031-03-01', DATE '2031-03-31', NULL);`

// a valid token: what the page would have read (the stub's session and the cell's updated_at)
const resolveAs = (actor) => `PERFORM public.resolve_dtr_conflict('${G}', DATE '${D}', '${A}', '${LINE}', 'use_soundoff', '${actor}',
    jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id = '${G}'), 'start_at', TIMESTAMPTZ '${D} 08:00+08', 'end_at', TIMESTAMPTZ '${D} 16:00+08', 'is_day_off', false, 'hours', 8), NULL);`
const callAs = (actor) => `DO $e$ BEGIN
  BEGIN ${resolveAs(actor)} INSERT INTO public.race_results VALUES ('s2', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('s2', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`
// s1 holds its transaction until s2 is seen BLOCKED on it (recorded 'blocked') or has finished ('done')
const WAIT = `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN INSERT INTO public.race_results VALUES ('wait', 'done'); RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN INSERT INTO public.race_results VALUES ('wait', 'blocked'); RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished (actor authority)';
END $w$;`
const S2_GATE = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`

// s1 takes the site's detachments row FOR UPDATE (what the resolution INSERT's FK waits behind), lets s2 reach that wait, changes the actor's authority and commits both together
const s1Change = (change) => `BEGIN;
  SELECT 1 FROM public.detachments WHERE id = '${A}' FOR UPDATE;
  ${WAIT}
  ${change}
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'changed');`
const S1_REVOKE = s1Change(`UPDATE public.dar_supervisor_coverage SET revoked_at = now() WHERE id = '${COV}';`)
const S1_DEMOTE = s1Change(`UPDATE public.profiles SET roles = ARRAY['guard'] WHERE id = '${ADM}';`)
const s2 = (actor) => `${S2_GATE}\n${callAs(actor)}`
const res = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`
const lineAmended = `(SELECT time_in IS NOT NULL FROM public.dar_entries WHERE id = '${LINE}')`
const resolutions = `(SELECT count(*) FROM public.dtr_conflict_resolutions)`

const fixedCheck = (what) => `${assert(`(SELECT count(*) FROM public.race_results) = 3`, `${what}: s1, s2 and the wait record must all be there`)}
        ${assert(`${res('wait')} = 'blocked'`, `${what}: s2 must have waited on the site row (the race must have happened)`)}
        ${assert(`${res('s2')} = '42501 dtr_resolve_not_authorised'`, `${what}: the resolve must be refused for the actor who lost the right during the save`)}
        ${assert(`${resolutions} = 0`, `${what}: no resolution row may remain`)}
        ${assert(`NOT ${lineAmended}`, `${what}: the DAR line must not have been amended`)}`
const controlCheck = (what) => `${assert(`${res('wait')} = 'blocked' AND ${res('s2')} = 'ok'`, `${what}: s2 must have waited, then succeeded (without the re-read the change is missed)`)}
        ${assert(`${resolutions} = 1 AND ${lineAmended}`, `${what}: the resolution and the DAR amendment must have landed for the actor who lost the right`)}`

export default {
  fixture,
  payload: BODY,
  arms: [
    {
      name: 'COVERAGE RACE: s1 holds the site row, s2 (supervisor covered by a window) resolves and waits at the resolution INSERT, s1 revokes the window and commits -> s2 is refused 42501 dtr_resolve_not_authorised, no resolution row, DAR line untouched',
      setup: setupSup, race: { s1: S1_REVOKE, s2: s2(SUP) },
      check: fixedCheck('coverage race'),
      expect: 'pass',
    },
    {
      name: 'COVERAGE RACE CONTROL (the new re-read cut out): s2 resumes and writes the resolution and the amendment for an actor whose window was revoked (the bug)',
      setup: setupSup, payload: NO_NEW_REREAD, race: { s1: S1_REVOKE, s2: s2(SUP) },
      check: controlCheck('coverage control'),
      expect: 'pass',
    },
    {
      name: 'TIER RACE: s1 holds the site row, s2 (admin-tier actor) resolves and waits at the resolution INSERT, s1 demotes the actor to a guard login and commits -> s2 is refused 42501 dtr_resolve_not_authorised, nothing written',
      setup: setupAdmin, race: { s1: S1_DEMOTE, s2: s2(ADM) },
      check: fixedCheck('tier race'),
      expect: 'pass',
    },
    {
      name: 'TIER RACE CONTROL (both re-reads of the actor cut out): s2 resumes and writes for an admin demoted to a guard login (the bug)',
      setup: setupAdmin, payload: NO_REREAD, race: { s1: S1_DEMOTE, s2: s2(ADM) },
      check: controlCheck('tier control'),
      expect: 'pass',
    },
    {
      name: 'ALLOW: a supervisor covered for the date, with no revocation, resolves (the re-read does not refuse every actor)',
      setup: setupSup,
      check: `DO $a$ BEGIN ${resolveAs(SUP)} END $a$;
        ${assert(`${resolutions} = 1 AND ${lineAmended}`, 'allow: the resolution row and the DAR amendment must both be there')}`,
      expect: 'pass',
    },
  ],
}
