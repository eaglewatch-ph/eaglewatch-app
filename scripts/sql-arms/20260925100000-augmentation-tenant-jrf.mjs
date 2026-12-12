// Proofs for 20260925100000_augmentation_tenant_jrf.sql.
//
// The fixture is the PRE-migration world: augmentation_reports WITHOUT
// tenant_name/jrf_signed_on, the LIVE prod "aug: insert own" / "aug: admin
// update" RLS policies (from 20260924120000, unchanged since), and the LIVE
// prod approve_augmentation_report body (hardcoded post_assignment =
// 'General', read via pg_get_functiondef on 2026-09-24) — so a `payload: ''`
// pre-fix arm proves the exploit/gap reproduces in the world this migration
// actually starts from, not a world this file invented.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20260925100000_augmentation_tenant_jrf.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const VERIFY = payload.slice(payload.indexOf('DO $verify$'), payload.indexOf('COMMIT;', payload.indexOf('DO $verify$')))

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
// users: 1 supervisor of site A · 3 guard (supervises nothing) · 4 admin
const SUP = 1, GUARD = 3, ADMIN = 4
const SITE_A = id(201)
const LINE_A = id(501)   // temporary line linked to REPORT_A
const LINE_B = id(502)   // temporary line linked to REPORT_B — the decoy
const LINE_C = id(503)   // temporary line linked to REPORT_C (whitespace-normalize arm)
const LINE_D = id(504)   // PERMANENT line linked to REPORT_F (P3-2a — must never be renamed)
const LINE_E = id(505)   // temporary line linked to REPORT_G, a COMPLETED report (P3-2b)
const REPORT_A = id(601)
const REPORT_B = id(602) // exists only so LINE_B's FK has somewhere to point — never touched by the RPC calls below
const REPORT_C = id(603)
const REPORT_D = id(604)
const REPORT_E = id(605)
const REPORT_F = id(606) // linked to a PERMANENT idof line (P3-2a)
const REPORT_G = id(607) // review_status = 'completed', linked to a temp line (P3-2b)

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;

CREATE TABLE profiles (id uuid PRIMARY KEY, roles text[], status text);
INSERT INTO profiles VALUES
 ('${id(SUP)}', ARRAY['supervisor'], 'active'),
 ('${id(GUARD)}', ARRAY['guard'], 'active'),
 ('${id(ADMIN)}', ARRAY['admin'], 'active');
CREATE TABLE employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[], full_name text);
INSERT INTO employees VALUES ('${id(101)}', '${id(SUP)}', ARRAY[]::uuid[], 'Supervisor A');
CREATE TABLE detachments (id uuid PRIMARY KEY, name text);
INSERT INTO detachments VALUES ('${SITE_A}', 'Site A');
CREATE TABLE detachment_supervisors (employee_id uuid, detachment_id uuid);
INSERT INTO detachment_supervisors VALUES ('${id(101)}', '${SITE_A}');

CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'public' AS $function$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$function$;

CREATE TABLE augmentation_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by uuid NOT NULL, detachment_id uuid NOT NULL REFERENCES detachments(id),
  report_date date NOT NULL, shift text NOT NULL CHECK (shift IN ('day','night')),
  augmenting_guard_id uuid, covered_guard_id uuid, reason text NOT NULL,
  hours numeric CONSTRAINT augmentation_reports_hours_check CHECK (hours IS NULL OR (hours > 0 AND hours <= 24)),
  photo_urls text[] NOT NULL DEFAULT '{}',
  report_kind text NOT NULL DEFAULT 'augmentation',
  guards_count integer NOT NULL DEFAULT 1 CHECK (guards_count >= 1),
  review_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT augmentation_reports_review_status_check
    CHECK (review_status IN ('pending','approved','rejected','completed')),
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  client_submission_id uuid, end_date date,
  idof_entry_id uuid,
  completed_at timestamptz, completed_by uuid, last_nudged_at timestamptz,
  CONSTRAINT augmentation_reports_end_after_start_check CHECK (end_date IS NULL OR end_date >= report_date)
);

