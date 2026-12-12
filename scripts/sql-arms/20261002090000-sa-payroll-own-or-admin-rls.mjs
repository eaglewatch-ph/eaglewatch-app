// PR 0 — SA payroll own-or-admin RLS + linked logins. Throwaway Postgres, LIVE
// (prod pg_policies 2026-10-02) policy text and the REAL prod role arrays (every
// SA account is ['guard','supervisor','sa']). Proves:
//   (1) pre-fix a linked login is blind to its own rows and cannot start its own
//       DMC; any SA / field supervisor reads every DMC and writes overrides into
//       ANOTHER SA's DMC; the override replace-DELETE silently deletes nothing;
//   (2) post-fix: the five SOURCE tables admit own (primary OR linked login) and
//       keep their admin/supervisor arm; sa_payroll_dmcs and
//       sa_payroll_cell_overrides admit ONLY own (primary OR linked) or admin —
//       an SA or field supervisor sees and writes nothing of another SA's; the
//       new override DELETE works for own/admin; override writes are refused on
//       a submitted or approved DMC (the dmc-lock.ts rule) for everyone.
// The PR S column-guard trigger is deliberately absent: these arms judge the
// policies alone (in prod the trigger additionally refuses every session UPDATE).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const A = 1, B = 2, OTHER = 3, SUP = 4, ADMIN = 5
const EMP = 101, OTHER_EMP = 102
const DMC = 501, OTHER_DMC = 502, SUBMITTED_DMC = 503, APPROVED_DMC = 504, DENIED_DMC = 505
const PERIOD = 901, PERIOD2 = 902, PERIOD3 = 903, PERIOD4 = 904, PERIOD5 = 905
const SA_ROLES = `ARRAY['guard','supervisor','sa']`
const SOURCES = ['sa_soundoffs', 'sa_inspections_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_sp', 'sa_inspections_planet_sports_det']

const roles = `(SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid()))`
const ownPrimary = (col) => `(${col} IN (SELECT employees.id FROM employees WHERE employees.user_id = (SELECT auth.uid())))`

