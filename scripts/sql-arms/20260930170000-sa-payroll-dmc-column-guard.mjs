// PR S — sa_payroll_dmcs guard. Throwaway Postgres, LIVE (2026-09-30) policy
// text and the REAL prod role arrays (every SA account is
// ['guard','supervisor','sa'], which the policies' elevated arm treats as a
// reviewer). Proves: (1) pre-fix an SA approves its own and another SA's DMC;
// (2) post-fix NO authenticated session — SA, linked login, field supervisor,
// admin, admin who is also an SA — can change a DMC, and a session INSERT must
// be a blank draft; (3) the service role (the app's Submit and review actions,
// after their server-side gates) and migrations still write.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const SA = 1, SA_LINKED = 2, OTHER_SA = 3, SUPERVISOR = 4, ADMIN = 5, ADMIN_SA = 6
const EMP = 101, OTHER_EMP = 102, ADMIN_EMP = 103
const DMC = 501, OTHER_DMC = 502, ADMIN_DMC = 503, PERIOD = 901, PERIOD2 = 902
const SA_ROLES = `ARRAY['guard','supervisor','sa']`

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[]);
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id uuid NOT NULL,
  payroll_period_id uuid NOT NULL,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','denied')),
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  total_mcdo_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_operation_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_admin_hours numeric(5,2) NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sa_id, payroll_period_id)
);
INSERT INTO public.profiles VALUES
  ('${id(SA)}', ${SA_ROLES}), ('${id(SA_LINKED)}', ${SA_ROLES}), ('${id(OTHER_SA)}', ${SA_ROLES}),
  ('${id(SUPERVISOR)}', ARRAY['guard','supervisor']), ('${id(ADMIN)}', ARRAY['admin']), ('${id(ADMIN_SA)}', ARRAY['sa','admin']);
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY['${id(SA_LINKED)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]),
  ('${id(ADMIN_EMP)}', '${id(ADMIN_SA)}', ARRAY[]::uuid[]);
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id, submitted_at) VALUES
  ('${id(DMC)}', '${id(EMP)}', '${id(PERIOD)}', now()),
  ('${id(OTHER_DMC)}', '${id(OTHER_EMP)}', '${id(PERIOD)}', now()),
  ('${id(ADMIN_DMC)}', '${id(ADMIN_EMP)}', '${id(PERIOD)}', now());

ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
-- Live policy text, prod pg_policies 2026-09-30.
CREATE POLICY "sa_dmc: read own or sa+" ON public.sa_payroll_dmcs FOR SELECT TO authenticated
  USING (((SELECT is_active_user()) AND ((sa_id IN (SELECT employees.id FROM employees WHERE employees.user_id = (SELECT auth.uid())))
    OR ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['sa'::text,'supervisor'::text,'admin'::text]))));
CREATE POLICY "sa_dmc: sa insert own" ON public.sa_payroll_dmcs FOR INSERT TO authenticated
  WITH CHECK (((SELECT is_active_user()) AND ((sa_id IN (SELECT employees.id FROM employees WHERE employees.user_id = (SELECT auth.uid())))
    OR ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['supervisor'::text,'admin'::text]))));
CREATE POLICY "sa_dmc: sa update own / admin any" ON public.sa_payroll_dmcs FOR UPDATE TO authenticated
  USING (((SELECT is_active_user()) AND ((sa_id IN (SELECT employees.id FROM employees WHERE employees.user_id = (SELECT auth.uid())))
    OR ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['supervisor'::text,'admin'::text]))))
  WITH CHECK (((SELECT is_active_user()) AND ((sa_id IN (SELECT employees.id FROM employees WHERE employees.user_id = (SELECT auth.uid())))
    OR ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['supervisor'::text,'admin'::text]))));
CREATE POLICY "sa_dmc: admin delete" ON public.sa_payroll_dmcs FOR DELETE TO authenticated
  USING (((SELECT is_active_user()) AND ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text])));
GRANT SELECT ON public.profiles, public.employees TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_dmcs TO authenticated;
GRANT ALL ON public.sa_payroll_dmcs TO service_role;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const asService = `SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);
DO $t$ BEGIN IF current_user <> 'service_role' THEN RAISE EXCEPTION 'expected service_role, got %', current_user; END IF; END $t$;`
// Positive arms assert the row count, so an RLS filter can never pass silently.
const rows = (sql, n = 1) =>
  `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT; IF c <> ${n} THEN RAISE EXCEPTION 'expected ${n} row(s), got %', c; END IF; END $t$;`
