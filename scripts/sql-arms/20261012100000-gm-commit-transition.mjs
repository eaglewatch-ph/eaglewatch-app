// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for gm_commit_transition (store-shift follow-ups 4, Task 1): a Guard Movement transition commits ALL-OR-NOTHING.
// Plan: docs/superpowers/plans/2026-10-12-store-shifts-followups-4.md
//
// These arms use SYNTHETIC MINIMAL tables (they do not replay the schema): they prove the ISOLATED mechanics - rollback
// when a later write fails, conflict => no writes, linked updated / not_found (its audit only on updated), unknown key
// refused. Real RLS, grants and triggers on the replayed schema are proven by supabase/tests/gm_commit_transition.test.sql.
import fs from 'node:fs'

// The LIVE definition: 20261012100000 (the helpers and the first gm_commit_transition) then 20261108120200, whose CREATE OR REPLACE
// supersedes the function body (PR 4 #1623: the guard row lock first, employee.expected_status / expected_detachment_id). The controls below
// replace every occurrence, so each one breaks the old body and the new one alike. The cross-session proofs of migration 3 are
// scripts/sql-arms/20261108120000-gm-file-movement-race.mjs arms vi, vi-b and vi-c.
const MIGRATION = fs.readFileSync('supabase/migrations/20261012100000_gm_commit_transition.sql', 'utf8')
  + '\n' + fs.readFileSync('supabase/migrations/20261108120200_gm_commit_transition_expected_status.sql', 'utf8')
const payload = MIGRATION

/** Replace; throw when the anchor is gone, so no control can silently become the real migration (a vacuous control). */
function mutate(src, find, replacement, what) {
  if (!src.includes(find)) throw new Error(`mutate: anchor not found (${what}) - the control would be vacuous`)
  return src.split(find).join(replacement)
}

const AO = '00000000-0000-0000-0000-0000000000a1'
const RBTD = '00000000-0000-0000-0000-0000000000b1'
const G = '00000000-0000-0000-0000-0000000000c1'
const D1 = '00000000-0000-0000-0000-0000000000d1'
const D2 = '00000000-0000-0000-0000-0000000000d2'
const U = '00000000-0000-0000-0000-0000000000e1'
const GHOST = '00000000-0000-0000-0000-0000000000ff'

const fixture = `
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY,
  submitted_by uuid,   -- NOT allowlisted: it exists so the allowlist control can see a stray key take effect
  review_status text NOT NULL,
  reviewer_id uuid, reviewed_at timestamptz,
  applied_to_status boolean NOT NULL DEFAULT false,
  duplicate_of uuid, reviewer_notes text,
  prior_status text, prior_detachment_id uuid,
  cancelled_at timestamptz, cancelled_by uuid, cancel_reason text,
  withdrawn_at timestamptz, withdrawn_by uuid, withdrawn_reason text,
  resulting_movement_id uuid
);
CREATE TABLE public.employees (
  id uuid PRIMARY KEY,
  status text CHECK (status IN ('on_duty', 'on_leave', 'borrowed')),
  detachment_id uuid
);
CREATE TABLE public.guard_movement_transition_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id uuid NOT NULL REFERENCES public.guard_movement_reports(id) ON DELETE CASCADE,
  from_status text, to_status text NOT NULL,
  actor_id uuid, actor_role text NOT NULL, reason text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role, authenticated;
INSERT INTO public.employees (id, status, detachment_id) VALUES ('${G}', 'on_duty', '${D1}');
-- AO acknowledged and applied (snapshot: the guard was on_leave at d2), its linked RBTD closed by it
INSERT INTO public.guard_movement_reports (id, review_status, applied_to_status, prior_status, prior_detachment_id)
VALUES ('${AO}', 'acknowledged', true, 'on_leave', '${D2}');
INSERT INTO public.guard_movement_reports (id, review_status, resulting_movement_id, reviewer_id)
VALUES ('${RBTD}', 'back_to_duty', '${AO}', '${U}');
`

const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const lit = (o) => `'${JSON.stringify(o).replaceAll("'", "''")}'::jsonb`
const AUDIT = (from, to, extra = {}) => ({ from_status: from, to_status: to, actor_id: U, actor_role: 'admin', reason: null, ...extra })

// AO cancel: movement -> cancelled, employee reverted to the snapshot, linked RBTD walked back, both audit rows.
const CANCEL_UPDATE = { review_status: 'cancelled', cancelled_at: '2026-10-12T01:00:00Z', cancelled_by: U, cancel_reason: null }
const LINKED = {
  id: RBTD,
  update: { review_status: 'approved_back_to_duty', reviewer_id: U, reviewed_at: '2026-10-12T01:00:00Z', prior_status: 'on_leave', resulting_movement_id: null },
  audit: AUDIT('back_to_duty', 'approved_back_to_duty'),
}
const PLAN = (over = {}) => ({
  id: AO, from: 'acknowledged', update: CANCEL_UPDATE,
  employee: { id: G, status: 'on_leave', detachment_id: D2 },
  linked: LINKED, audit: AUDIT('acknowledged', 'cancelled'), ...over,
})
const CALL = (plan) => `public.gm_commit_transition(${lit(plan)})`