// Verbatim shape of prod pg_policies, 2026-10-02 (unchanged since 2026-09-30).
const livePolicies = `
CREATE POLICY "sa_soundoffs: read own or admin" ON sa_soundoffs FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['admin'::text,'supervisor'::text])));
CREATE POLICY "sa_inspections_sp: read own or higher" ON sa_inspections_sp FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['admin'::text,'supervisor'::text])));
CREATE POLICY "sa_inspections_det: read own or higher" ON sa_inspections_det FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['admin'::text,'supervisor'::text])));
CREATE POLICY "sa_inspections_planet_sports_sp: read own or higher" ON sa_inspections_planet_sports_sp FOR SELECT TO public
  USING ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['admin'::text,'supervisor'::text]));
CREATE POLICY "sa_inspections_planet_sports_det: read own or higher" ON sa_inspections_planet_sports_det FOR SELECT TO public
  USING ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['admin'::text,'supervisor'::text]));
CREATE POLICY "sa_dmc: read own or sa+" ON sa_payroll_dmcs FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (${ownPrimary('sa_id')} OR (${roles} && ARRAY['sa'::text,'supervisor'::text,'admin'::text])));
CREATE POLICY "sa_dmc: sa insert own" ON sa_payroll_dmcs FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (${ownPrimary('sa_id')} OR (${roles} && ARRAY['supervisor'::text,'admin'::text])));
CREATE POLICY "sa_dmc: sa update own / admin any" ON sa_payroll_dmcs FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (${ownPrimary('sa_id')} OR (${roles} && ARRAY['supervisor'::text,'admin'::text])))
  WITH CHECK ((SELECT is_active_user()) AND (${ownPrimary('sa_id')} OR (${roles} && ARRAY['supervisor'::text,'admin'::text])));
CREATE POLICY "sa_dmc: admin delete" ON sa_payroll_dmcs FOR DELETE TO authenticated
  USING ((SELECT is_active_user()) AND (${roles} && ARRAY['admin'::text]));
CREATE POLICY "sa_dmc_override: read own or sa+" ON sa_payroll_cell_overrides FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND ((payroll_dmc_id IN (SELECT sa_payroll_dmcs.id FROM sa_payroll_dmcs WHERE ${ownPrimary('sa_payroll_dmcs.sa_id')}))
    OR (${roles} && ARRAY['sa'::text,'supervisor'::text,'admin'::text])));
CREATE POLICY "sa_dmc_override: sa insert own" ON sa_payroll_cell_overrides FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND ((edited_by = (SELECT auth.uid())) AND (payroll_dmc_id IN (SELECT sa_payroll_dmcs.id FROM sa_payroll_dmcs
    WHERE (${ownPrimary('sa_payroll_dmcs.sa_id')} OR (${roles} && ARRAY['supervisor'::text,'admin'::text]))))));
`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[]);
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
INSERT INTO public.profiles VALUES
  ('${id(A)}', ${SA_ROLES}), ('${id(B)}', ${SA_ROLES}), ('${id(OTHER)}', ${SA_ROLES}),
  ('${id(SUP)}', ARRAY['guard','supervisor']), ('${id(ADMIN)}', ARRAY['admin']);
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(A)}', ARRAY['${id(B)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER)}', ARRAY[]::uuid[]);
${SOURCES.map((t, i) => `
CREATE TABLE public.${t} (id uuid PRIMARY KEY, sa_id uuid, submitted_by uuid, deleted_at timestamptz);
INSERT INTO public.${t} VALUES ('${id(600 + i)}', '${id(EMP)}', '${id(A)}', NULL), ('${id(700 + i)}', '${id(OTHER_EMP)}', '${id(OTHER)}', NULL);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;`).join('')}
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL, payroll_period_id uuid NOT NULL,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','denied')),
  submitted_at timestamptz, UNIQUE (sa_id, payroll_period_id));
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id, review_status, submitted_at) VALUES
  ('${id(DMC)}', '${id(EMP)}', '${id(PERIOD)}', 'pending', NULL),
  ('${id(OTHER_DMC)}', '${id(OTHER_EMP)}', '${id(PERIOD)}', 'pending', NULL),
  ('${id(SUBMITTED_DMC)}', '${id(EMP)}', '${id(PERIOD3)}', 'pending', now()),
  ('${id(APPROVED_DMC)}', '${id(EMP)}', '${id(PERIOD4)}', 'approved', now()),
  ('${id(DENIED_DMC)}', '${id(EMP)}', '${id(PERIOD5)}', 'denied', now());
ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.sa_payroll_cell_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payroll_dmc_id uuid NOT NULL, cell_date date NOT NULL,
  cell_hour_start time NOT NULL, override_value text NOT NULL, edited_by uuid NOT NULL);
INSERT INTO public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start, override_value, edited_by) VALUES
  ('${id(DMC)}', '2026-05-02', '08:00', 'Admin', '${id(A)}'),
  ('${id(OTHER_DMC)}', '2026-05-02', '08:00', 'Admin', '${id(OTHER)}'),
  ('${id(SUBMITTED_DMC)}', '2026-05-02', '08:00', 'Admin', '${id(A)}'),
  ('${id(APPROVED_DMC)}', '2026-05-02', '08:00', 'Admin', '${id(A)}'),
  ('${id(DENIED_DMC)}', '2026-05-02', '08:00', 'Admin', '${id(A)}');
ALTER TABLE public.sa_payroll_cell_overrides ENABLE ROW LEVEL SECURITY;
${livePolicies}
GRANT SELECT ON public.profiles, public.employees TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${SOURCES.map((t) => `public.${t}`).join(', ')}, public.sa_payroll_dmcs, public.sa_payroll_cell_overrides TO authenticated;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const count = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${sql}) q; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n}, got %', c; END IF; END $t$;`
// Write arms assert the row count, so an RLS filter can never pass silently.
const rows = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n} row(s), got %', c; END IF; END $t$;`