-- Full idof_entries shape (every column approve_augmentation_report's real
-- INSERT list writes) — the migration's own CREATE OR REPLACE runs verbatim
-- against this fixture, so it needs every column that statement references.
CREATE TABLE idof_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, post_assignment text, post_type text, request_type text, shift text,
  start_date date, end_date date, hours_per_day numeric,
  mon_ds_count int, tue_ds_count int, wed_ds_count int, thu_ds_count int, fri_ds_count int, sat_ds_count int, sun_ds_count int,
  mon_ns_count int, tue_ns_count int, wed_ns_count int, thu_ns_count int, fri_ns_count int, sat_ns_count int, sun_ns_count int,
  mon_count int, tue_count int, wed_count int, thu_count int, fri_count int, sat_count int, sun_count int,
  remarks text, created_by uuid, augmentation_report_id uuid REFERENCES augmentation_reports(id) ON DELETE SET NULL,
  import_source text
);
ALTER TABLE augmentation_reports ADD CONSTRAINT augmentation_reports_idof_entry_id_fkey
  FOREIGN KEY (idof_entry_id) REFERENCES idof_entries(id) ON DELETE SET NULL;

ALTER TABLE augmentation_reports ENABLE ROW LEVEL SECURITY;
-- LIVE prod policy (20260924120000, unchanged since — verified against prod 2026-09-24).
CREATE POLICY "aug: insert own" ON augmentation_reports FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT is_active_user())
    AND submitted_by = (SELECT auth.uid())
    AND review_status = 'pending'
    AND idof_entry_id IS NULL
    AND reviewer_id IS NULL AND reviewed_at IS NULL AND reviewer_notes IS NULL
    AND completed_at IS NULL AND completed_by IS NULL
    AND (
      (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']
      OR (
        (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['supervisor']
        AND EXISTS (
          SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
          WHERE ds.detachment_id = augmentation_reports.detachment_id
            AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        )
      )
    )
  );
CREATE POLICY "aug: admin update" ON augmentation_reports FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'])
  WITH CHECK ((SELECT is_active_user()) AND (SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT INSERT, UPDATE, DELETE ON augmentation_reports TO authenticated;
-- service_role is superuser-like in real Supabase (BYPASSRLS + full grants);
-- one arm below issues a plain UPDATE as service_role directly (not through a
-- SECURITY DEFINER function) to seed a decoy value, so it needs this here too.
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- LIVE prod approve_augmentation_report BEFORE this migration (hardcoded 'General').
CREATE FUNCTION public.approve_augmentation_report(p_report_id uuid, p_reviewer uuid)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r public.augmentation_reports%ROWTYPE; v_idof uuid; v_rt text; v_ds int; v_ns int; v_name text;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'pending' OR r.idof_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'report % is not pending / already has a ledger row', p_report_id; END IF;
  v_rt := CASE WHEN r.report_kind = 'temporary_reduction' THEN 'decrease' ELSE 'increase' END;
  v_ds := CASE WHEN r.shift = 'day'   THEN r.guards_count ELSE 0 END;
  v_ns := CASE WHEN r.shift = 'night' THEN r.guards_count ELSE 0 END;
  SELECT full_name INTO v_name FROM public.employees WHERE id = r.augmenting_guard_id;
  INSERT INTO public.idof_entries (
    detachment_id, post_assignment, post_type, request_type, shift,
    start_date, end_date, hours_per_day,
    mon_ds_count,tue_ds_count,wed_ds_count,thu_ds_count,fri_ds_count,sat_ds_count,sun_ds_count,
    mon_ns_count,tue_ns_count,wed_ns_count,thu_ns_count,fri_ns_count,sat_ns_count,sun_ns_count,
    mon_count,tue_count,wed_count,thu_count,fri_count,sat_count,sun_count,
    remarks, created_by, augmentation_report_id, import_source
  ) VALUES (
    r.detachment_id, 'General', 'temporary', v_rt, r.shift,
    r.report_date, r.end_date, COALESCE(r.hours, 12),
    v_ds,v_ds,v_ds,v_ds,v_ds,v_ds,v_ds,
    v_ns,v_ns,v_ns,v_ns,v_ns,v_ns,v_ns,
    r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,r.guards_count,
    'Augmentation report — ' || COALESCE(v_name,'guard') || ': ' || left(r.reason,180),
    r.submitted_by, r.id, NULL
  ) RETURNING id INTO v_idof;
  UPDATE public.augmentation_reports
    SET idof_entry_id = v_idof, review_status = 'approved',
        reviewer_id = p_reviewer, reviewed_at = now(), updated_at = now()
    WHERE id = p_report_id;
  RETURN v_idof;
END $$;
REVOKE EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid) TO service_role;

-- Seed: REPORT_A approved + its own temp line LINE_A; REPORT_B approved + its
-- own temp line LINE_B (the decoy — "a line whose augmentation_report_id
-- points elsewhere" relative to REPORT_A); REPORT_C left for the admin-RPC
-- whitespace-normalize arm to file + approve itself.
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason, review_status) VALUES
 ('${REPORT_A}', '${id(SUP)}', '${SITE_A}', '2026-09-01', '2026-09-05', 'day', 'a', 'approved'),
 ('${REPORT_B}', '${id(SUP)}', '${SITE_A}', '2026-09-01', '2026-09-05', 'day', 'b', 'approved'),
 -- P3-2a: a report whose linked line is PERMANENT (never a real shape, but
 -- proves set_augmentation_report_tenant_jrf's post_type = 'temporary' guard
 -- actually filters, not just matches on id).
 ('${REPORT_F}', '${id(SUP)}', '${SITE_A}', '2026-09-01', '2026-09-05', 'day', 'f', 'approved'),
 -- P3-2b: a COMPLETED report with its (closed) temp line still linked —
 -- decision 2 says admins may correct tenant/JRF at ANY status, including
 -- completed, and the sync must still fire.
 ('${REPORT_G}', '${id(SUP)}', '${SITE_A}', '2026-09-01', '2026-09-05', 'day', 'g', 'completed');
INSERT INTO idof_entries (id, detachment_id, post_assignment, post_type, augmentation_report_id) VALUES
 ('${LINE_A}', '${SITE_A}', 'Old Co',              'temporary', '${REPORT_A}'),
 ('${LINE_B}', '${SITE_A}', 'Should Not Change',    'temporary', '${REPORT_B}'),
 ('${LINE_D}', '${SITE_A}', 'Permanent Post',       'permanent', '${REPORT_F}'),
 ('${LINE_E}', '${SITE_A}', 'Closed Line',          'temporary', '${REPORT_G}');
UPDATE augmentation_reports SET idof_entry_id = '${LINE_A}' WHERE id = '${REPORT_A}';
UPDATE augmentation_reports SET idof_entry_id = '${LINE_B}' WHERE id = '${REPORT_B}';
UPDATE augmentation_reports SET idof_entry_id = '${LINE_D}' WHERE id = '${REPORT_F}';
UPDATE augmentation_reports SET idof_entry_id = '${LINE_E}' WHERE id = '${REPORT_G}';
`

function fileAs(user, cols = {}) {
  const row = {
    submitted_by: `'${id(user)}'`, detachment_id: `'${SITE_A}'`, report_date: `'2026-09-24'`,
    end_date: `'2026-09-24'`, shift: `'day'`, reason: `'x'`, ...cols,
  }
  return `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(user)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')});
RESET ROLE;`
}

const asService = (sql) => `SET ROLE service_role;\n${sql}\nRESET ROLE;`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const TENANT_CHECK = 'augmentation_reports_tenant_name_check'
const JRF_CHECK = 'augmentation_reports_jrf_signed_on_check'

export default {
  fixture,
  payload,
  arms: [
    // ── Faithfulness: the gap reproduces against the pre-migration world ────
    { name: 'pre-fix: a report cannot even carry a tenant — the column does not exist, so post_assignment can only ever be \'General\'',
      payload: '',
      check: fileAs(SUP, { tenant_name: `'BDO'` }),
      expectError: 'column "tenant_name" of relation "augmentation_reports" does not exist' },

    // ── Filing (decision 2: filer may enter both, optionally) ───────────────
    { name: 'authenticated supervisor INSERT with the new columns works under the live insert policy',
      check: fileAs(SUP, { tenant_name: `'BDO'`, jrf_signed_on: `'2026-09-20'` }), expect: 'pass' },
    { name: 'the new columns are optional — filing with neither still works',
      check: fileAs(SUP), expect: 'pass' },

    // ── CHECK constraints ─────────────────────────────────────────────────
    { name: `REJECT a 121-char tenant name (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `'${'x'.repeat(121)}'` }), expectError: TENANT_CHECK },
    { name: `REJECT a whitespace-only tenant name at the DB layer (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `'   '` }), expectError: TENANT_CHECK },
    // P2-1: the insert policy doesn't pin tenant_name, so a PostgREST-style
    // caller could bypass the app's TS validation entirely — these prove the
    // DB CHECK itself (not just the app) closes the gap for the exact shapes
    // named in the finding. btrim(x) (single-arg) is a documented no-op on
    // tab/newline (it only strips the ASCII space char), which is exactly why
    // the old `btrim(tenant_name) <> ''` shape let all four of these through.
    { name: `REJECT a tab-only tenant name — single-arg btrim() does not strip it (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `E'\\t'` }), expectError: TENANT_CHECK },
    { name: `REJECT a newline-only tenant name — single-arg btrim() does not strip it (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `E'\\n'` }), expectError: TENANT_CHECK },
    { name: `REJECT '  BDO  ' (un-trimmed leading/trailing spaces) — the canonical-form CHECK requires an already-trimmed value (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `'  BDO  '` }), expectError: TENANT_CHECK },
    { name: `REJECT an NBSP-only tenant name — measured: POSIX [[:space:]] does NOT match U+00A0 in Postgres, so it needs the explicit chr(160) handling (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: 'chr(160)' }), expectError: TENANT_CHECK },
    { name: `REJECT an internal control character (not just at the edges) — !~ '[[:cntrl:]]' scans the whole string (${TENANT_CHECK})`,
      check: fileAs(SUP, { tenant_name: `E'BDO\\tInc'` }), expectError: TENANT_CHECK },
    { name: `REJECT a 1999 JRF date (${JRF_CHECK})`,
      check: fileAs(SUP, { jrf_signed_on: `'1999-12-31'` }), expectError: JRF_CHECK },
    { name: `REJECT a JRF date far beyond report_date + 366 days (${JRF_CHECK})`,
      check: fileAs(SUP, { jrf_signed_on: `'2030-01-01'` }), expectError: JRF_CHECK },
    { name: 'a JRF date signed well AFTER the report (deployment already happened) is accepted',
      check: fileAs(SUP, { report_date: `'2026-01-01'`, end_date: `'2026-01-01'`, jrf_signed_on: `'2026-09-24'` }),
      expect: 'pass' },

    // ── approve_augmentation_report: tenant drives post_assignment ─────────
    { name: "approval with tenant 'BDO' materializes the temp line as post_assignment 'BDO'",
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(SUP)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason, tenant_name)
  VALUES ('${REPORT_C}', '${id(SUP)}', '${SITE_A}', '2026-09-24', '2026-09-24', 'day', 'c', 'BDO');
RESET ROLE;
` + asService(`SELECT approve_augmentation_report('${REPORT_C}', '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE augmentation_report_id = '${REPORT_C}' AND post_type = 'temporary') = 'BDO'`, 'temp line was not named after the tenant'),
      expect: 'pass' },
    { name: 'approval with no tenant set falls back to General',
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(SUP)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason)
  VALUES ('${REPORT_D}', '${id(SUP)}', '${SITE_A}', '2026-09-24', '2026-09-24', 'day', 'd');
