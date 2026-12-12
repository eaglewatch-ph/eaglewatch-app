// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261220120000_training_recert_kpis: public.training_recert_kpis(now, due_soon_days, office, inactive[], training_only[]) returns the five
// integers behind the dashboard Recert card in one query. It must return EXACTLY what the JS loader returned. FIXTURE = stub tables with
// only the columns the function reads plus Supabase's default privileges (objects born in public are granted to every API role, so a
// missing REVOKE is a real hole; precedent 20261217110000-soundoff-dup-check-fast.mjs). The CHECK seeds each scenario of
// scripts/sql-arms/fixtures/recert-kpis-cases.json (shared with lib/training/recert-kpis-parity.test.ts; its `expected` was GENERATED from
// the pre-switch JS loader, never derived by hand or from SQL) and asserts the exact five integers for the guards and the office audience
// under the scenario's session TimeZone. Named mutation controls each break one rule of the migration text and must FAIL.
//
// NOT registered in scripts/lib/sql-arms-frozen.mjs: the subject is not on production yet, so the proof must keep running.
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const payload = fs.readFileSync('supabase/migrations/20261220120000_training_recert_kpis.sql', 'utf8')
const cases = JSON.parse(fs.readFileSync('scripts/sql-arms/fixtures/recert-kpis-cases.json', 'utf8'))

const fail = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const SIG = 'public.training_recert_kpis(timestamptz, integer, boolean, text[], text[])'
// The two status lists the app passes (lib/employee-statuses.ts EMPLOYEE_INACTIVE_STATUSES / EMPLOYEE_TRAINING_ONLY_STATUSES; the app
// unit test asserts the RPC call carries exactly those constants).
const INACTIVE = `ARRAY['dismissed','backout','resigned','awol_permanent','deceased']`
const OFFICE = `ARRAY['office_staff']`

