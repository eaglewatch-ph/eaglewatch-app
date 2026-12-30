// scripts/sql-arms/20270323100000-confirm-clean-dtr-entry-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #535: public.confirm_clean_dtr_entry (supabase/migrations/20270323100000_confirm_clean_dtr_entry.sql), the one database step behind the supervisors'
// "Confirm N clean": its allow and deny rules, the changes it must see (a flag, a closed period, a restored or new sound-off), and the two-session proof that
// its locks neither let one of those slip past nor deadlock with another call, a resolve or a multi-guard writer. Each CONTROL arm cuts one guard out of the
// function and shows the bug come back.
//
// THE WORLD is a mini-schema (tables with the columns the code under test reads). The code is LIVE, cut verbatim out of the migrations: the lock functions, the
// sound-off insert / rebuild path with its triggers, soundoff_sessions_for, the flag recompute and its trigger, the confirmation audit trigger,
// resolve_dtr_conflict with its authority helper, and the migration under test as a whole. Stubbed: shift arithmetic, the source-conflict writer, the Manhour
// edit right and authorized_guards_on_date (a column here).
import fs from 'node:fs'
import { id, assert, slice } from './lib/kit.mjs'

const M = (name) => `supabase/migrations/${name}.sql`
const MIGRATION = fs.readFileSync(M('20270323100000_confirm_clean_dtr_entry'), 'utf8')

// one function's text, from its CREATE line to the ';' after its dollar-quoted body
const fnOf = (file, name) => {
  const src = fs.readFileSync(M(file), 'utf8')
  const at = src.search(new RegExp(`^create (or replace )?function public\\.${name}\\(`, 'im'))
  if (at < 0) throw new Error(`function ${name} not found in ${file}`)
  const rest = src.slice(at)
  const tag = /\bAS\s+(\$[a-z_]*\$)/i.exec(rest)
  const close = tag ? rest.indexOf(tag[1], tag.index + tag[0].length) : -1
  if (close < 0) throw new Error(`body of ${name} not found in ${file}`)
  return rest.slice(0, rest.indexOf(';', close + tag[1].length) + 1)
}

const LIVE = [
  ['20261012200000_admin_tier_helpers', ['has_admin_tier_role']],
  ['20260911200000_dar_borrowed_does_not_claim_payroll', ['dar_code_propagates_to_dtr']],
  ['20270116210000_dar_payroll_claims', ['dar_claim_lock_key', 'dar_claim_lock', 'dar__closed_sites', 'dar__pay_membership_lock', 'dar__hand_cell_lock']],
  ['20261008190000_dar_source_of_truth', ['dar_owns_hours', 'soundoff_sessions_for', 'dtr_log_soundoff_refusal']],
  ['20261201100000_viewer_scope_helpers', ['actor_scope_detachment_ids']],
  ['20260702190000_guard_soundoffs_soft_delete', ['soundoff_work_date']],
  ['20270117100700_dayoff_replaces_cell_scope', ['apply_soundoff_to_dtr']],
  ['20260603120001_dtr_workdate_pht_start_anchored', ['upsert_dtr_from_soundoff']],
  ['20270120110100_dar_closed_cell_hold', ['rederive_dtr_cell']],
  ['20261223100000_guard_soundoff_locked_writes', ['rederive_dtr_neighborhood', 'rederive_dtr_from_soundoff_change']],
  ['20270123090000_dtr_flags_wait_then_queue', ['recompute_dtr_flags_try', 'recompute_dtr_flags', 'trg_recompute_dtr_flags']],
  ['20270307100200_dtr_rebuild_history_names_staff', ['snapshot_dtr_confirmation']],
  ['20270211100100_dtr_resolve_actor_authority', ['dar__actor_amend_refusal', 'resolve_dtr_conflict']],
].flatMap(([file, names]) => names.map((n) => fnOf(file, n))).join('\n')

const REBUILD_TRIGGER = slice(M('20260702190000_guard_soundoffs_soft_delete'), 'CREATE TRIGGER trg_rederive_dtr_after_update', 'EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();')
const FLAG_TRIGGER = slice(M('20270123090000_dtr_flags_wait_then_queue'), 'CREATE OR REPLACE TRIGGER trg_dtr_recompute_flags', 'EXECUTE FUNCTION public.trg_recompute_dtr_flags();')

