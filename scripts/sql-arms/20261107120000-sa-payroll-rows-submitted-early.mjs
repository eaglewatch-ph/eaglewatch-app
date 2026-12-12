// scripts/sql-arms/20261107120000-sa-payroll-rows-submitted-early.mjs
// v_sa_payroll_dmc_rows.submitted_early (20261107120000): the PHT (Asia/Manila) calendar date of submitted_at is BEFORE the
// period's last day. It backs the queue's "Submitted early" lens, which also drives bulk Approve's "Select all matching".
//
// The payload is the real migration file. The fixture first installs the PRIOR state (the view exactly as 20260818100000
// created it, its grants, and the authenticated write revoke of 20260922120000), so CREATE OR REPLACE really replaces it and
// "grants / invoker unchanged" is a real comparison, not a fresh create.
//
// Proves: 15:59:59Z on the day before the period end (23:59:59 PHT) = true; 16:00:00Z that day (PHT midnight of the last day)
// = false; on and after the last day = false; null submitted_at = false; no period row = false, never NULL (and no row in the
// view is NULL); the answer is the same whatever the session TimeZone; the first 22 columns keep their names and order with
// submitted_early appended LAST; security_invoker is still on and behaves (an RLS-limited authenticated reader sees only its
// rows); anon has no SELECT; authenticated has SELECT and no write privilege; service_role is unchanged; the ACL is identical.
// Controls (must FAIL): UTC date instead of the PHT date; the coalesce removed; `<=` instead of `<`; the session-zone date
// (`submitted_at::date`); the WITH (security_invoker) clause dropped; an anon SELECT grant injected.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261107120000_sa_payroll_rows_submitted_early.sql'
const PRIOR = 'supabase/migrations/20260818100000_sa_payroll_queue_views.sql'

const payload = fs.readFileSync(MIG, 'utf8')

const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`anchors not found in ${file}: ${from} .. ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
// The prior view, verbatim (its create statement ends at the payroll_periods join).
const PRIOR_VIEW = slice(PRIOR, 'create or replace view public.v_sa_payroll_dmc_rows', 'left join public.payroll_periods p on p.id = d.payroll_period_id;')

// Mutations for the controls. Each throws if its target is absent, so a control can never silently become a no-op.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const utcDate = mutate(payload, /timezone\('Asia\/Manila', d\.submitted_at\)::date/, "(d.submitted_at at time zone 'UTC')::date", 'the Manila date expression')
const sessionDate = mutate(payload, /timezone\('Asia\/Manila', d\.submitted_at\)::date/, 'd.submitted_at::date', 'the Manila date expression')
const noCoalesce = mutate(payload, /coalesce\((timezone\('Asia\/Manila', d\.submitted_at\)::date < p\.end_date), false\)/, '$1', 'the coalesce')
const lessOrEqual = mutate(payload, /::date < p\.end_date/, '::date <= p.end_date', 'the < comparison')
const noInvoker = mutate(payload, /with \(security_invoker = true\) as/, 'as', 'the security_invoker clause')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const E_A = 101, E_B = 102
const P_END = 901 // period ending 2026-11-15
// DMC rows (id numbers). D_NOPERIOD points at a period id that has no row (the real column is NOT NULL + FK, so this is
// the coalesce's defence in depth; the fixture omits the FK to be able to seed it).
const D_BEFORE = 501, D_EDGE_EARLY = 502, D_EDGE_LAST = 503, D_LAST_DAY = 504, D_AFTER = 505, D_NULL_SUBMIT = 506, D_NOPERIOD = 507, D_EARLY_B = 508, D_DRAFT_NOPERIOD = 509

const fixture = `
-- Mimic Supabase: objects created in public are born with every API role granted.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, guard_code text);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, period_code text, start_date date NOT NULL, end_date date NOT NULL, dmc_submission_date date);
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY,
  sa_id uuid NOT NULL,
  payroll_period_id uuid NOT NULL,
  review_status text NOT NULL DEFAULT 'pending',
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  total_mcdo_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_operation_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_admin_hours numeric(5,2) NOT NULL DEFAULT 0
);
INSERT INTO public.employees VALUES ('${id(E_A)}', 'Synthetic A', 'SA-A'), ('${id(E_B)}', 'Synthetic B', 'SA-B');
INSERT INTO public.payroll_periods VALUES ('${id(P_END)}', 'P-2026-11B', '2026-11-01', '2026-11-15', '2026-11-16');
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id, submitted_at) VALUES
  ('${id(D_BEFORE)}',     '${id(E_A)}', '${id(P_END)}', '2026-11-01T01:00:00Z'),
  ('${id(D_EDGE_EARLY)}', '${id(E_A)}', '${id(P_END)}', '2026-11-14T15:59:59Z'),
  ('${id(D_EDGE_LAST)}',  '${id(E_A)}', '${id(P_END)}', '2026-11-14T16:00:00Z'),
  ('${id(D_LAST_DAY)}',   '${id(E_A)}', '${id(P_END)}', '2026-11-15T10:00:00Z'),
  ('${id(D_AFTER)}',      '${id(E_A)}', '${id(P_END)}', '2026-11-20T10:00:00Z'),
  ('${id(D_NULL_SUBMIT)}','${id(E_A)}', '${id(P_END)}', NULL),
  ('${id(D_NOPERIOD)}',   '${id(E_A)}', '${id(999)}',   '2026-11-01T01:00:00Z'),
  ('${id(D_EARLY_B)}',    '${id(E_B)}', '${id(P_END)}', '2026-11-02T01:00:00Z'),
  ('${id(D_DRAFT_NOPERIOD)}', '${id(E_B)}', '${id(999)}', NULL);

