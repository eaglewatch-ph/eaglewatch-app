// PR 0 — saveCellOverride's replace step as ONE statement. Before, the action
// cleared the hour range and inserted in two PostgREST calls; once the override
// DELETE policy (20261002090000) made the clear real, a failed insert would
// leave the cell with NO label. The RPC is SECURITY INVOKER, so the REAL
// policies from 20261002090000 (loaded from the file below, not copied) and the
// UNIQUE cell key from 20261002090100 still judge every row. Proves:
//   (1) a replace swaps the range atomically and writes edited_by = caller;
//   (2) a failure mid-call (unique conflict) leaves the old label in place;
//   (3) RLS still applies — another SA, a field supervisor and a locked DMC are
//       refused, and the caller's edited_by cannot be spoofed;
//   (4) the function is closed to anon and open to authenticated.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const A = 1, OTHER = 3, SUP = 4, ADMIN = 5
const EMP = 101, OTHER_EMP = 102
const DMC = 501, OTHER_DMC = 502, SUBMITTED_DMC = 503
const SA_ROLES = `ARRAY['guard','supervisor','sa']`

const policies = (() => {
  const sql = readFileSync('supabase/migrations/20261002090000_sa_payroll_own_or_admin_rls.sql', 'utf8')
  const body = sql.slice(sql.indexOf('-- BEGIN POLICIES'), sql.indexOf('-- END POLICIES'))
  // Only the two payroll tables exist in this fixture.
  return body.slice(body.indexOf('-- ── sa_payroll_dmcs'))
})()

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[]);
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
INSERT INTO public.profiles VALUES ('${id(A)}', ${SA_ROLES}), ('${id(OTHER)}', ${SA_ROLES}),
  ('${id(SUP)}', ARRAY['guard','supervisor']), ('${id(ADMIN)}', ARRAY['admin']);
INSERT INTO public.employees VALUES ('${id(EMP)}', '${id(A)}', ARRAY[]::uuid[]), ('${id(OTHER_EMP)}', '${id(OTHER)}', ARRAY[]::uuid[]);
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL, payroll_period_id uuid NOT NULL,
  review_status text NOT NULL DEFAULT 'pending', submitted_at timestamptz);
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id, review_status, submitted_at) VALUES
  ('${id(DMC)}', '${id(EMP)}', '${id(901)}', 'pending', NULL),
  ('${id(OTHER_DMC)}', '${id(OTHER_EMP)}', '${id(901)}', 'pending', NULL),
  ('${id(SUBMITTED_DMC)}', '${id(EMP)}', '${id(902)}', 'pending', now());
CREATE TABLE public.sa_payroll_cell_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payroll_dmc_id uuid NOT NULL, cell_date date NOT NULL,
  cell_hour_start time NOT NULL, cell_hour_end time NOT NULL, original_value text, override_value text NOT NULL,
  reason text NOT NULL, edited_by uuid NOT NULL, edited_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX sa_payroll_cell_overrides_cell_key ON public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start);
INSERT INTO public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start, cell_hour_end, override_value, reason, edited_by) VALUES
  ('${id(DMC)}', '2026-05-02', '08:00', '09:00', 'OLD', 'r', '${id(A)}'),
  ('${id(DMC)}', '2026-05-02', '09:00', '10:00', 'OLD', 'r', '${id(A)}'),
  ('${id(DMC)}', '2026-05-02', '12:00', '13:00', 'KEEP', 'r', '${id(A)}'),
  ('${id(OTHER_DMC)}', '2026-05-02', '08:00', '09:00', 'OTHER', 'r', '${id(OTHER)}'),
  ('${id(SUBMITTED_DMC)}', '2026-05-02', '08:00', '09:00', 'FROZEN', 'r', '${id(A)}');
ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_payroll_cell_overrides ENABLE ROW LEVEL SECURITY;
${policies}
GRANT SELECT ON public.profiles, public.employees TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_dmcs, public.sa_payroll_cell_overrides TO authenticated;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const replace = (dmc, start, end, value = 'NEW') =>
  `SELECT public.sa_payroll_replace_cell_overrides('${id(dmc)}', '2026-05-02', ${start}, ${end}, 'DAY', '${value}', 'covered');`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const labels = (dmc) =>
  `(SELECT string_agg(to_char(cell_hour_start, 'HH24') || '=' || override_value, ',' ORDER BY cell_hour_start) FROM public.sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(dmc)}')`