// Sites: PLAIN takes hours from sound-offs, OWNED from the DAR. D is inside payroll period PER.
const PLAIN = id(1), OWNED = id(2), BATCH = id(9), PER = id(10)
const D = '2031-03-10'
const at = (t) => `TIMESTAMPTZ '${D} ${t}+08'`
// Actors. SUP supervises both sites and owns the record of guard GS; OUT supervises neither; COV holds PLAIN through a coverage window only.
const ADMIN = id(101), SUP = id(102), OUT = id(103), COV = id(104), OFF = id(105)
// Guards and their cells: CA, CB plain present; CS the supervisor's own; CR restored sound-off (absent, DAR site); CE, CF present at the DAR site.
const GA = id(201), GB = id(202), GS = id(203), GR = id(204), GE = id(205), GF = id(206), GX = id(207)
const CA = id(301), CB = id(302), CS = id(303), CR = id(304), CE = id(305), CF = id(306), CX = id(307)
const LINE = id(401)

const present = (cell, guard, site) =>
  `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status, time_in, time_out, hours_worked, hours_rendered, source)
   VALUES ('${cell}', '${guard}', '${site}', '${D}', 'present', ${at('08:00')}, ${at('16:00')}, 8, 8, 'soundoff');`
const soundoff = (guard, type, time, extra = '') =>
  `INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${guard}', '${OWNED}', 'DS', '${type}', ${at(time)}, ${type === 'end' ? 8 : 'NULL'}) ${extra};`

const fixture = `
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, user_id uuid, linked_user_ids uuid[], employee_type text, status text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid, batch_id uuid, is_dar_enabled boolean, dar_owns_hours_from date, authorized int);
CREATE TABLE public.detachment_dar_hours_history (detachment_id uuid, owned_from date, owned_until date);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
CREATE TABLE public.sa_client_heads (employee_id uuid, client_id uuid);
CREATE TABLE public.stores (id uuid PRIMARY KEY, detachment_id uuid, client_id uuid);
CREATE TABLE public.sa_store_assignments (sa_id uuid, store_id uuid);
CREATE TABLE public.dar_supervisor_coverage (detachment_id uuid, covering_employee_id uuid, covering_from date, covering_until date, revoked_at timestamptz);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, batch_id uuid, start_date date, end_date date, status text);
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean, propagates_to_dtr boolean);
CREATE TABLE public.dar_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date NOT NULL, detachment_id uuid NOT NULL, status_code text NOT NULL, draft_or_submitted text NOT NULL DEFAULT 'submitted',
  shift text, time_in timestamptz, time_out timestamptz, time_from_schedule boolean NOT NULL DEFAULT false, updated_by_user_id uuid);
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, detachment_id uuid, work_date date NOT NULL, status text, shift text,
  time_in timestamptz, time_out timestamptz, hours_worked numeric, hours_rendered numeric, is_extension boolean NOT NULL DEFAULT false, is_undertime boolean NOT NULL DEFAULT false,
  flag_type text, source text, time_from_schedule boolean NOT NULL DEFAULT false, confirmed_by uuid, confirmed_at timestamptz, manually_edited_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (guard_id, work_date));
CREATE TABLE public.dtr_confirmation_audit (dtr_entry_id uuid REFERENCES public.dtr_entries(id) ON DELETE SET NULL, guard_id uuid REFERENCES public.employees(id), detachment_id uuid,
  recorded_detachment_id uuid, work_date date, action text, actor_id uuid);
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, store_id uuid, detachment_id uuid, shift text, type text, submitted_at timestamptz,
  hours_rendered numeric, deleted_at timestamptz);
CREATE TABLE public.dtr_source_conflicts (dar_entry_id uuid, guard_id uuid, work_date date, to_source text, resolution text, resolved_at timestamptz, prior_updated_at timestamptz,
  new_time_in timestamptz, new_time_out timestamptz, new_hours_worked numeric, new_status text);
CREATE TABLE public.dtr_conflict_resolutions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, detachment_id uuid REFERENCES public.detachments(id), dar_entry_id uuid,
  choice text, note text, dar_snapshot jsonb, soundoff_snapshot jsonb, resolved_by uuid);
CREATE TABLE public.dtr_flags_dirty (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, detachment_id uuid NOT NULL, work_date date NOT NULL);
-- what the confirm was told at read time, one row per cell (the app sends the values it read)
CREATE TABLE public.seen (id uuid PRIMARY KEY, j jsonb);
GRANT SELECT ON public.seen TO service_role;
CREATE FUNCTION public.can_edit_admin_section_for(p_actor uuid, p_key text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE FUNCTION public.authorized_guards_on_date(p_det uuid, p_date date) RETURNS int LANGUAGE sql STABLE AS $$ SELECT authorized FROM public.detachments WHERE id = p_det $$;
CREATE FUNCTION public.prescribed_hours_for_shift(uuid, date, text) RETURNS numeric LANGUAGE sql AS $$ SELECT NULL::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(uuid, date, text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.dtr_record_source_conflict(public.dtr_entries, text, text, timestamptz, timestamptz, numeric, text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.dar__closed_hold_live(public.dtr_source_conflicts) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
SET check_function_bodies = off;
${LIVE}
CREATE TRIGGER trg_upsert_dtr AFTER INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_soundoff();
${REBUILD_TRIGGER}
CREATE TRIGGER payroll_periods_pay_membership_trg BEFORE INSERT OR UPDATE OR DELETE ON public.payroll_periods FOR EACH STATEMENT EXECUTE FUNCTION public.dar__pay_membership_lock();
CREATE TRIGGER dtr_entries_hand_insert_lock_trg BEFORE INSERT ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.dar__hand_cell_lock();
CREATE TRIGGER trg_snapshot_dtr_confirmation AFTER UPDATE OF confirmed_at ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.snapshot_dtr_confirmation();
${FLAG_TRIGGER}
`