const upd = (dmc, set) => `UPDATE public.sa_payroll_dmcs SET ${set} WHERE id = '${id(dmc)}'`
const approve = (dmc, by) => upd(dmc, `review_status = 'approved', reviewer_id = '${id(by)}', reviewed_at = now()`)
const ins = (saEmp, extraCols = '', extraVals = '') =>
  `INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id${extraCols}) VALUES ('${id(saEmp)}', '${id(PERIOD2)}'${extraVals})`

const NO_SESSION_EDIT = 'Payroll DMCs can only be changed through the app'
const NOT_BLANK = 'Only a blank payroll DMC can be started'

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20260930170000_sa_payroll_dmc_column_guard.sql',
    from: 'CREATE OR REPLACE FUNCTION public.enforce_sa_payroll_dmc_columns',
    to: 'FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_payroll_dmc_columns();',
  },
  arms: [
    // Fixture faithfulness: WITHOUT the guard, a real-role SA approves itself and a peer.
    { name: 'pre-fix: SA self-approves', payload: 'SELECT 1;', check: as(SA) + rows(approve(DMC, SA)), expect: 'pass' },
    { name: "pre-fix: SA approves another SA's DMC", payload: 'SELECT 1;', check: as(SA) + rows(approve(OTHER_DMC, SA)), expect: 'pass' },

    // No authenticated session may change a DMC — whoever it is.
    { name: 'SA cannot approve own', check: as(SA) + approve(DMC, SA), expectError: NO_SESSION_EDIT },
    { name: "SA cannot approve another SA's", check: as(SA) + approve(OTHER_DMC, SA), expectError: NO_SESSION_EDIT },
    { name: 'linked login cannot approve own', check: as(SA_LINKED) + approve(DMC, SA_LINKED), expectError: NO_SESSION_EDIT },
    { name: 'field supervisor cannot approve', check: as(SUPERVISOR) + approve(OTHER_DMC, SUPERVISOR), expectError: NO_SESSION_EDIT },
    { name: "admin session cannot approve another SA's (classification lives in the app)", check: as(ADMIN) + approve(DMC, ADMIN), expectError: NO_SESSION_EDIT },
    { name: 'admin who is also an SA cannot approve own', check: as(ADMIN_SA) + approve(ADMIN_DMC, ADMIN_SA), expectError: NO_SESSION_EDIT },
    { name: 'SA cannot set totals', check: as(SA) + upd(DMC, `total_operation_hours = 99`), expectError: NO_SESSION_EDIT },
    { name: 'SA cannot re-stamp submitted_at', check: as(SA) + upd(DMC, `submitted_at = now()`), expectError: NO_SESSION_EDIT },
    { name: 'SA cannot move its DMC to another period', check: as(SA) + upd(DMC, `payroll_period_id = '${id(PERIOD2)}'`), expectError: NO_SESSION_EDIT },
    { name: "admin session cannot move another SA's DMC into its own ownership", check: as(ADMIN_SA) + upd(OTHER_DMC, `sa_id = '${id(ADMIN_EMP)}', payroll_period_id = '${id(PERIOD2)}'`), expectError: NO_SESSION_EDIT },
    { name: 'SA cannot insert an approved DMC', check: as(SA) + ins(EMP, ', review_status', `, 'approved'`), expectError: NOT_BLANK },
    { name: 'SA cannot insert with totals', check: as(SA) + ins(EMP, ', total_mcdo_hours', ', 12'), expectError: NOT_BLANK },
    { name: 'SA cannot insert already submitted', check: as(SA) + ins(EMP, ', submitted_at', ', now()'), expectError: NOT_BLANK },
    { name: 'admin session cannot insert a pre-approved DMC', check: as(ADMIN) + ins(OTHER_EMP, ', review_status', `, 'approved'`), expectError: NOT_BLANK },

    // Legitimate writes.
    { name: 'SA can still start a blank draft (ensureSaPayrollDmc)', check: as(SA) + rows(ins(EMP)), expect: 'pass' },
    { name: 'no-op UPDATE by a session is harmless', check: as(SA) + rows(upd(DMC, `review_status = review_status`)), expect: 'pass' },
    { name: 'service role submits (app Submit path)', check: asService + rows(upd(DMC, `submitted_at = now(), total_mcdo_hours = 8.5`)), expect: 'pass' },
    { name: 'service role approves (app review path)', check: asService + rows(approve(OTHER_DMC, ADMIN)), expect: 'pass' },
    { name: 'no-JWT caller (migrations) can write', check: rows(upd(DMC, `total_admin_hours = 1`)), expect: 'pass' },
  ],
}