const RLS = 'new row violates row-level security policy'
const resetRole = 'RESET ROLE;'

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261002090200_sa_payroll_replace_cell_overrides.sql',
    from: 'CREATE OR REPLACE FUNCTION public.sa_payroll_replace_cell_overrides',
    to: 'GRANT EXECUTE ON FUNCTION public.sa_payroll_replace_cell_overrides(uuid, date, integer, integer, text, text, text) TO authenticated;',
  },
  arms: [
    { name: 'replaces the range in one call, as the caller',
      check: as(A) + replace(DMC, 8, 11) + resetRole +
        assert(`${labels(DMC)} = '08=NEW,09=NEW,10=NEW,12=KEEP'`, 'wrong labels after replace') +
        assert(`(SELECT bool_and(edited_by = '${id(A)}') FROM public.sa_payroll_cell_overrides WHERE override_value = 'NEW')`, 'edited_by not the caller') +
        assert(`(SELECT original_value FROM public.sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(DMC)}' AND cell_hour_start = '08:00') = 'DAY'`, 'original_value not on the first hour') +
        assert(`(SELECT count(*) FROM public.sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(DMC)}' AND cell_hour_start = '09:00' AND original_value IS NULL) = 1`, 'original_value leaked past the first hour'),
      expect: 'pass' },
    { name: 'a range ending at midnight is stored as 24:00',
      check: as(A) + replace(DMC, 23, 24) + resetRole +
        assert(`(SELECT cell_hour_end FROM public.sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(DMC)}' AND cell_hour_start = '23:00') = '24:00'::time`, 'end hour wrong'),
      expect: 'pass' },
    { name: 'a failure mid-call keeps the old labels (atomic)',
      // The insert fails after the DELETE already ran (a transient error, or a
      // concurrent save winning the UNIQUE cell key) — forced here by a trigger.
      setup: `CREATE FUNCTION public.boom() RETURNS trigger LANGUAGE plpgsql AS $b$ BEGIN
        IF NEW.cell_hour_start = '09:00' THEN RAISE EXCEPTION 'insert failed mid-call'; END IF; RETURN NEW; END $b$;
        CREATE TRIGGER boom BEFORE INSERT ON public.sa_payroll_cell_overrides FOR EACH ROW EXECUTE FUNCTION public.boom();`,
      check: as(A) + `DO $t$ BEGIN PERFORM public.sa_payroll_replace_cell_overrides('${id(DMC)}', '2026-05-02', 8, 10, 'DAY', 'NEW', 'covered');
          RAISE EXCEPTION 'expected the call to fail';
        EXCEPTION WHEN others THEN IF SQLERRM <> 'insert failed mid-call' THEN RAISE; END IF; END $t$;` + resetRole +
        assert(`${labels(DMC)} = '08=OLD,09=OLD,12=KEEP'`, 'old labels lost after a failed replace'),
      expect: 'pass' },
    { name: "SA cannot replace on another SA's DMC", check: as(A) + replace(OTHER_DMC, 8, 9), expectError: RLS },
    { name: "field supervisor cannot replace on an SA's DMC", check: as(SUP) + replace(DMC, 8, 9), expectError: RLS },
    { name: 'nobody replaces on a submitted DMC', check: as(ADMIN) + replace(SUBMITTED_DMC, 8, 9), expectError: RLS },
    { name: "the refused call left the other SA's label alone",
      check: as(A) + `DO $t$ BEGIN PERFORM public.sa_payroll_replace_cell_overrides('${id(OTHER_DMC)}', '2026-05-02', 8, 9, 'DAY', 'NEW', 'r');
        EXCEPTION WHEN insufficient_privilege THEN NULL; END $t$;` + resetRole +
        assert(`${labels(OTHER_DMC)} = '08=OTHER'`, 'label of the other SA changed'),
      expect: 'pass' },
    { name: "admin replaces on an SA's draft", check: as(ADMIN) + replace(DMC, 8, 9, 'ADMIN') + resetRole +
        assert(`${labels(DMC)} = '08=ADMIN,09=OLD,12=KEEP'`, 'admin replace wrong'), expect: 'pass' },
    { name: 'rejects an empty or out-of-day range', check: as(A) + replace(DMC, 9, 9), expectError: 'Invalid hour range' },
    { name: 'rejects a range past midnight', check: as(A) + replace(DMC, 20, 25), expectError: 'Invalid hour range' },
    { name: 'anon cannot call it',
      check: `SET ROLE anon; SELECT public.sa_payroll_replace_cell_overrides('${id(DMC)}', '2026-05-02', 8, 9, NULL, 'X', 'r');`,
      expectError: 'permission denied for function sa_payroll_replace_cell_overrides' },
  ],
}