const world = `
INSERT INTO public.profiles VALUES ('${ADMIN}', ARRAY['admin']), ('${SUP}', ARRAY['supervisor']), ('${OUT}', ARRAY['supervisor']), ('${COV}', ARRAY['supervisor']);
INSERT INTO public.profiles VALUES ('${OFF}', ARRAY['supervisor'], 'inactive');
INSERT INTO public.detachments VALUES ('${PLAIN}', NULL, '${BATCH}', false, NULL, 3), ('${OWNED}', NULL, '${BATCH}', true, DATE '2031-01-01', 20);
INSERT INTO public.employees (id, user_id) VALUES ('${GA}', NULL), ('${GB}', NULL), ('${GS}', '${SUP}'), ('${GR}', NULL), ('${GE}', NULL), ('${GF}', NULL), ('${GX}', NULL);
INSERT INTO public.employees (id, user_id) VALUES ('${id(208)}', '${COV}'), ('${id(209)}', '${OFF}');
INSERT INTO public.detachment_supervisors VALUES ('${PLAIN}', '${GS}'), ('${OWNED}', '${GS}'), ('${PLAIN}', '${id(209)}');
INSERT INTO public.dar_supervisor_coverage VALUES ('${PLAIN}', '${id(208)}', DATE '2031-03-01', DATE '2031-03-31', NULL);
INSERT INTO public.payroll_periods VALUES ('${PER}', '${BATCH}', DATE '2031-03-01', DATE '2031-03-15', 'open');
INSERT INTO public.dar_status_codes VALUES ('present', true, true), ('absent', false, true);
${present(CA, GA, PLAIN)}
${present(CB, GB, PLAIN)}
${present(CS, GS, PLAIN)}
-- CR: absent at the DAR site; the guard's sound-off (start and end) is in the trash
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status, source) VALUES ('${CR}', '${GR}', '${OWNED}', '${D}', 'absent', 'dar');
${soundoff(GR, 'start', '08:00')}
${soundoff(GR, 'end', '16:00')}
UPDATE public.guard_soundoffs SET deleted_at = now() WHERE guard_id = '${GR}';
-- CE: present at the DAR site with a live sound-off that agrees; CF: present there with none yet, and a submitted DAR line
${present(CE, GE, OWNED)}
UPDATE public.dtr_entries SET source = 'dar' WHERE id = '${CE}';
${soundoff(GE, 'start', '08:00')}
${soundoff(GE, 'end', '16:00')}
${present(CF, GF, OWNED)}
UPDATE public.dtr_entries SET source = 'dar' WHERE id = '${CF}';
INSERT INTO public.seen SELECT id, to_jsonb(d) FROM public.dtr_entries d;
`

