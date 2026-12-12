// scripts/sql-arms/20270125100300-dtr-own-record-guard-late-tier-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3259 / #3302 R7-S1: the CROSS-SESSION proof for the LAST step of resolve_dtr_conflict in supabase/migrations/20270125100300_dtr_own_record_guard.sql (the R6-B1 re-read of the actor's admin tier,
// placed just before the RETURN). The single-session resolver tests (supabase/tests/dtr_entries_own_record_guard.test.sql) stop at the stale-line refusal, so none of them fails if that re-read moves back
// above the use_soundoff UPDATE and the resolution INSERT, whose foreign key to detachments takes KEY SHARE on the site row and WAITS behind a FOR UPDATE holder.
// THE WORLD is a mini-schema (profiles, employees, detachments, the DAR line, the DTR cell, the resolutions table with its real FK to detachments) with stubbed helpers; the payload is the LIVE body of
// resolve_dtr_conflict, cut verbatim out of the migration.
//   LATE TIER RACE  the actor is an admin-tier user who OWNS the guard's record (an admin may resolve their own record). s1 holds FOR UPDATE on the site's detachments row; s2 resolves (use_soundoff, a valid
//                   token) and is seen BLOCKED on s1 at the resolution INSERT, after every earlier read of the tier; s1 demotes the actor to supervisor and commits.
//                   FIXED: s2 is refused 42501 dar_own_line_refused, no resolution row and no DAR change remain.
//                   CONTROL (the re-read at its R5 position, right after the cell lock): s2 passed that read as admin before it waited, so it resumes, writes the resolution and amends the line for a
//                   demoted actor on their own record.
//   ALLOW           an admin-tier owner with no demotion resolves (the re-read does not refuse every admin).
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270125100300_dtr_own_record_guard.sql'
const BODY = slice(MIG, 'CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(', '$function$;')

// the R5 body: the same re-read block, cut from its place before the RETURN and put right after the cell lock (a missing anchor throws: never a silent no-op)
const R5_BODY = (() => {
  const from = BODY.indexOf('  IF v_admin AND NOT coalesce((SELECT public.has_admin_tier_role(')
  const raise = BODY.indexOf("RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';", from)
  const end = BODY.indexOf('\n  END IF;\n', raise) + '\n  END IF;\n'.length
  const anchor = '  SELECT * INTO v_s\n    FROM public.soundoff_sessions_for'
  if (from < 0 || raise < 0 || end < raise || BODY.indexOf(anchor) < 0 || BODY.indexOf(anchor) > from) throw new Error('control: the re-read block or its R5 anchor was not found in the migration body')
  const block = BODY.slice(from, end)
  const without = BODY.slice(0, from) + BODY.slice(end)
  return without.replace(anchor, () => block + '\n' + anchor)
})()

const A = id(101), G = id(201), LINE = id(301), ADM = id(402)
const D = '2031-03-10'

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $f$;
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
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
CREATE FUNCTION public.soundoff_sessions_for(p_dets uuid[], p_from date, p_to date)
  RETURNS TABLE (guard_id uuid, start_at timestamptz, end_at timestamptz, is_day_off boolean, hours_rendered numeric) LANGUAGE sql AS
  $$ SELECT '${G}'::uuid, TIMESTAMPTZ '${D} 08:00+08', TIMESTAMPTZ '${D} 16:00+08', false, 8::numeric $$;
`
const setup = `
INSERT INTO public.profiles VALUES ('${ADM}', ARRAY['admin']);
INSERT INTO public.employees VALUES ('${G}', '${ADM}', '{}');
INSERT INTO public.detachments VALUES ('${A}');
INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status) VALUES ('${G}', '${D}', '${A}', 'present');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code) VALUES ('${LINE}', '${G}', '${D}', '${A}', 'present');
`
// a valid token: what the page would have read (the stub's session and the cell's updated_at)
const RESOLVE = `PERFORM public.resolve_dtr_conflict('${G}', DATE '${D}', '${A}', '${LINE}', 'use_soundoff', '${ADM}',
    jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE guard_id = '${G}'), 'start_at', TIMESTAMPTZ '${D} 08:00+08', 'end_at', TIMESTAMPTZ '${D} 16:00+08', 'is_day_off', false, 'hours', 8), NULL);`
const CALL = `DO $e$ BEGIN
  BEGIN ${RESOLVE} INSERT INTO public.race_results VALUES ('s2', 'ok');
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
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished (late tier)';
END $w$;`
const S2_GATE = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`

// s1 takes the site's detachments row FOR UPDATE (what the resolution INSERT's FK waits behind), lets s2 reach that wait, demotes the actor and commits both together
const S1_DEMOTE = `BEGIN;
  SELECT 1 FROM public.detachments WHERE id = '${A}' FOR UPDATE;
  ${WAIT}
  UPDATE public.profiles SET roles = ARRAY['supervisor'] WHERE id = '${ADM}';
COMMIT;
INSERT INTO public.race_results VALUES ('s1', 'demoted');`
const S2_RESOLVE = `${S2_GATE}\n${CALL}`
const res = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`
const lineAmended = `(SELECT time_in IS NOT NULL FROM public.dar_entries WHERE id = '${LINE}')`
const resolutions = `(SELECT count(*) FROM public.dtr_conflict_resolutions)`

export default {
  fixture,
  payload: BODY,
  arms: [
    {
      name: 'R7-S1 LATE TIER RACE: s1 holds the site row, s2 (admin-tier owner) resolves and waits at the resolution INSERT, s1 demotes the actor and commits -> s2 is refused 42501 dar_own_line_refused, no resolution row, DAR line untouched',
      setup, race: { s1: S1_DEMOTE, s2: S2_RESOLVE },
      check: `${assert(`(SELECT count(*) FROM public.race_results) = 3`, 'late tier: s1, s2 and the wait record must all be there')}
        ${assert(`${res('wait')} = 'blocked'`, 'late tier: s2 must have waited on the site row (the race must have happened)')}
        ${assert(`${res('s2')} = '42501 dar_own_line_refused'`, 'late tier: the resolve must be refused for the demoted actor on their own record')}
        ${assert(`${resolutions} = 0`, 'late tier: no resolution row may remain')}
        ${assert(`NOT ${lineAmended}`, 'late tier: the DAR line must not have been amended')}`,
      expect: 'pass',
    },
    {
      name: 'R7-S1 LATE TIER RACE CONTROL (the re-read at its R5 position, right after the cell lock): s2 passed the re-read as admin before it waited, so it writes the resolution and amends the line after the demotion (the bug)',
      setup, payload: R5_BODY, race: { s1: S1_DEMOTE, s2: S2_RESOLVE },
      check: `${assert(`${res('wait')} = 'blocked' AND ${res('s2')} = 'ok'`, 'control: s2 must have waited, then succeeded (the R5 position misses the demotion)')}
        ${assert(`${resolutions} = 1 AND ${lineAmended}`, 'control: the resolution and the DAR amendment of the demoted actor must have landed')}`,
      expect: 'pass',
    },
    {
      name: 'R7-S1 ALLOW: an admin-tier owner with no demotion resolves their own record (the last re-read does not refuse every admin)',
      setup,
      check: `DO $a$ BEGIN ${RESOLVE} END $a$;
        ${assert(`${resolutions} = 1 AND ${lineAmended}`, 'allow: the resolution row and the DAR amendment must both be there')}`,
      expect: 'pass',
    },
  ],
}