const ownSources = SOURCES.map((t) => count(`SELECT 1 FROM ${t} WHERE sa_id = '${id(EMP)}'`, 1, `${t} own`)).join('\n')
const otherSourcesHidden = SOURCES.map((t) => count(`SELECT 1 FROM ${t} WHERE sa_id = '${id(OTHER_EMP)}'`, 0, `${t} other`)).join('\n')
const allSources = SOURCES.map((t) => count(`SELECT 1 FROM ${t}`, 2, `${t} all`)).join('\n')
const dmcSeen = (n, label) => count(`SELECT 1 FROM sa_payroll_dmcs`, n, `${label} dmcs`)
const ovSeen = (n, label) => count(`SELECT 1 FROM sa_payroll_cell_overrides`, n, `${label} overrides`)
const ovIns = (dmc, by, date = '2026-05-03') =>
  `INSERT INTO sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start, override_value, edited_by) VALUES ('${id(dmc)}', '${date}', '09:00', 'Admin', '${id(by)}')`
const ovDel = (dmc) => `DELETE FROM sa_payroll_cell_overrides WHERE payroll_dmc_id = '${id(dmc)}'`
const dmcIns = (emp, period) => `INSERT INTO sa_payroll_dmcs (sa_id, payroll_period_id) VALUES ('${id(emp)}', '${id(period)}')`
const dmcUpd = (dmc) => `UPDATE sa_payroll_dmcs SET review_status = review_status WHERE id = '${id(dmc)}'`
const RLS = 'new row violates row-level security policy'
const NEW_PERIOD = 906
// A linked login's profile carries its OWN roles; without `supervisor` the
// pre-fix source/DMC arms see nothing of the SA it belongs to. (Prod 2026-10-02:
// no SA has a linked login yet — this closes the gap before the first one.)
const B_PLAIN = `UPDATE profiles SET roles = ARRAY['sa'] WHERE id = '${id(B)}';`

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261002090000_sa_payroll_own_or_admin_rls.sql',
    from: '-- BEGIN POLICIES',
    to: '-- END POLICIES',
  },
  arms: [
    // ── Fixture faithfulness: the live policies reproduce every gap. ──
    { name: 'pre-fix: linked login is blind to its own sound-offs', setup: B_PLAIN, payload: 'SELECT 1;',
      check: as(B) + count(`SELECT 1 FROM sa_soundoffs WHERE sa_id = '${id(EMP)}'`, 1, 'sa_soundoffs own'),
      expectError: 'sa_soundoffs own: expected 1, got 0' },
    { name: 'pre-fix: linked login cannot start its own DMC', setup: B_PLAIN, payload: 'SELECT 1;',
      check: as(B) + dmcIns(EMP, NEW_PERIOD), expectError: RLS },
    { name: "pre-fix: an SA reads every SA's DMCs", payload: 'SELECT 1;',
      check: as(OTHER) + dmcSeen(1, 'other SA'), expectError: 'other SA dmcs: expected 1, got 5' },
    { name: "pre-fix: a field supervisor writes into another SA's DMC", payload: 'SELECT 1;',
      check: as(SUP) + rows(ovIns(DMC, SUP), 1, 'sup insert'), expect: 'pass' },
    { name: 'pre-fix: the override replace-DELETE silently deletes nothing', payload: 'SELECT 1;',
      check: as(A) + rows(ovDel(DMC), 0, 'own delete'), expect: 'pass' },

    // ── Source tables: alias added, elevated arm kept. ──
    { name: 'linked login sees own rows on every source', check: as(B) + ownSources, expect: 'pass' },
    { name: 'primary login still sees own rows on every source', check: as(A) + ownSources, expect: 'pass' },
    { name: "sources keep their supervisor arm (every SA carries supervisor)",
      // Every SA carries `supervisor`, so the KEPT elevated arm still shows them all —
      // proves the source arm was not narrowed (owner decision: sources unchanged).
      check: as(B) + allSources, expect: 'pass' },
    { name: 'linked login without the supervisor role sees own source rows only',
      setup: B_PLAIN,
      check: as(B) + otherSourcesHidden + ownSources, expect: 'pass' },
    { name: 'field supervisor still sees every source row', check: as(SUP) + allSources, expect: 'pass' },

    // ── sa_payroll_dmcs: own (primary/linked) or admin only. ──
    { name: 'SA sees only own DMCs', check: as(A) + dmcSeen(4, 'SA'), expect: 'pass' },
    { name: 'linked login sees only own DMCs', check: as(B) + dmcSeen(4, 'linked'), expect: 'pass' },
    { name: "another SA sees only its own DMC", check: as(OTHER) + dmcSeen(1, 'other SA'), expect: 'pass' },
    { name: 'field supervisor sees no DMC', check: as(SUP) + dmcSeen(0, 'supervisor'), expect: 'pass' },
    { name: 'admin sees every DMC', check: as(ADMIN) + dmcSeen(5, 'admin'), expect: 'pass' },
    { name: 'linked login starts its own DMC', check: as(B) + rows(dmcIns(EMP, NEW_PERIOD), 1, 'dmc insert'), expect: 'pass' },
    { name: "SA cannot start another SA's DMC", check: as(A) + dmcIns(OTHER_EMP, NEW_PERIOD), expectError: RLS },
    { name: "field supervisor cannot start an SA's DMC", check: as(SUP) + dmcIns(EMP, NEW_PERIOD), expectError: RLS },
    { name: "admin can start an SA's DMC", check: as(ADMIN) + rows(dmcIns(EMP, NEW_PERIOD), 1, 'admin insert'), expect: 'pass' },
    { name: 'linked login reaches its own DMC for UPDATE', check: as(B) + rows(dmcUpd(DMC), 1, 'own update'), expect: 'pass' },
    { name: "SA cannot reach another SA's DMC for UPDATE (0 rows)", check: as(A) + rows(dmcUpd(OTHER_DMC), 0, 'other update'), expect: 'pass' },
    { name: 'field supervisor cannot reach any DMC for UPDATE (0 rows)', check: as(SUP) + rows(dmcUpd(DMC), 0, 'sup update'), expect: 'pass' },

    // ── sa_payroll_cell_overrides: own or admin; lock rule on writes. ──
    { name: 'SA sees only own overrides', check: as(A) + ovSeen(4, 'SA'), expect: 'pass' },
    { name: 'linked login sees own overrides', check: as(B) + ovSeen(4, 'linked'), expect: 'pass' },
    { name: 'field supervisor sees no override', check: as(SUP) + ovSeen(0, 'supervisor'), expect: 'pass' },
    { name: 'admin sees every override', check: as(ADMIN) + ovSeen(5, 'admin'), expect: 'pass' },
    { name: 'linked login saves an override as itself', check: as(B) + rows(ovIns(DMC, B), 1, 'linked insert'), expect: 'pass' },
    { name: 'override insert still requires edited_by = caller', check: as(B) + ovIns(DMC, A), expectError: RLS },
    { name: "SA cannot write into another SA's DMC", check: as(A) + ovIns(OTHER_DMC, A), expectError: RLS },
    { name: "field supervisor cannot write into an SA's DMC", check: as(SUP) + ovIns(DMC, SUP), expectError: RLS },
    { name: "admin can write into an SA's draft DMC", check: as(ADMIN) + rows(ovIns(DMC, ADMIN), 1, 'admin insert'), expect: 'pass' },
    { name: 'linked login replaces an override first saved by the primary login',
      check: as(B) + rows(ovDel(DMC), 1, 'linked delete'), expect: 'pass' },
    { name: "SA cannot delete another SA's override (0 rows)", check: as(A) + rows(ovDel(OTHER_DMC), 0, 'other delete'), expect: 'pass' },
    { name: 'field supervisor cannot delete an override (0 rows)', check: as(SUP) + rows(ovDel(DMC), 0, 'sup delete'), expect: 'pass' },
    { name: "admin can delete an override on an SA's draft", check: as(ADMIN) + rows(ovDel(DMC), 1, 'admin delete'), expect: 'pass' },
    { name: 'denied DMC stays editable (sent back)', check: as(A) + rows(ovIns(DENIED_DMC, A), 1, 'denied insert') + rows(ovDel(DENIED_DMC), 2, 'denied delete'), expect: 'pass' },
    { name: 'no override write on a submitted DMC (SA)', check: as(A) + ovIns(SUBMITTED_DMC, A), expectError: RLS },
    { name: 'no override write on an approved DMC (admin)', check: as(ADMIN) + ovIns(APPROVED_DMC, ADMIN), expectError: RLS },
    { name: 'no override delete on a submitted or approved DMC (0 rows)',
      check: as(ADMIN) + rows(ovDel(SUBMITTED_DMC), 0, 'submitted delete') + rows(ovDel(APPROVED_DMC), 0, 'approved delete'), expect: 'pass' },
  ],
}