const restore = `UPDATE public.guard_soundoffs SET deleted_at = NULL WHERE guard_id = '${GR}';`
const closePeriod = `UPDATE public.payroll_periods SET status = 'closed' WHERE id = '${PER}';`
// a fourth guard's cell at the plain site (authorized 3) makes the recompute flag every present cell there, without moving updated_at
const overFill = present(CX, GX, PLAIN)
const sessionOf = (start, end, hours) => `jsonb_build_object('start_at', ${at(start)}, 'end_at', ${at(end)}, 'is_day_off', false, 'hours', ${hours})`
const call = (cell, actor, session = 'NULL') => `public.confirm_clean_dtr_entry('${cell}', '${actor}', (SELECT j FROM public.seen WHERE id = '${cell}'), ${session})`
// record the answer (or the error) as session `s`
const record = (s, expr) => `DO $e$ BEGIN
  BEGIN INSERT INTO public.race_results SELECT '${s}', (${expr})::text;
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${s}', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`

// s1 holds its open transaction until s2 is seen BLOCKED on it, or has finished; `done` only = s2 must finish while s1 still holds
const wait = (doneOnly) => `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN INSERT INTO public.race_results VALUES ('wait', 'done'); RETURN; END IF;
    ${doneOnly ? '' : `IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN INSERT INTO public.race_results VALUES ('wait', 'blocked'); RETURN; END IF;`}
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 ${doneOnly ? 'did not finish while s1 held its locks' : 'neither blocked on s1 nor finished'}';
END $w$;`
const gate = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`
const race = ({ hold, then = '', other, doneOnly = false }) => ({ s1: `BEGIN;\n${hold}\n${wait(doneOnly)}\n${then}\nCOMMIT;`, s2: `${gate}\n${other}` })

const result = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`
const confirmed = (cell) => `(SELECT confirmed_at IS NOT NULL FROM public.dtr_entries WHERE id = '${cell}')`
const audits = (cell) => `(SELECT count(*) FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${cell}')`
const expectOne = (name, expr, want) => assert(`(${expr}) = '${want}'`, name)
// one call in its own statement, then the assertions
const answers = (expr, want, what) => `INSERT INTO public.race_results SELECT '${what}', (${expr})::text;\n${assert(`${result(what)} = '${want}'`, `${what}: expected ${want}`)}`
const raceIs = (waitWas, s2, extra = '') => `${waitWas ? assert(`${result('wait')} = '${waitWas}'`, `the race did not go as described: wait was not ${waitWas}`) : ''}
  ${assert(`${result('s2')} = '${s2}'`, `s2 did not answer ${s2}`)}
  ${extra}`

// controls: the migration with one guard cut out (a missing anchor throws, never a silent no-op)
const without = (from, to, label) => {
  if (!MIGRATION.includes(from)) throw new Error(`control ${label}: anchor not found in the migration`)
  return MIGRATION.replace(from, () => to)
}
const NO_FLAG = without('     OR v_cell.flag_type IS NOT NULL\n', '', 'no flag check')
const NO_TICKET = without('  IF EXISTS (SELECT 1 FROM public.dtr_flags_dirty q WHERE', '  IF false AND EXISTS (SELECT 1 FROM public.dtr_flags_dirty q WHERE', 'no queued-recompute check')
const NO_PERIOD = without('  IF NOT v_admin THEN\n    IF cardinality(public.dar__closed_sites(ARRAY[v_det], v_date, true)) > 0 THEN', '  IF false THEN\n    IF true THEN', 'no period check')
const NO_REREAD = without('  IF public.dar_owns_hours(v_det, v_date) THEN', '  IF false THEN', 'no sound-off re-read')
const NO_NOWAIT = without('FOR UPDATE NOWAIT;', 'FOR UPDATE;', 'no NOWAIT')