RESET ROLE;
` + asService(`SELECT approve_augmentation_report('${REPORT_D}', '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE augmentation_report_id = '${REPORT_D}' AND post_type = 'temporary') = 'General'`, 'blank tenant did not fall back to General'),
      expect: 'pass' },

    // ── set_augmentation_report_tenant_jrf: admin-edit RPC ──────────────────
    { name: 'admin RPC updates the report and its OWN linked temp line only — an unrelated line is untouched',
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_A}', 'New Co', '2026-09-10', '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT tenant_name FROM augmentation_reports WHERE id = '${REPORT_A}') = 'New Co'`, 'report.tenant_name not updated')
        + '\n' + assert(`(SELECT jrf_signed_on FROM augmentation_reports WHERE id = '${REPORT_A}') = '2026-09-10'`, 'report.jrf_signed_on not updated')
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE id = '${LINE_A}') = 'New Co'`, 'the reports own line was not synced')
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE id = '${LINE_B}') = 'Should Not Change'`, 'an unrelated line (pointing at REPORT_B) was touched'),
      expect: 'pass' },
    { name: 'admin RPC normalizes a whitespace-only tenant to NULL and syncs the linked line to General',
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(SUP)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason)
  VALUES ('${REPORT_C}', '${id(SUP)}', '${SITE_A}', '2026-09-24', '2026-09-24', 'day', 'c');
RESET ROLE;
` + asService(`SELECT approve_augmentation_report('${REPORT_C}', '${id(ADMIN)}');
UPDATE idof_entries SET post_assignment = 'Whatever' WHERE augmentation_report_id = '${REPORT_C}';
SELECT set_augmentation_report_tenant_jrf('${REPORT_C}', '   ', NULL, '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT tenant_name FROM augmentation_reports WHERE id = '${REPORT_C}') IS NULL`, 'whitespace tenant was not normalized to NULL')
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE augmentation_report_id = '${REPORT_C}' AND post_type = 'temporary') = 'General'`, 'linked line did not fall back to General'),
      expect: 'pass' },
    { name: 'admin RPC works with NO linked ledger row (still-pending report) — updates the report, nothing to sync',
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(SUP)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason)
  VALUES ('${REPORT_E}', '${id(SUP)}', '${SITE_A}', '2026-09-24', '2026-09-24', 'day', 'e');
RESET ROLE;
` + asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_E}', 'Fresh Tenant', '2026-09-24', '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT tenant_name FROM augmentation_reports WHERE id = '${REPORT_E}') = 'Fresh Tenant'`, 'pending report tenant not updated'),
      expect: 'pass' },
    { name: 'REJECT an unknown report id',
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${id(999999)}', 'x', NULL, '${id(ADMIN)}');`),
      expectError: 'not found' },
    // P3-2a: a linked line whose post_type is 'permanent' (matching
    // augmentation_report_id, so the "wrong id" guard alone wouldn't catch
    // it) must NOT be renamed — only the post_type = 'temporary' AND clause
    // stops it.
    { name: "a linked line with post_type = 'permanent' (matching augmentation_report_id) is NOT renamed",
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_F}', 'Should Not Apply', NULL, '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE id = '${LINE_D}') = 'Permanent Post'`, 'permanent line was renamed')
        + '\n' + assert(`(SELECT tenant_name FROM augmentation_reports WHERE id = '${REPORT_F}') = 'Should Not Apply'`, 'report.tenant_name was not updated even though the line correctly should not sync'),
      expect: 'pass' },
    // P3-2b: decision 2 — admins may correct tenant/JRF at ANY status,
    // including completed, and the sync must still fire (no status guard on
    // this RPC, unlike set_augmentation_report_end_date).
    { name: "a COMPLETED report's closed temp line IS still synced — no status guard on the admin RPC",
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_G}', 'Late Correction', '2026-09-24', '${id(ADMIN)}');`)
        + '\n' + assert(`(SELECT post_assignment FROM idof_entries WHERE id = '${LINE_E}') = 'Late Correction'`, 'the completed reports closed line was not synced')
        + '\n' + assert(`(SELECT review_status FROM augmentation_reports WHERE id = '${REPORT_G}') = 'completed'`, 'review_status should remain completed — the RPC must not touch it'),
      expect: 'pass' },
    // P2-1 belt-and-braces: a caller that reaches the RPC directly (bypassing
    // the TS validation in lib/augmentation/tenant-jrf.ts) with a control
    // character gets REJECTED by the table CHECK the RPC's UPDATE hits — the
    // RPC does not silently accept what the CHECK would refuse.
    { name: `REJECT the RPC writing a tab-containing tenant name — the table CHECK is the backstop even when the caller bypasses TS validation (${TENANT_CHECK})`,
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_A}', E'BDO\\tInc', NULL, '${id(ADMIN)}');`),
      expectError: TENANT_CHECK },
    // P3-2d: the RPC returns the PRIOR (pre-update) values it holds after its
    // own FOR UPDATE — prove a second call's prev_* reflects what the first
    // call actually wrote (row-locked truth), not a value read outside the
    // lock. synced_line is asserted true here (REPORT_A has a linked temp
    // line); a second arm below proves it false when there is none.
    { name: "the RPC's returned prior values reflect the row-locked prior state (prev_tenant_name / prev_jrf_signed_on / idof_entry_id / synced_line)",
      check: asService(`
SELECT set_augmentation_report_tenant_jrf('${REPORT_A}', 'First Co', '2026-09-01', '${id(ADMIN)}');
DO $$
DECLARE res record;
BEGIN
  SELECT * INTO res FROM set_augmentation_report_tenant_jrf('${REPORT_A}', 'Second Co', '2026-09-10', '${id(ADMIN)}');
  IF res.prev_tenant_name IS DISTINCT FROM 'First Co' THEN
    RAISE EXCEPTION 'prev_tenant_name wrong: %', res.prev_tenant_name; END IF;
  IF res.prev_jrf_signed_on IS DISTINCT FROM DATE '2026-09-01' THEN
    RAISE EXCEPTION 'prev_jrf_signed_on wrong: %', res.prev_jrf_signed_on; END IF;
  IF res.idof_entry_id IS DISTINCT FROM '${LINE_A}'::uuid THEN
    RAISE EXCEPTION 'idof_entry_id wrong: %', res.idof_entry_id; END IF;
  IF NOT res.synced_line THEN
    RAISE EXCEPTION 'synced_line should be true — REPORT_A has a linked temp line'; END IF;
END $$;`),
      expect: 'pass' },
    { name: 'synced_line comes back false for a report with NO linked ledger row',
      check: `SET ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"${id(SUP)}","role":"authenticated"}', false);
INSERT INTO augmentation_reports (id, submitted_by, detachment_id, report_date, end_date, shift, reason)
  VALUES ('${REPORT_E}', '${id(SUP)}', '${SITE_A}', '2026-09-24', '2026-09-24', 'day', 'e');
RESET ROLE;
` + asService(`
DO $$
DECLARE res record;
BEGIN
  SELECT * INTO res FROM set_augmentation_report_tenant_jrf('${REPORT_E}', 'Fresh Tenant', '2026-09-24', '${id(ADMIN)}');
  IF res.idof_entry_id IS NOT NULL THEN RAISE EXCEPTION 'expected no linked idof_entry_id, got %', res.idof_entry_id; END IF;
  IF res.synced_line THEN RAISE EXCEPTION 'synced_line should be false — no linked line to sync'; END IF;
END $$;`),
      expect: 'pass' },

    // ── EXECUTE privilege ────────────────────────────────────────────────
    { name: 'REJECT authenticated calling the RPC directly',
      check: `SET ROLE authenticated;\nSELECT set_augmentation_report_tenant_jrf('${REPORT_A}', 'x', NULL, '${id(ADMIN)}');`,
      expectError: 'permission denied for function set_augmentation_report_tenant_jrf' },
    { name: 'REJECT anon calling the RPC directly',
      check: `SET ROLE anon;\nSELECT set_augmentation_report_tenant_jrf('${REPORT_A}', 'x', NULL, '${id(ADMIN)}');`,
      expectError: 'permission denied for function set_augmentation_report_tenant_jrf' },
    { name: 'service_role can call the RPC (used by every arm above — a direct positive control)',
      check: asService(`SELECT set_augmentation_report_tenant_jrf('${REPORT_A}', 'Yet Another Co', NULL, '${id(ADMIN)}');`),
      expect: 'pass' },

    // ── Postcondition controls: sabotage AFTER the payload, re-run its check ─
    { name: 'CONTROL postcondition catches authenticated regaining EXECUTE on the new RPC',
      inject: `GRANT EXECUTE ON FUNCTION public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid) TO authenticated;`,
      check: VERIFY,
      expectError: 'authenticated can EXECUTE set_augmentation_report_tenant_jrf' },
    { name: 'CONTROL postcondition catches the tenant-name CHECK constraint being dropped',
      inject: `ALTER TABLE public.augmentation_reports DROP CONSTRAINT ${TENANT_CHECK};`,
      check: VERIFY,
      expectError: `${TENANT_CHECK} is missing` },
    { name: 'CONTROL postcondition catches approve_augmentation_report regressing to a hardcoded General',
      inject: `CREATE OR REPLACE FUNCTION public.approve_augmentation_report(p_report_id uuid, p_reviewer uuid)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN RETURN NULL; END $$;`,
      check: VERIFY,
      expectError: 'approve_augmentation_report does not derive post_assignment from tenant_name' },
  ],
}