// "nothing changed": the fixture's starting state, re-asserted after a refused / rolled-back call.
const UNTOUCHED = `
${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = '${AO}') = 'acknowledged'`, 'the movement row moved')}
${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = '${RBTD}') = 'back_to_duty'`, 'the linked RBTD moved')}
${assert(`(SELECT resulting_movement_id FROM public.guard_movement_reports WHERE id = '${RBTD}') = '${AO}'`, 'the linked RBTD link was cleared')}
${assert(`(SELECT status || detachment_id::text FROM public.employees WHERE id = '${G}') = 'on_duty${D1}'`, 'the employee changed')}
${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 0`, 'an audit row was written')}`

// Run a call that MUST raise with the given SQLSTATE (and swallow it), then re-assert that nothing changed. A call that does not
// raise, or raises a DIFFERENT code, fails the arm.
const MUST_RAISE = (plan, what, code) => `
DO $t$ DECLARE v jsonb; BEGIN
  BEGIN
    v := ${CALL(plan)};
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> '${code}' THEN
      RAISE EXCEPTION 'expected SQLSTATE ${code} (${what}) but got % (%)', SQLSTATE, SQLERRM;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'expected the call to raise (${what}) but it returned %', v;
END $t$;
${UNTOUCHED}`

// ---- controls (each breaks one clause; the matching arm must then FAIL) --------------------------------------------------
const noLock = mutate(payload, "'WHERE r.id = $2 AND r.review_status = $3'", "'WHERE r.id = $2 AND $3 IS NOT NULL'", 'optimistic-lock WHERE')
const swallowEmp0 = mutate(payload,
  "RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';", 'NULL;', 'employee 0-row RAISE')
const linkedAuditAlways = mutate(payload, "v_link_result := 'not_found';",
  "v_link_result := 'not_found'; INSERT INTO public.guard_movement_transition_audit (movement_id, to_status, actor_role) VALUES (v_id, 'x', 'admin');",
  'not_found branch')
const noKeyCheck = mutate(payload, 'WHERE k <> ALL (public.gm_updatable_columns()) LIMIT 1', 'WHERE false LIMIT 1', 'allowlist check')

// The TS copy of the allowlist (GM_UPDATABLE_COLUMNS) must equal gm_updatable_columns(): read it out of the source file.
const TS_SRC = fs.readFileSync('lib/movements/status-transitions.ts', 'utf8')
const tsMatch = /export const GM_UPDATABLE_COLUMNS = \[([^\]]*)\]/.exec(TS_SRC)
if (!tsMatch) throw new Error('GM_UPDATABLE_COLUMNS not found in lib/movements/status-transitions.ts - the pin would be vacuous')
const TS_COLUMNS = [...tsMatch[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()
if (TS_COLUMNS.length < 10) throw new Error('GM_UPDATABLE_COLUMNS parsed too short - the pin would be vacuous')
const SAME_AS_TS = (cols) => assert(
  `(SELECT array_agg(c ORDER BY c) FROM unnest(public.gm_updatable_columns()) c) = ARRAY[${cols.map((c) => `'${c}'`).join(', ')}]::text[]`,
  'gm_updatable_columns() differs from GM_UPDATABLE_COLUMNS in lib/movements/status-transitions.ts')

export default {
  fixture,
  payload,
  arms: [
    { name: 'all-or-nothing happy path: movement cancelled, employee reverted, linked RBTD walked back, BOTH audit rows',
      check: `
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN())} AS r;
        ${assert(`(SELECT r FROM res) = '{"status":"committed","linked":"updated"}'::jsonb`, 'unexpected result')}
        ${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = '${AO}') = 'cancelled'`, 'movement not cancelled')}
        ${assert(`(SELECT cancelled_by FROM public.guard_movement_reports WHERE id = '${AO}') = '${U}'`, 'cancelled_by not set')}
        ${assert(`(SELECT status || detachment_id::text FROM public.employees WHERE id = '${G}') = 'on_leave${D2}'`, 'employee not reverted')}
        ${assert(`(SELECT review_status || coalesce(resulting_movement_id::text, '-') || prior_status FROM public.guard_movement_reports WHERE id = '${RBTD}') = 'approved_back_to_duty-on_leave'`, 'linked RBTD not walked back')}
        ${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 2`, 'expected exactly two audit rows')}
        ${assert(`(SELECT to_status FROM public.guard_movement_transition_audit WHERE movement_id = '${AO}') = 'cancelled'`, 'parent audit missing')}
        ${assert(`(SELECT to_status FROM public.guard_movement_transition_audit WHERE movement_id = '${RBTD}') = 'approved_back_to_duty'`, 'linked audit missing')}`,
      expect: 'pass' },

    { name: 'no employee / no linked: only the guarded UPDATE + the parent audit; absent keys keep their column, JSON null is a real null',
      check: `
        UPDATE public.guard_movement_reports SET reviewer_notes = 'keep me', prior_status = 'x' WHERE id = '${AO}';
        CREATE TEMP TABLE res AS SELECT ${CALL({ id: AO, from: 'acknowledged', update: { review_status: 'pending', prior_status: null }, employee: null, linked: null, audit: AUDIT('acknowledged', 'pending') })} AS r;
        ${assert(`(SELECT r FROM res) = '{"status":"committed","linked":null}'::jsonb`, 'unexpected result')}
        ${assert(`(SELECT reviewer_notes FROM public.guard_movement_reports WHERE id = '${AO}') = 'keep me'`, 'an absent key was overwritten')}
        ${assert(`(SELECT prior_status IS NULL FROM public.guard_movement_reports WHERE id = '${AO}')`, 'JSON null was not applied as a null')}
        ${assert(`(SELECT status FROM public.employees WHERE id = '${G}') = 'on_duty'`, 'employee touched without a patch')}
        ${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = '${RBTD}') = 'back_to_duty'`, 'linked touched without a plan')}
        ${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 1`, 'expected only the parent audit row')}`,
      expect: 'pass' },

    { name: 'employee patch: only the keys present are written (status alone leaves detachment_id; detachment_id null clears it)',
      check: `
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN({ linked: null, employee: { id: G, status: 'borrowed' } }))} AS r;
        ${assert(`(SELECT status || detachment_id::text FROM public.employees WHERE id = '${G}') = 'borrowed${D1}'`, 'detachment_id was touched by a status-only patch')}
        UPDATE public.guard_movement_reports SET review_status = 'acknowledged' WHERE id = '${AO}';
        CREATE TEMP TABLE res2 AS SELECT ${CALL(PLAN({ linked: null, employee: { id: G, detachment_id: null } }))} AS r;
        ${assert(`(SELECT status = 'borrowed' AND detachment_id IS NULL FROM public.employees WHERE id = '${G}')`, 'JSON null detachment_id was not a real null')}`,
      expect: 'pass' },

    { name: 'ROLLBACK: the employee write fails (CHECK violation) -> the movement row, the linked RBTD and the audit are all unchanged',
      check: MUST_RAISE(PLAN({ employee: { id: G, status: 'bogus' } }), 'CHECK violation', '23514'), expect: 'pass' },
    { name: 'ROLLBACK: the employee does not exist (0 rows) -> everything rolls back',
      check: MUST_RAISE(PLAN({ employee: { id: GHOST, status: 'on_leave' } }), 'employee 0 rows', 'P0002'), expect: 'pass' },
    { name: 'ROLLBACK: the audit insert fails (NOT NULL actor_role) -> the movement row, employee and linked RBTD roll back',
      check: MUST_RAISE(PLAN({ audit: { from_status: 'acknowledged', to_status: 'cancelled', actor_id: U, actor_role: null } }), 'audit NOT NULL', '23502'),
      expect: 'pass' },
    { name: 'ROLLBACK CONTROL: employee 0-row RAISE removed -> the call returns normally and the guard is not reverted',
      payload: swallowEmp0, check: MUST_RAISE(PLAN({ employee: { id: GHOST, status: 'on_leave' } }), 'employee 0 rows', 'P0002'),
      expectError: 'expected the call to raise (employee 0 rows)' },

    { name: 'CONFLICT: the row is no longer in `from` -> {status:conflict} and NO write (employee, linked, audit)',
      check: `
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN({ from: 'pending' }))} AS r;
        ${assert(`(SELECT r FROM res) = '{"status":"conflict"}'::jsonb`, 'expected conflict')}
        ${UNTOUCHED}`,
      expect: 'pass' },
    { name: 'CONFLICT CONTROL: optimistic-lock guard removed -> the wrong-state row is moved anyway',
      payload: noLock,
      check: `
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN({ from: 'pending' }))} AS r;
        ${assert(`(SELECT r FROM res) = '{"status":"conflict"}'::jsonb`, 'expected conflict')}`,
      expectError: 'expected conflict' },

    { name: 'LINKED not_found: the RBTD is no longer back_to_duty -> parent committed, linked not_found, NO linked audit row',
      check: `
        UPDATE public.guard_movement_reports SET review_status = 'approved_back_to_duty' WHERE id = '${RBTD}';
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN())} AS r;
        ${assert(`(SELECT r FROM res) = '{"status":"committed","linked":"not_found"}'::jsonb`, 'expected linked not_found')}
        ${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = '${AO}') = 'cancelled'`, 'parent not committed')}
        ${assert(`(SELECT status FROM public.employees WHERE id = '${G}') = 'on_leave'`, 'employee not reverted')}
        ${assert(`(SELECT resulting_movement_id FROM public.guard_movement_reports WHERE id = '${RBTD}') = '${AO}'`, 'a not_found linked row was written')}
        ${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 1`, 'a not_found linked row got an audit row')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.guard_movement_transition_audit WHERE movement_id = '${RBTD}')`, 'linked audit row on not_found')}`,
      expect: 'pass' },
    { name: 'LINKED not_found CONTROL: linked audit written unconditionally -> a not_found linked row gets an audit row',
      payload: linkedAuditAlways,
      check: `
        UPDATE public.guard_movement_reports SET review_status = 'approved_back_to_duty' WHERE id = '${RBTD}';
        CREATE TEMP TABLE res AS SELECT ${CALL(PLAN())} AS r;
        ${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 1`, 'a not_found linked row got an audit row')}`,
      expectError: 'a not_found linked row got an audit row' },

    { name: 'UNKNOWN KEY refused (22023) before any write: a column outside the allowlist in the movement update',
      check: MUST_RAISE(PLAN({ update: { review_status: 'cancelled', submitted_by: U } }), 'unknown update key', '22023'), expect: 'pass' },
    { name: 'UNKNOWN KEY refused: in the linked update, the employee patch and the audit row too',
      check: `
        ${MUST_RAISE(PLAN({ linked: { ...LINKED, update: { ...LINKED.update, movement_type: 'x' } } }), 'unknown linked key', '22023')}
        ${MUST_RAISE(PLAN({ employee: { id: G, status: 'on_leave', roles: ['admin'] } }), 'unknown employee key', '22023')}
        ${MUST_RAISE(PLAN({ audit: { ...AUDIT('acknowledged', 'cancelled'), occurred_at: '2020-01-01' } }), 'unknown audit key', '22023')}`,
      expect: 'pass' },
    { name: 'UNKNOWN KEY message: the refusal names the column (SQLSTATE 22023)',
      check: `SELECT ${CALL(PLAN({ update: { review_status: 'cancelled', submitted_by: U } }))};`,
      expectError: 'column "submitted_by" is not updatable' },
    { name: 'UNKNOWN KEY CONTROL: allowlist check removed -> the stray key is silently ignored and the call goes through',
      payload: noKeyCheck, check: MUST_RAISE(PLAN({ update: { review_status: 'cancelled', submitted_by: U } }), 'unknown update key', '22023'),
      expectError: 'expected the call to raise (unknown update key)' },

    { name: 'ALLOWLIST PIN: gm_updatable_columns() equals the TS copy GM_UPDATABLE_COLUMNS (read from lib/movements/status-transitions.ts)',
      check: SAME_AS_TS(TS_COLUMNS), expect: 'pass' },
    { name: 'ALLOWLIST PIN CONTROL: a TS copy missing one column is detected',
      check: SAME_AS_TS(TS_COLUMNS.slice(1)), expectError: 'gm_updatable_columns() differs from GM_UPDATABLE_COLUMNS' },

    { name: 'grants: PUBLIC/anon cannot execute; authenticated and service_role can; SECURITY INVOKER',
      check: `
        ${assert(`NOT has_function_privilege('anon', 'public.gm_commit_transition(jsonb)', 'EXECUTE')`, 'anon can execute')}
        ${assert(`has_function_privilege('authenticated', 'public.gm_commit_transition(jsonb)', 'EXECUTE')`, 'authenticated cannot execute')}
        ${assert(`has_function_privilege('service_role', 'public.gm_commit_transition(jsonb)', 'EXECUTE')`, 'service_role cannot execute')}
        ${assert(`NOT has_function_privilege('anon', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.gm_updatable_columns()', 'EXECUTE')`, 'anon can execute a helper')}
        ${assert(`has_function_privilege('authenticated', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE') AND has_function_privilege('authenticated', 'public.gm_updatable_columns()', 'EXECUTE')`, 'authenticated cannot execute a helper')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('gm_commit_transition', 'gm_apply_update', 'gm_updatable_columns') AND pronamespace = 'public'::regnamespace AND prosecdef)`, 'all three must be SECURITY INVOKER')}`,
      expect: 'pass' },
  ],
}