// A multi-guard writer (a DAR report save): the recompute of an earlier line row-locks every cell of the site and date, then the next line asks for CB's guard-day.
const multiGuardSave = race({
  hold: `SET LOCAL deadlock_timeout = '20s';\nSELECT public.recompute_dtr_flags_try('${PLAIN}', DATE '${D}');`,
  then: `SELECT public.dar_claim_lock('${GB}', DATE '${D}');`,
  other: record('s2', call(CB, SUP)),
})

// The fourth guard's insert while somebody holds one cell of the site: its recompute times out, so it commits with a ticket and CB keeps an empty flag.
const deferredOverFill = race({
  hold: `SELECT 1 FROM public.dtr_entries WHERE id = '${CA}' FOR UPDATE;`,
  other: `${overFill}\nINSERT INTO public.race_results VALUES ('s2', 'filed');`,
  doneOnly: true,
})
const flagQueued = assert(`(SELECT flag_type IS NULL FROM public.dtr_entries WHERE id = '${CB}') AND (SELECT count(*) FROM public.dtr_flags_dirty WHERE detachment_id = '${PLAIN}' AND work_date = '${D}') = 1`, 'deferred flag: the recompute was not queued')

const resolveF = `public.resolve_dtr_conflict('${GF}', DATE '${D}', '${OWNED}', '${LINE}', 'use_soundoff', '${ADMIN}',
  jsonb_build_object('cell_updated_at', (SELECT updated_at FROM public.dtr_entries WHERE id = '${CF}'), 'start_at', ${at('09:00')}, 'end_at', ${at('17:00')}, 'is_day_off', false, 'hours', 8), NULL)`
// CF disagrees with its DAR line, and the DAR amendment a resolve makes rewrites the cell (so the flag recompute runs over every cell of the site)
const resolveWorld = `
${soundoff(GF, 'start', '09:00')}
${soundoff(GF, 'end', '17:00')}
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code, time_in, time_out) VALUES ('${LINE}', '${GF}', '${D}', '${OWNED}', 'present', ${at('08:00')}, ${at('16:00')});
CREATE FUNCTION public.race_dar_to_dtr() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN
  UPDATE public.dtr_entries SET time_in = NEW.time_in, time_out = NEW.time_out, updated_at = now() WHERE guard_id = NEW.guard_id AND work_date = NEW.work_date; RETURN NEW; END $f$;
CREATE TRIGGER race_dar_to_dtr AFTER UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.race_dar_to_dtr();`
const CE_SESSION = sessionOf('08:00', '16:00', 8)

