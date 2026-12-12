// Rejected-caller proofs for 20260924120000_augmentation_reports_security.sql.
//
// The fixture is the PRE-migration world, built from the LIVE prod definitions
// read on 2026-09-24 (pg_policies / pg_get_functiondef): the three augmentation
// policies, is_active_user, is_inspection_supervisor and the three RPC bodies
// the migration restates. The `pre-fix:` arms run WITHOUT the payload and must
// reproduce each exploit — that is what makes the fixture a faithful model and
// the post-fix refusals meaningful rather than refusals of a world we invented.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20260924120000_augmentation_reports_security.sql'
const payload = fs.readFileSync(MIG, 'utf8')
// The migration's own postcondition, re-run after an `inject` sabotage.
const VERIFY = payload.slice(payload.indexOf('DO $verify$'), payload.indexOf('COMMIT;', payload.indexOf('DO $verify$')))

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
// users: 1 supervisor of site 201 · 2 inactive supervisor of 201 · 3 guard
//        4 admin · 5 supervisor of 202 only · 6 alias login (linked to 101)
//        7 SA on 201's roster (no supervisor role) · 8 supervisor with only a
//        live DAR coverage window over 201 (no roster row)
const SUP = 1, INACTIVE = 2, GUARD = 3, ADMIN = 4, OTHER_SUP = 5, ALIAS = 6, SA = 7, COVERING = 8
const SITE_A = id(201), SITE_B = id(202), SITE_C = id(203)
const PERM_LINE = id(501), TEMP_LINE = id(502)
const R_APPROVED = id(601), R_COMPLETED = id(602), R_FORGED = id(603)

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;

CREATE TABLE profiles (id uuid PRIMARY KEY, roles text[], status text);
INSERT INTO profiles VALUES
 ('${id(SUP)}', ARRAY['supervisor'], 'active'),
 ('${id(INACTIVE)}', ARRAY['supervisor'], 'inactive'),
 ('${id(GUARD)}', ARRAY['guard'], 'active'),
 ('${id(ADMIN)}', ARRAY['admin'], 'active'),
 ('${id(OTHER_SUP)}', ARRAY['supervisor'], 'active'),
 ('${id(ALIAS)}', ARRAY['supervisor'], 'active'),
 ('${id(SA)}', ARRAY['sa'], 'active'),
 ('${id(COVERING)}', ARRAY['supervisor'], 'active');
CREATE TABLE employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[], full_name text);
INSERT INTO employees VALUES
 ('${id(101)}', '${id(SUP)}', ARRAY['${id(ALIAS)}'::uuid], 'Supervisor A'),
 ('${id(102)}', '${id(INACTIVE)}', ARRAY[]::uuid[], 'Inactive'),
 ('${id(103)}', '${id(GUARD)}', ARRAY[]::uuid[], 'Guard'),
 ('${id(105)}', '${id(OTHER_SUP)}', ARRAY[]::uuid[], 'Supervisor B'),
 ('${id(107)}', '${id(SA)}', ARRAY[]::uuid[], 'SA'),
 ('${id(108)}', '${id(COVERING)}', ARRAY[]::uuid[], 'Covering');
CREATE TABLE detachments (id uuid PRIMARY KEY, name text);
INSERT INTO detachments VALUES ('${SITE_A}', 'Site A'), ('${SITE_B}', 'Site B'), ('${SITE_C}', 'Site C');
CREATE TABLE detachment_supervisors (employee_id uuid, detachment_id uuid);
INSERT INTO detachment_supervisors VALUES
 ('${id(101)}', '${SITE_A}'), ('${id(102)}', '${SITE_A}'), ('${id(105)}', '${SITE_B}'), ('${id(107)}', '${SITE_A}');
CREATE TABLE dar_supervisor_coverage (
  detachment_id uuid, covering_employee_id uuid, covering_from date, covering_until date, revoked_at timestamptz);
INSERT INTO dar_supervisor_coverage VALUES ('${SITE_A}', '${id(108)}', current_date - 1, current_date + 1, NULL);

CREATE TABLE idof_entries (
  id uuid PRIMARY KEY, detachment_id uuid, post_type text, end_date date, augmentation_report_id uuid);

CREATE TABLE augmentation_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by uuid NOT NULL, detachment_id uuid NOT NULL REFERENCES detachments(id),
  report_date date NOT NULL, shift text NOT NULL CHECK (shift IN ('day','night')),
  augmenting_guard_id uuid, covered_guard_id uuid, reason text NOT NULL, hours numeric,
  photo_urls text[] NOT NULL DEFAULT '{}',
  review_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT augmentation_reports_review_status_check
    CHECK (review_status IN ('pending','approved','rejected','completed')),
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  client_submission_id uuid, end_date date,
  idof_entry_id uuid REFERENCES idof_entries(id) ON DELETE SET NULL,
  report_kind text NOT NULL DEFAULT 'augmentation',
  guards_count integer NOT NULL DEFAULT 1 CHECK (guards_count >= 1),
  completed_at timestamptz, completed_by uuid, last_nudged_at timestamptz,
  CONSTRAINT augmentation_reports_end_after_start_check CHECK (end_date IS NULL OR end_date >= report_date)
);