const uid = (kind, name) => {
  const h = createHash('md5').update(`${kind}:${name}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}
const lit = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${v}'`)
const values = (rows) => rows.map((r) => `(${r.map(lit).join(', ')})`).join(',\n  ')

const fixture = `
-- Mimic Supabase: objects created in public are born with every API role granted (tables AND functions).
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
-- Stubs WITHOUT the production constraints (value >= 1, one-target, NOT NULL status): the function must still behave like the JS on
-- rows the constraints would normally keep out (a NULL status, value 0, an interval override with a NULL value).
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid);
CREATE TABLE public.employees (id uuid PRIMARY KEY, status text, detachment_id uuid);
CREATE TABLE public.training_modules (id uuid PRIMARY KEY, refresher_interval_value integer, refresher_interval_unit text);
CREATE TABLE public.training_cadence_overrides (
  curriculum_id uuid, module_id uuid, detachment_id uuid, client_id uuid, mode text,
  refresher_interval_value integer, refresher_interval_unit text);
CREATE TABLE public.training_module_completions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid, module_id uuid, curriculum_id uuid, cycle integer,
  completed_at timestamptz, superseded_at timestamptz);
`

// ---- one scenario: reset, seed, set the session TimeZone, assert both audiences ---------------------------------------------------------
const seed = (s) => `
TRUNCATE public.training_module_completions, public.training_cadence_overrides, public.training_modules, public.employees, public.detachments;
${(s.detachments ?? []).length ? `INSERT INTO public.detachments VALUES\n  ${values(s.detachments.map((d) => [uid('det', d.id), d.client === null ? null : uid('client', d.client)]))};` : ''}
${s.employees.length ? `INSERT INTO public.employees VALUES\n  ${values(s.employees.map((e) => [uid('emp', e.id), e.status, e.detachment === null ? null : uid('det', e.detachment)]))};` : ''}
${s.modules.length ? `INSERT INTO public.training_modules VALUES\n  ${values(s.modules.map((m) => [uid('mod', m.id), m.value, m.unit]))};` : ''}
${(s.overrides ?? []).length ? `INSERT INTO public.training_cadence_overrides VALUES\n  ${values(s.overrides.map((o) => [uid('curr', o.curriculum), o.module === null ? null : uid('mod', o.module), o.detachment === null ? null : uid('det', o.detachment), o.client === null ? null : uid('client', o.client), o.mode, o.value, o.unit]))};` : ''}
${s.completions.length ? `INSERT INTO public.training_module_completions (employee_id, module_id, curriculum_id, cycle, completed_at, superseded_at) VALUES\n  ${values(s.completions.map((c) => [uid('emp', c.employee), uid('mod', c.module), uid('curr', c.curriculum ?? s.modules.find((m) => m.id === c.module).curriculum), c.cycle, c.completedAt, c.superseded ? '2026-01-01 00:00:00+00' : null]))};` : ''}
`

const expectKpis = (s, audience) => {
  const e = s.expected[audience]
  return `(r.total_guards, r.compliant, r.due_soon, r.overdue, r.modules_tracked) IS NOT DISTINCT FROM (${e.totalGuards}, ${e.compliant}, ${e.dueSoon}, ${e.overdue}, ${e.modulesTracked})`
}
const callFor = (s, audience, now = s.now) =>
  `SELECT * INTO r FROM public.training_recert_kpis('${now}'::timestamptz, ${s.dueSoonDays}, ${audience === 'office'}, ${INACTIVE}, ${OFFICE});`
const assertScenario = (s) => `
SET timezone = '${s.timezone ?? 'UTC'}';
DO $t$
DECLARE r record;
BEGIN
${['guards', 'office']
  .map(
    (a) => `  ${callFor(s, a)}
  IF NOT (${expectKpis(s, a)}) THEN
    RAISE EXCEPTION 'KPI mismatch [${s.name}/${a}]: got % % % % %', r.total_guards, r.compliant, r.due_soon, r.overdue, r.modules_tracked;
  END IF;`,
  )
  .join('\n')}
END $t$;
RESET timezone;
`

const fnAttrs = `(SELECT NOT prosecdef AND provolatile = 's' AND proconfig::text = '{"search_path=public, pg_temp"}' FROM pg_proc WHERE oid = '${SIG}'::regprocedure)`
const fnGrants = `NOT has_function_privilege('anon', '${SIG}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') AND has_function_privilege('service_role', '${SIG}', 'EXECUTE') AND (SELECT proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee = 0) FROM pg_proc WHERE oid = '${SIG}'::regprocedure)`

const check = `
${fail(fnAttrs, 'function attributes changed: it must be SECURITY INVOKER, STABLE, search_path = public, pg_temp')}
${fail(fnGrants, 'function grants are not service_role only (anon / authenticated / PUBLIC must not hold EXECUTE)')}
${cases.scenarios.map((s) => seed(s) + assertScenario(s)).join('\n')}
`

// ---- allow / deny as REAL calls under each role -----------------------------------------------------------------------------------------
const worst = cases.scenarios.find((s) => s.name === 'worst-state-per-guard')
const realCalls = `
${seed(worst)}
DO $t$
DECLARE
  r record; role_name text; m text; denied boolean;
BEGIN
  -- DENY: anon and authenticated get permission denied, and the message names THIS function
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    denied := false;
    BEGIN
      EXECUTE format('SET LOCAL ROLE %I', role_name);
      ${callFor(worst, 'guards')}
    EXCEPTION WHEN insufficient_privilege THEN
      GET STACKED DIAGNOSTICS m = MESSAGE_TEXT;
      denied := m LIKE '%function training_recert_kpis%';
    END;
    RESET ROLE;
    IF NOT denied THEN RAISE EXCEPTION 'DENY broken: % can call training_recert_kpis', role_name; END IF;
  END LOOP;
  -- ALLOW: service_role gets the row
  SET LOCAL ROLE service_role;
  ${callFor(worst, 'guards')}
  RESET ROLE;
  IF NOT (${expectKpis(worst, 'guards')}) THEN RAISE EXCEPTION 'ALLOW broken: service_role did not get the expected row'; END IF;
END $t$;
`

const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length < 2) throw new Error(`control ${label}: text not found: ${from.slice(0, 60)}`)
  return parts.join(to)
}
const mismatch = (name) => `KPI mismatch [${name}/`

const MONTH_MATH = `((date_trunc('month', done at time zone 'UTC') + make_interval(months => v)
                       + ((done at time zone 'UTC') - date_trunc('month', done at time zone 'UTC'))) at time zone 'UTC')`
const RANK = `(case when o.detachment_id is not null then 0 else 2 end)
               + (case when o.module_id is null then 1 else 0 end)`