export default {
  fixture,
  template: world,
  payload: MIGRATION,
  arms: [
    // ── allow and deny ────────────────────────────────────────────────────
    {
      name: 'ALLOW: service_role confirms a clean cell for a supervisor of the site; the audit row names the actor; a second call answers changed',
      check: `SET ROLE service_role;
        DO $a$ BEGIN IF ${call(CA, SUP)} IS DISTINCT FROM 'confirmed' THEN RAISE EXCEPTION 'allow: not confirmed'; END IF;
                     IF ${call(CA, SUP)} IS DISTINCT FROM 'changed' THEN RAISE EXCEPTION 'allow: a second confirm was not refused'; END IF; END $a$;
        RESET ROLE;
        ${assert(`(SELECT confirmed_by = '${SUP}' AND confirmed_at IS NOT NULL FROM public.dtr_entries WHERE id = '${CA}')`, 'allow: confirmed_by / confirmed_at')}
        ${assert(`(SELECT count(*) = 1 AND bool_and(actor_id = '${SUP}' AND action = 'confirmed') FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CA}')`, 'allow: one audit row naming the actor')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW: a coverage window that holds the date, an admin on any site, and a DAR cell whose sound-off is the one compared',
      check: `${answers(call(CA, COV), 'confirmed', 'coverage')}
        ${answers(call(CS, ADMIN), 'confirmed', 'admin')}
        ${answers(call(CE, SUP, CE_SESSION), 'confirmed', 'matching session')}`,
      expect: 'pass',
    },
    {
      name: 'DENY: outside the actor\'s sites, an inactive actor, and coverage on another date answer changed and write nothing',
      check: `${answers(call(CA, OUT), 'changed', 'out of scope')}
        ${answers(call(CA, OFF), 'changed', 'inactive')}
        UPDATE public.dar_supervisor_coverage SET covering_from = DATE '2031-03-11';
        ${answers(call(CA, COV), 'changed', 'window elsewhere')}
        ${assert(`NOT ${confirmed(CA)}`, 'deny: the cell was written')}`,
      expect: 'pass',
    },
    {
      name: 'DENY: a supervisor\'s own record is refused with the row trigger\'s message',
      check: `SELECT ${call(CS, SUP)};`,
      expectError: 'dtr_own_record_refused',
    },
    {
      name: 'DENY: authenticated cannot execute the function',
      check: `SET ROLE authenticated; SELECT public.confirm_clean_dtr_entry('${CA}', '${SUP}', '{}', NULL);`,
      expectError: 'permission denied for function confirm_clean_dtr_entry',
    },
    {
      name: 'DENY: anon cannot execute the function',
      check: `SET ROLE anon; SELECT public.confirm_clean_dtr_entry('${CA}', '${SUP}', '{}', NULL);`,
      expectError: 'permission denied for function confirm_clean_dtr_entry',
    },
    {
      name: 'PINS: hours, a hand edit or an extension set after the read answer changed; so does a sound-off that differs from the one compared',
      check: `UPDATE public.dtr_entries SET hours_rendered = 12, hours_worked = 12 WHERE id = '${CA}';
        ${answers(call(CA, SUP), 'changed', 'other hours')}
        UPDATE public.dtr_entries SET manually_edited_at = now() WHERE id = '${CB}';
        ${answers(call(CB, SUP), 'changed', 'hand edit')}
        UPDATE public.dtr_entries SET is_extension = true WHERE id = '${CS}';
        ${answers(call(CS, ADMIN), 'changed', 'extension')}
        ${answers(call(CF, SUP, sessionOf('08:00', '16:00', 8)), 'changed', 'a session that is gone')}
        ${answers(call(CE, SUP), 'changed', 'a session the app did not see')}
        ${answers(call(CE, SUP, sessionOf('08:00', '16:00', 12)), 'changed', 'other declared hours')}
        ${assert(`(SELECT count(*) FROM public.dtr_entries WHERE confirmed_at IS NOT NULL) = 0`, 'pins: something was confirmed')}`,
      expect: 'pass',
    },

    // ── a change that lands first ─────────────────────────────────────────
    {
      name: 'FLAG FIRST: the recompute flags the cell without moving updated_at; the call answers changed',
      setup: overFill,
      check: `${assert(`(SELECT flag_type = 'duplicate_soundoff' AND updated_at = (s.j->>'updated_at')::timestamptz FROM public.dtr_entries d JOIN public.seen s USING (id) WHERE d.id = '${CB}')`, 'flag first: the fixture did not flag the cell in place')}
        ${answers(call(CB, SUP), 'changed', 'flagged')}`,
      expect: 'pass',
    },
    {
      name: 'FLAG FIRST CONTROL (the flag check cut out): the flagged cell is confirmed (the bug)',
      setup: overFill, payload: NO_FLAG,
      check: answers(call(CB, SUP), 'confirmed', 'flagged'),
      expect: 'pass',
    },
    {
      name: 'PERIOD CLOSED FIRST: a supervisor gets closed and nothing is written; an admin still confirms',
      setup: closePeriod,
      check: `${answers(call(CA, SUP), 'closed', 'non-admin')}
        ${assert(`NOT ${confirmed(CA)}`, 'period first: written in a closed period')}
        ${answers(call(CA, ADMIN), 'confirmed', 'admin')}`,
      expect: 'pass',
    },
    {
      name: 'SOUND-OFF RESTORED FIRST: the absent cell is not rewritten, but the call answers changed',
      setup: restore,
      check: `${assert(`(SELECT status = 'absent' AND updated_at = (s.j->>'updated_at')::timestamptz FROM public.dtr_entries d JOIN public.seen s USING (id) WHERE d.id = '${CR}')`, 'restore first: the cell moved, so this arm proves nothing')}
        ${answers(call(CR, SUP), 'changed', 'restored')}`,
      expect: 'pass',
    },

    // ── two sessions ──────────────────────────────────────────────────────
    {
      name: 'RACE period close: the close is in flight, the call waits for it and answers closed',
      race: race({ hold: closePeriod, other: record('s2', call(CA, SUP)) }),
      check: raceIs('blocked', 'closed', assert(`NOT ${confirmed(CA)}`, 'period race: written')),
      expect: 'pass',
    },
    {
      name: 'RACE period close CONTROL (the period check cut out): the call confirms in the closing period (the bug)',
      payload: NO_PERIOD,
      race: race({ hold: closePeriod, other: record('s2', call(CA, SUP)) }),
      check: raceIs(null, 'confirmed'),
      expect: 'pass',
    },
    {
      name: 'RACE sound-off restore: the restore is in flight holding the guard-day lock, the call waits for it, re-reads and answers changed',
      race: race({ hold: restore, other: record('s2', call(CR, SUP)) }),
      check: raceIs('blocked', 'changed', assert(`NOT ${confirmed(CR)}`, 'restore race: written')),
      expect: 'pass',
    },
    {
      name: 'RACE sound-off restore CONTROL (the re-read cut out): the call confirms the absence over the restored sound-off (the bug)',
      payload: NO_REREAD,
      race: race({ hold: restore, other: record('s2', call(CR, SUP)) }),
      check: raceIs('blocked', 'confirmed'),
      expect: 'pass',
    },
    {
      name: 'RACE new sound-off at the DAR site, confirm first: the insert writes no cell but cannot commit until the confirm has (it locks the same cell)',
      race: race({ hold: record('s1', call(CF, SUP)), other: `${soundoff(GF, 'start', '09:00')}\nINSERT INTO public.race_results VALUES ('s2', 'filed');` }),
      check: raceIs('blocked', 'filed', `${expectOne('insert race: s1 did not confirm', result('s1'), 'confirmed')}
        ${assert(`${confirmed(CF)}`, 'insert race: the confirmation is gone')}`),
      expect: 'pass',
    },
    {
      name: 'RACE new sound-off at the DAR site, insert first: the call does not wait for the held cell and answers changed; after the commit it still does',
      race: race({ hold: soundoff(GF, 'start', '09:00'), other: record('s2', call(CF, SUP)), doneOnly: true }),
      check: raceIs('done', 'changed', `${answers(call(CF, SUP), 'changed', 'after the commit')}
        ${assert(`NOT ${confirmed(CF)}`, 'insert first: written')}`),
      expect: 'pass',
    },
    {
      name: 'RACE a flag landing: the writer whose recompute holds the site\'s cells is not waited for (changed), and the flag refuses the next call',
      race: race({ hold: overFill, other: record('s2', call(CB, SUP)), doneOnly: true }),
      check: raceIs('done', 'changed', `${answers(call(CB, SUP), 'changed', 'after the flag')}
        ${assert(`NOT ${confirmed(CB)}`, 'flag race: written')}`),
      expect: 'pass',
    },
    {
      name: 'FLAG QUEUED: an over-filled day whose recompute was deferred answers changed while the ticket waits; the recompute then flags the cell and the call still refuses',
      race: deferredOverFill,
      check: raceIs('done', 'filed', `${flagQueued}
        ${answers(call(CB, SUP), 'changed', 'ticket waiting')}
        ${assert(`NOT ${confirmed(CB)}`, 'flag queued: written')}
        SELECT public.recompute_dtr_flags_try('${PLAIN}', DATE '${D}');
        DELETE FROM public.dtr_flags_dirty;
        ${assert(`(SELECT flag_type = 'duplicate_soundoff' FROM public.dtr_entries WHERE id = '${CB}')`, 'flag queued: the recompute did not flag the cell')}
        ${answers(call(CB, SUP), 'changed', 'after the recompute')}`),
      expect: 'pass',
    },
    {
      name: 'FLAG QUEUED CONTROL (the ticket check cut out): the cell is confirmed before its flag is worked out (the bug)',
      payload: NO_TICKET,
      race: deferredOverFill,
      check: raceIs('done', 'filed', `${flagQueued}
        ${answers(call(CB, SUP), 'confirmed', 'ticket waiting')}`),
      expect: 'pass',
    },
    {
      name: 'FLAG QUEUED ELSEWHERE: a ticket for another date or another site does not stop the call',
      setup: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${PLAIN}', DATE '${D}' - 1), ('${OWNED}', DATE '${D}');`,
      check: answers(call(CA, SUP), 'confirmed', 'ticket elsewhere'),
      expect: 'pass',
    },

    // ── no deadlock ───────────────────────────────────────────────────────
    {
      name: 'TWO CALLS, two guards of one site and date: the second finishes while the first still holds its locks; both confirm',
      race: race({ hold: record('s1', call(CA, SUP)), other: record('s2', call(CB, SUP)), doneOnly: true }),
      check: raceIs('done', 'confirmed', `${expectOne('two calls: s1 did not confirm', result('s1'), 'confirmed')}
        ${assert(`${confirmed(CA)} AND ${confirmed(CB)}`, 'two calls: not both confirmed')}`),
      expect: 'pass',
    },
    {
      name: 'TWO CALLS, one entry: the second waits, then answers changed; one audit row',
      race: race({ hold: record('s1', call(CA, SUP)), other: record('s2', call(CA, ADMIN)) }),
      check: raceIs('blocked', 'changed', assert(`${audits(CA)} = 1`, 'same entry: not exactly one audit row')),
      expect: 'pass',
    },
    {
      name: 'CALL during a RESOLVE of another guard at the same site and date: the call finishes (changed: the recompute holds its cell) and the resolve commits',
      setup: resolveWorld,
      race: race({ hold: record('s1', `${resolveF} IS NOT NULL`), other: record('s2', call(CE, SUP, CE_SESSION)), doneOnly: true }),
      check: raceIs('done', 'changed', `${expectOne('resolve first: the resolve failed', result('s1'), 'true')}
        ${assert(`(SELECT count(*) FROM public.dtr_conflict_resolutions) = 1`, 'resolve first: no resolution')}`),
      expect: 'pass',
    },
    {
      name: 'RESOLVE during a CALL of another guard at the same site and date: the resolve finishes while the call still holds (its recompute queues); no 40P01',
      setup: resolveWorld,
      race: race({ hold: record('s1', call(CE, SUP, CE_SESSION)), other: record('s2', `${resolveF} IS NOT NULL`), doneOnly: true }),
      check: raceIs('done', 'true', `${expectOne('call first: the call failed', result('s1'), 'confirmed')}
        ${assert(`(SELECT count(*) FROM public.dtr_conflict_resolutions) = 1 AND (SELECT count(*) FROM public.dtr_flags_dirty) >= 1`, 'call first: no resolution, or the recompute was not queued')}`),
      expect: 'pass',
    },
    {
      name: 'MULTI-GUARD SAVE holding the site\'s cells, then asking for this guard-day: the call does not wait for the cell (changed) and the save gets its lock',
      race: multiGuardSave,
      check: raceIs('done', 'changed'),
      expect: 'pass',
    },
    {
      name: 'MULTI-GUARD SAVE CONTROL (NOWAIT cut out): the call waits for the cell while holding the guard-day lock, and the two deadlock',
      payload: NO_NOWAIT,
      race: multiGuardSave,
      check: `${assert(`${result('wait')} = 'blocked'`, 'deadlock control: the call did not block')}
        ${assert(`${result('s2')} LIKE '40P01%'`, 'deadlock control: no deadlock')}`,
      expect: 'pass',
    },
  ],
}