-- LIVE prod helper bodies (2026-09-24).
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'public' AS $function$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$function$;
CREATE FUNCTION public.is_inspection_supervisor(p_detachment_id uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.detachment_supervisors ds JOIN public.employees e ON ds.employee_id = e.id
    WHERE ds.detachment_id = p_detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)))
  OR EXISTS (
    SELECT 1 FROM public.dar_supervisor_coverage c JOIN public.employees e ON c.covering_employee_id = e.id
    WHERE c.detachment_id = p_detachment_id AND c.revoked_at IS NULL
      AND ((now() AT TIME ZONE 'Asia/Manila')::date BETWEEN c.covering_from AND c.covering_until
        OR ((now() - interval '12 hours') AT TIME ZONE 'Asia/Manila')::date BETWEEN c.covering_from AND c.covering_until)
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
$function$;

-- LIVE prod policies (2026-09-24).
ALTER TABLE augmentation_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY "aug: insert own" ON augmentation_reports FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()));
CREATE POLICY "aug: read scoped" ON augmentation_reports FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']));
CREATE POLICY "aug: admin update" ON augmentation_reports FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'])
  WITH CHECK ((SELECT is_active_user()) AND (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT INSERT, UPDATE, DELETE ON augmentation_reports TO authenticated;

-- LIVE prod RPC bodies before the fix (2026-09-24), service_role only.
CREATE FUNCTION public.set_augmentation_report_end_date(p_report_id uuid, p_end_date date, p_actor uuid)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF p_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
  UPDATE public.augmentation_reports SET end_date = p_end_date, updated_at = now() WHERE id = p_report_id;
  IF r.idof_entry_id IS NOT NULL THEN
    UPDATE public.idof_entries SET end_date = p_end_date WHERE id = r.idof_entry_id;
  END IF;
END $function$;
CREATE FUNCTION public.unapprove_augmentation_report(p_report_id uuid, p_reviewer uuid, p_reason text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF coalesce(btrim(p_reason),'') = '' THEN RAISE EXCEPTION 'reason required'; END IF;
  IF r.idof_entry_id IS NOT NULL THEN DELETE FROM public.idof_entries WHERE id = r.idof_entry_id; END IF;
  UPDATE public.augmentation_reports
    SET idof_entry_id = NULL, review_status = 'rejected', reviewer_notes = p_reason,
        reviewer_id = p_reviewer, reviewed_at = now(), updated_at = now()
    WHERE id = p_report_id;
END $function$;
CREATE FUNCTION public.complete_augmentation_report(p_report_id uuid, p_actor uuid, p_final_end_date date DEFAULT NULL::date)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF p_final_end_date IS NOT NULL AND p_final_end_date <> r.end_date THEN
    IF p_final_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
    UPDATE public.augmentation_reports SET end_date = p_final_end_date WHERE id = p_report_id;
    IF r.idof_entry_id IS NOT NULL THEN
      UPDATE public.idof_entries SET end_date = p_final_end_date WHERE id = r.idof_entry_id;
    END IF;
  END IF;
  UPDATE public.augmentation_reports
    SET review_status = 'completed', completed_at = now(), completed_by = p_actor, updated_at = now()
    WHERE id = p_report_id;
END $function$;
REVOKE EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date) TO service_role;

-- Ledger: one PERMANENT billed line, one genuine temporary line.
INSERT INTO idof_entries VALUES
 ('${PERM_LINE}', '${SITE_A}', 'permanent', NULL, NULL),
 ('${TEMP_LINE}', '${SITE_A}', 'temporary', '2026-09-30', '${R_APPROVED}');
-- Reports seeded by the owner (service path), not through RLS.
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason, review_status, idof_entry_id, completed_at) VALUES
 ('${R_APPROVED}', '${id(SUP)}', '${SITE_A}', '2026-09-20', '2026-09-30', 'day', 'real', 'approved', '${TEMP_LINE}', NULL),
 ('${R_COMPLETED}', '${id(SUP)}', '${SITE_A}', '2026-09-01', '2026-09-05', 'day', 'done', 'completed', NULL, now()),
 -- what the pre-fix policy let any signed-in user write: approved + pointed at the permanent line
 ('${R_FORGED}', '${id(GUARD)}', '${SITE_A}', '2026-09-20', '2026-09-21', 'day', 'forged', 'approved', '${PERM_LINE}', NULL);
`

/** Insert one report as `user` through RLS. `cols` overrides the clean filing. */
function fileAs(user, cols = {}) {
  const row = {
    submitted_by: `'${id(user)}'`, detachment_id: `'${SITE_A}'`, report_date: `'2026-09-24'`,
    shift: `'day'`, reason: `'x'`, ...cols,
  }
  return `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(user)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')});
RESET ROLE;`
}
const RLS = 'new row violates row-level security policy for table "augmentation_reports"'

const asService = (sql) => `SET ROLE service_role;\n${sql}\nRESET ROLE;`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const permLineAlive = `EXISTS (SELECT 1 FROM idof_entries WHERE id = '${PERM_LINE}')`

export default {
  fixture,
  payload,
  arms: [
    // ── Faithfulness: every exploit reproduces against the pre-fix world ─────
    { name: 'pre-fix: a guard files an ALREADY-APPROVED report for a site he has nothing to do with',
      payload: '', check: fileAs(GUARD, { detachment_id: `'${SITE_C}'`, review_status: `'approved'` }), expect: 'pass' },
    { name: 'pre-fix: a filer can point idof_entry_id at a permanent ledger line',
      payload: '', check: fileAs(SUP, { idof_entry_id: `'${PERM_LINE}'` }), expect: 'pass' },
    { name: 'pre-fix: admin Un-approve of the forged report DELETES the permanent line',
      payload: '',
      check: asService(`SELECT unapprove_augmentation_report('${R_FORGED}', '${id(ADMIN)}', 'mistake');`)
        + '\n' + assert(`NOT ${permLineAlive}`, 'permanent line survived'),
      expect: 'pass' },
    { name: 'pre-fix: the end date of a COMPLETED report can still be moved',
      payload: '',
      check: asService(`SELECT set_augmentation_report_end_date('${R_COMPLETED}', '2027-12-31', '${id(SUP)}');`),
      expect: 'pass' },

    // ── Allowed callers (positive arms — each refusal below needs one) ───────
    { name: 'supervisor files a clean pending report for his own site', check: fileAs(SUP), expect: 'pass' },
    { name: 'alias login (linked_user_ids) files for the linked site', check: fileAs(ALIAS), expect: 'pass' },
    { name: 'admin files for any site', check: fileAs(ADMIN, { detachment_id: `'${SITE_C}'` }), expect: 'pass' },
    { name: 'hours inside (0, 24] is accepted', check: fileAs(SUP, { hours: '12' }), expect: 'pass' },

    // ── Rejected callers ─────────────────────────────────────────────────────
    { name: 'REJECT guard (supervises nothing)', check: fileAs(GUARD), expectError: RLS },
    { name: 'REJECT supervisor filing for a site he does not supervise',
      check: fileAs(OTHER_SUP, { detachment_id: `'${SITE_A}'` }), expectError: RLS },
    { name: 'REJECT inactive supervisor', check: fileAs(INACTIVE), expectError: RLS },
    { name: 'REJECT an SA on the roster (the app requires the supervisor role)', check: fileAs(SA), expectError: RLS },
    { name: 'REJECT a supervisor whose only link is a DAR coverage window', check: fileAs(COVERING), expectError: RLS },
    { name: 'pre-fix: the SA on the roster could file', payload: '', check: fileAs(SA), expect: 'pass' },
    { name: 'the coverage window IS live in the fixture — so the refusal above is the policy, not the fixture',
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(COVERING)}","role":"authenticated"}', false);
${assert(`is_inspection_supervisor('${SITE_A}')`, 'coverage fixture is not live')}
RESET ROLE;`, expect: 'pass' },
    { name: 'REJECT filing on someone else\'s behalf',
      check: fileAs(SUP, { submitted_by: `'${id(OTHER_SUP)}'` }), expectError: RLS },
    { name: 'REJECT review_status = approved', check: fileAs(SUP, { review_status: `'approved'` }), expectError: RLS },
    { name: 'REJECT review_status = completed', check: fileAs(ADMIN, { review_status: `'completed'` }), expectError: RLS },
    { name: 'REJECT a pre-set idof_entry_id', check: fileAs(SUP, { idof_entry_id: `'${PERM_LINE}'` }), expectError: RLS },
    { name: 'REJECT a forged reviewer', check: fileAs(SUP, { reviewer_id: `'${id(ADMIN)}'` }), expectError: RLS },
    { name: 'REJECT a forged review timestamp', check: fileAs(SUP, { reviewed_at: 'now()' }), expectError: RLS },
    { name: 'REJECT a forged reviewer note', check: fileAs(SUP, { reviewer_notes: `'ok'` }), expectError: RLS },
    { name: 'REJECT a forged completion', check: fileAs(SUP, { completed_at: 'now()', completed_by: `'${id(ADMIN)}'` }), expectError: RLS },
    { name: 'REJECT hours above 24', check: fileAs(SUP, { hours: '30' }), expectError: 'augmentation_reports_hours_check' },
    { name: 'REJECT zero hours', check: fileAs(SUP, { hours: '0' }), expectError: 'augmentation_reports_hours_check' },

    // ── RPCs ─────────────────────────────────────────────────────────────────
    { name: 'Un-approve of a forged link leaves the permanent line alone (and still unapproves)',
      check: asService(`SELECT unapprove_augmentation_report('${R_FORGED}', '${id(ADMIN)}', 'mistake');`)
        + '\n' + assert(permLineAlive, 'permanent line was deleted')
        + '\n' + assert(`(SELECT review_status FROM augmentation_reports WHERE id = '${R_FORGED}') = 'rejected'`, 'not unapproved'),
      expect: 'pass' },
    { name: 'Un-approve of a genuine report still deletes its own temporary line',
      check: asService(`SELECT unapprove_augmentation_report('${R_APPROVED}', '${id(ADMIN)}', 'mistake');`)
        + '\n' + assert(`NOT EXISTS (SELECT 1 FROM idof_entries WHERE id = '${TEMP_LINE}')`, 'temp line survived'),
      expect: 'pass' },
    { name: 'end date of an approved report still moves, and its own temp line follows',
      check: asService(`SELECT set_augmentation_report_end_date('${R_APPROVED}', '2026-09-25', '${id(SUP)}');`)
        + '\n' + assert(`(SELECT end_date FROM idof_entries WHERE id = '${TEMP_LINE}') = '2026-09-25'`, 'temp line not synced'),
      expect: 'pass' },
    { name: 'REJECT moving the end date of a completed report',
      check: asService(`SELECT set_augmentation_report_end_date('${R_COMPLETED}', '2027-12-31', '${id(SUP)}');`),
      expectError: 'only a pending or approved report can change its end date' },
    { name: 'end-date sync never touches a forged permanent link',
      setup: `UPDATE augmentation_reports SET review_status = 'pending' WHERE id = '${R_FORGED}';`,
      check: asService(`SELECT set_augmentation_report_end_date('${R_FORGED}', '2027-12-31', '${id(SUP)}');`)
        + '\n' + assert(`(SELECT end_date FROM idof_entries WHERE id = '${PERM_LINE}') IS NULL`, 'permanent line end_date moved'),
      expect: 'pass' },
    { name: 'closeout never touches a forged permanent link',
      check: asService(`SELECT complete_augmentation_report('${R_FORGED}', '${id(ADMIN)}', '2027-12-31');`)
        + '\n' + assert(`(SELECT end_date FROM idof_entries WHERE id = '${PERM_LINE}') IS NULL`, 'permanent line end_date moved'),
      expect: 'pass' },
    { name: 'REJECT authenticated calling an RPC directly',
      check: `SET ROLE authenticated;\nSELECT set_augmentation_report_end_date('${R_APPROVED}', '2026-09-25', '${id(SUP)}');`,
      expectError: 'permission denied for function set_augmentation_report_end_date' },
    { name: 'REJECT anon calling an RPC directly',
      check: `SET ROLE anon;\nSELECT unapprove_augmentation_report('${R_APPROVED}', '${id(ADMIN)}', 'x');`,
      expectError: 'permission denied for function unapprove_augmentation_report' },

    // ── Postcondition controls: sabotage AFTER the payload, re-run its check ─
    { name: 'CONTROL postcondition catches the old insert policy coming back',
      inject: `DROP POLICY "aug: insert own" ON augmentation_reports;
CREATE POLICY "aug: insert own" ON augmentation_reports FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()));`,
      check: VERIFY,
      expectError: '4 postcondition(s) failed' },
    { name: 'CONTROL postcondition catches a policy scoped by is_inspection_supervisor (the first draft)',
      inject: `DROP POLICY "aug: insert own" ON augmentation_reports;
CREATE POLICY "aug: insert own" ON augmentation_reports FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND review_status = 'pending'
    AND idof_entry_id IS NULL AND is_inspection_supervisor(detachment_id));`,
      check: VERIFY,
      expectError: '3 postcondition(s) failed' },
    { name: 'CONTROL postcondition catches authenticated regaining EXECUTE',
      inject: `GRANT EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date) TO authenticated;`,
      check: VERIFY,
      expectError: 'authenticated can EXECUTE public.complete_augmentation_report(uuid, uuid, date)' },
  ],
}