const grantTo = (role) => `GRANT EXECUTE ON FUNCTION ${SIG} TO ${role};`

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-shaped-world', expect: 'pass' },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    { name: 'real-calls-allow-and-deny', check: realCalls, expect: 'pass' },
    // FIDELITY: no payload -> the check cannot pass without the function.
    { name: 'pre-fix-no-function', payload: '', expectError: 'training_recert_kpis' },

    // ---- mutation controls: each one must FAIL ------------------------------------------------------------------------------------
    { name: 'control-days-use-calendar-day-interval', payload: mutate(payload, "done + v * interval '24 hours'", "done + v * interval '1 day'", 'days'), expectError: mismatch('days-dst-new-york') },
    { name: 'control-months-use-postgres-clamping', payload: mutate(payload, MONTH_MATH, 'done + make_interval(months => v)', 'months'), expectError: mismatch('month-overflow-jan31-plus-1') },
    { name: 'control-month-math-follows-session-timezone', payload: mutate(payload, " at time zone 'UTC'", '', 'month-tz'), expectError: mismatch('month-math-session-timezone-manila') },
    { name: 'control-rank-order-by-dropped', payload: mutate(payload, '      order by rank\n', '', 'order'), expectError: mismatch('precedence-det-module-wins-all') },
    {
      name: 'control-rank-bits-swapped',
      payload: mutate(payload, RANK, `(case when o.detachment_id is not null then 0 else 1 end)
               + (case when o.module_id is null then 2 else 0 end)`, 'rank'),
      expectError: mismatch('precedence-det-track-beats-client-module'),
    },
    { name: 'control-module-scope-bit-reversed', payload: mutate(payload, 'when o.module_id is null then 1 else 0 end', 'when o.module_id is null then 0 else 1 end', 'module-bit'), expectError: mismatch('precedence-det-module-wins-all') },
    { name: 'control-null-status-dropped', payload: mutate(payload, 'e.status is null or ', '', 'null-status'), expectError: mismatch('cohort-status-and-audience') },
    { name: 'control-null-valued-interval-falls-back-to-default', payload: mutate(payload, 'case when ov.rank is not null then ov.v else', 'case when ov.rank is not null then coalesce(ov.v, m.refresher_interval_value) else', 'coalesce'), expectError: mismatch('interval-override-with-null-value-drops-row') },
    { name: 'control-never-ignored', payload: mutate(payload, 'where not never and ', 'where ', 'never'), expectError: mismatch('never-override-with-stray-value-still-never') },
    { name: 'control-milliseconds-not-truncated', payload: mutate(payload, "date_trunc('milliseconds', c.completed_at)", 'c.completed_at', 'ms'), expectError: mismatch('boundary-microsecond-tail-truncated-to-ms') },
    { name: 'control-module-match-dropped', payload: mutate(payload, '(o.module_id is null or o.module_id = c.module_id)', 'true', 'module'), expectError: mismatch('override-for-another-module-ignored') },
    { name: 'control-curriculum-match-dropped', payload: mutate(payload, 'o.curriculum_id = c.curriculum_id', 'true', 'curriculum'), expectError: mismatch('override-for-another-curriculum-ignored') },
    { name: 'control-zero-interval-kept', payload: mutate(payload, 'v is not null and v <> 0 and u is not null', 'v is not null and u is not null', 'zero'), expectError: mismatch('module-defaults-without-a-usable-interval-drop-rows') },
    { name: 'control-overdue-at-or-after-due', payload: mutate(payload, 'p_now > due_at', 'p_now >= due_at', 'ge'), expectError: mismatch('boundaries-overdue-due-soon-up-to-date') },
    // (month-plain is the first scenario whose due - now is exactly the window: 1 d)
    { name: 'control-due-soon-strictly-inside-window', payload: mutate(payload, 'due_at - p_now <= p_due_soon_days', 'due_at - p_now < p_due_soon_days', 'lt'), expectError: mismatch('month-plain-jan15-plus-6') },
    { name: 'control-best-state-per-guard', payload: mutate(payload, 'max(case', 'min(case', 'min'), expectError: mismatch('worst-state-per-guard') },
    { name: 'control-superseded-cycles-counted', payload: mutate(payload, 'c.superseded_at is null', 'true', 'superseded'), expectError: mismatch('cycles-superseded-and-incomplete-not-counted') },
    { name: 'control-audience-inverted', payload: mutate(payload, '= p_office', '<> p_office', 'audience'), expectError: 'KPI mismatch [' },
    { name: 'control-revoke-removed', payload: mutate(payload, `revoke all on function ${SIG} from public, anon, authenticated;`, '', 'revoke'), check: realCalls, expectError: 'DENY broken: anon can call training_recert_kpis' },
    { name: 'control-revoke-removed-catalog', payload: mutate(payload, `revoke all on function ${SIG} from public, anon, authenticated;`, '', 'revoke-catalog'), expectError: 'function grants are not service_role only' },

    // ---- function attributes (a SECURITY DEFINER copy would read every completion for a session caller) ----------------------------
    { name: 'control-security-definer', payload: mutate(payload, '\nsecurity invoker\n', '\nsecurity definer\n', 'definer'), expectError: 'function attributes changed' },
    { name: 'control-volatile', payload: mutate(payload, '\nstable\n', '\nvolatile\n', 'volatile'), expectError: 'function attributes changed' },
    { name: 'control-search-path-unpinned', payload: mutate(payload, 'set search_path = public, pg_temp', 'set statement_timeout = 0', 'path'), expectError: 'function attributes changed' },

    // ---- grants (inject: the migration's own revoke/grant would repair a setup-time change) ---------------------------------------
    { name: 'control-opened-to-anon', inject: grantTo('anon'), check: realCalls, expectError: 'DENY broken: anon can call training_recert_kpis' },
    { name: 'control-opened-to-authenticated', inject: grantTo('authenticated'), check: realCalls, expectError: 'DENY broken: authenticated can call training_recert_kpis' },
    { name: 'control-opened-to-public', inject: grantTo('PUBLIC'), expectError: 'function grants are not service_role only' },
    { name: 'control-closed-to-service-role', inject: `REVOKE EXECUTE ON FUNCTION ${SIG} FROM service_role;`, expectError: 'function grants are not service_role only' },
  ],
}