-- The PRIOR view and grants (20260818100000, then the authenticated write revoke of 20260922120000).
${PRIOR_VIEW}
grant select on public.v_sa_payroll_dmc_rows to authenticated;
revoke all on public.v_sa_payroll_dmc_rows from anon;
grant all on public.v_sa_payroll_dmc_rows to service_role;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.v_sa_payroll_dmc_rows FROM authenticated;

-- RLS on the base table: an authenticated reader may only see employee A's DMCs. security_invoker makes the view honour it.
GRANT SELECT ON public.employees, public.payroll_periods, public.sa_payroll_dmcs TO authenticated;
ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
CREATE POLICY a_only ON public.sa_payroll_dmcs FOR SELECT TO authenticated USING (sa_id = '${id(E_A)}');
`

const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const V = 'public.v_sa_payroll_dmc_rows'
// IS NOT DISTINCT FROM, so a NULL answer FAILS an expectation of false (a plain "= false" would let NULL slip past the IF NOT).
const early = (dmc, want, why) => assert(`(SELECT submitted_early FROM ${V} WHERE id = '${id(dmc)}') IS NOT DISTINCT FROM ${want}`, `submitted_early for ${why} is not ${want}`)
const REL = `'${V}'::regclass`

// Prior state's column list, ACL and options, captured by the arm's own `setup` (it runs BEFORE the payload), compared after it.
const SNAP = `CREATE TABLE public.view_before AS
  SELECT c.relacl::text AS acl, c.reloptions,
         (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
  FROM pg_class c WHERE c.oid = ${REL};`

// A different session TimeZone must not move the answer: the Manila expression is zone-explicit; a session-zone ::date is not.
const clock = (zone) => `
BEGIN;
SET LOCAL TIME ZONE '${zone}';
${assert(`(TIMESTAMPTZ '2026-01-15 12:00:00+00')::timestamp = '${zone === 'Pacific/Pago_Pago' ? '2026-01-15 01:00:00' : '2026-01-16 02:00:00'}'`, `clock: TimeZone ${zone} did not apply`)}
${early(D_EDGE_EARLY, 'true', `15:59:59Z under ${zone}`)}
${early(D_EDGE_LAST, 'false', `16:00:00Z under ${zone}`)}
${early(D_LAST_DAY, 'false', `the last day under ${zone}`)}
${early(D_BEFORE, 'true', `an early row under ${zone}`)}
ROLLBACK;`
const clockCheck = ['Pacific/Pago_Pago', 'Pacific/Kiritimati'].map(clock).join('\n')

const dateArms = [
  early(D_EDGE_EARLY, 'true', '15:59:59Z on the day before the end (23:59:59 PHT)'),
  early(D_EDGE_LAST, 'false', '16:00:00Z on the day before the end (PHT midnight of the last day)'),
  early(D_LAST_DAY, 'false', 'a submit on the last day'),
  early(D_AFTER, 'false', 'a submit after the last day'),
  early(D_BEFORE, 'true', 'a submit days before the end'),
  early(D_NULL_SUBMIT, 'false', 'a null submitted_at'),
  early(D_NOPERIOD, 'false', 'a row with no period row'),
  early(D_DRAFT_NOPERIOD, 'false', 'a draft with no period row'),
].join('\n')
const noNulls = assert(`NOT EXISTS (SELECT 1 FROM ${V} WHERE submitted_early IS NULL)`, 'some row has a NULL submitted_early')

const invokerCheck = assert(`(SELECT coalesce(reloptions, '{}') @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = ${REL})`, 'security_invoker is not on')
// Behaviour, not just the option: an authenticated reader under RLS sees only employee A's 7 rows, none of B's.
const rlsCheck = `SET ROLE authenticated;
${assert(`(SELECT count(*) FROM ${V}) = 7 AND NOT EXISTS (SELECT 1 FROM ${V} WHERE sa_id = '${id(E_B)}')`, 'the view does not honour the caller RLS (not security_invoker)')}
RESET ROLE;`
const privCheck = `${assert(`NOT has_table_privilege('anon', ${REL}, 'SELECT')`, 'anon has SELECT')}
${assert(`NOT has_any_column_privilege('anon', ${REL}, 'SELECT')`, 'anon has a column SELECT')}
${assert(`has_table_privilege('authenticated', ${REL}, 'SELECT')`, 'authenticated lacks SELECT')}
${assert(`NOT (has_table_privilege('authenticated', ${REL}, 'INSERT') OR has_table_privilege('authenticated', ${REL}, 'UPDATE') OR has_table_privilege('authenticated', ${REL}, 'DELETE') OR has_table_privilege('authenticated', ${REL}, 'TRUNCATE'))`, 'authenticated has a write privilege')}
${assert(`has_table_privilege('service_role', ${REL}, 'SELECT')`, 'service_role lacks SELECT')}`

export default {
  fixture,
  payload,
  arms: [
    // ---- the column ----
    { name: '23:59:59 PHT the day before the end = true; 16:00:00Z (PHT midnight of the last day) = false; on / after the last day = false; null submit = false; no period row = false', check: `${dateArms}\n${noNulls}`, expect: 'pass' },
    { name: 'the answer is the same whatever the session TimeZone (Pago_Pago and Kiritimati, rolled back)', check: clockCheck, expect: 'pass' },
    { name: 'the first columns keep their names and order; submitted_early is appended LAST (boolean)', setup: SNAP,
      check: `${assert(`(SELECT cols FROM public.view_before) = (SELECT (array_agg(a.attname::text ORDER BY a.attnum))[1:array_length(b.cols, 1)] FROM pg_attribute a, public.view_before b WHERE a.attrelid = ${REL} AND a.attnum > 0 AND NOT a.attisdropped GROUP BY b.cols)`, 'the prior columns moved or were renamed')}
        ${assert(`(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = ${REL} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum DESC LIMIT 1) = 'submitted_early'`, 'submitted_early is not the last column')}
        ${assert(`(SELECT count(*) FROM pg_attribute a WHERE a.attrelid = ${REL} AND a.attnum > 0 AND NOT a.attisdropped) = (SELECT array_length(cols, 1) FROM public.view_before) + 1`, 'the replacement added or dropped more than one column')}
        ${assert(`(SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = ${REL} AND attname = 'submitted_early') = 'boolean'`, 'submitted_early is not boolean')}`,
      expect: 'pass' },

    // ---- security ----
    { name: 'security_invoker is still on, and an RLS-limited authenticated reader sees only its own rows', check: `${invokerCheck}\n${rlsCheck}`, expect: 'pass' },
    { name: 'anon has no SELECT; authenticated has SELECT and no write; service_role has SELECT', check: privCheck, expect: 'pass' },
    { name: 'the ACL and the rest of the reloptions are exactly the prior ones (a replace touched no grant)', setup: SNAP,
      check: `${assert(`(SELECT relacl::text FROM pg_class WHERE oid = ${REL}) IS NOT DISTINCT FROM (SELECT acl FROM public.view_before)`, 'the ACL changed')}
        ${assert(`(SELECT reloptions FROM pg_class WHERE oid = ${REL}) IS NOT DISTINCT FROM (SELECT reloptions FROM public.view_before)`, 'reloptions changed')}`,
      expect: 'pass' },

    // ---- controls: each mutated payload MUST be caught ----
    { name: 'CONTROL: a UTC date instead of the PHT date is caught (16:00:00Z reads true)', payload: utcDate, check: early(D_EDGE_LAST, 'false', '16:00:00Z on the day before the end (PHT midnight of the last day)'), expectError: 'is not false' },
    { name: 'CONTROL: a UTC date instead of the PHT date is caught (the 15:59:59Z edge is not wrongly shifted either way)', payload: utcDate, check: dateArms, expectError: 'is not' },
    { name: 'CONTROL: without the coalesce a row with no period row reads NULL (caught)', payload: noCoalesce, check: early(D_NOPERIOD, 'false', 'a row with no period row'), expectError: 'is not false' },
    { name: 'CONTROL: without the coalesce the no-NULL sweep catches it', payload: noCoalesce, check: noNulls, expectError: 'some row has a NULL submitted_early' },
    { name: 'CONTROL: without the coalesce a null submitted_at reads NULL (caught)', payload: noCoalesce, check: early(D_NULL_SUBMIT, 'false', 'a null submitted_at'), expectError: 'is not false' },
    { name: 'CONTROL: <= instead of < makes a submit on the last day early (caught)', payload: lessOrEqual, check: early(D_LAST_DAY, 'false', 'a submit on the last day'), expectError: 'is not false' },
    { name: 'CONTROL: a session-zone ::date is caught by the clock arm', payload: sessionDate, check: clockCheck, expectError: 'is not' },
    { name: 'CONTROL: dropping WITH (security_invoker) is caught by the option check', payload: noInvoker, check: invokerCheck, expectError: 'security_invoker is not on' },
    { name: 'CONTROL: dropping WITH (security_invoker) is caught by the RLS behaviour check', payload: noInvoker, check: rlsCheck, expectError: 'does not honour the caller RLS' },
    { name: 'CONTROL: an anon SELECT grant is caught', inject: `GRANT SELECT ON ${V} TO anon;`, check: privCheck, expectError: 'anon has SELECT' },
    { name: 'CONTROL: an authenticated write grant is caught', inject: `GRANT UPDATE ON ${V} TO authenticated;`, check: privCheck, expectError: 'authenticated has a write privilege' },
  ],
}
