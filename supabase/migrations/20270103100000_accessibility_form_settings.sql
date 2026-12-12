-- 20270103100000_accessibility_form_settings.sql
-- Accessibility "Form" tab: the admin-editable wording and Required / Optional / Hidden status of the guard accessibility form.
--
--   * public.accessibility_form_settings          ONE row (id boolean primary key, check (id)): the live settings jsonb + its revision.
--                                                 Read by every signed-in user (a guard's form follows it); written by nobody directly.
--   * public.accessibility_form_settings_history  one row per saved revision (the version record: before = revision n-1, after = n).
--                                                 Read by the admin tier only.
--   * public.accessibility_form_can_edit()        the SQL twin of canEditSection(access, 'deployment') + the admin tier
--                                                 (same shape as master_sheet_can_edit()).
--   * public.save_accessibility_form_settings(p_settings jsonb, p_expected_revision int)
--                                                 the ONLY write path: SECURITY DEFINER, gated by accessibility_form_can_edit(),
--                                                 validates the payload, compare-and-swaps the revision, writes the settings row, the
--                                                 history row and the audit row in ONE transaction.
--   * public.submit_accessibility_report            re-created (same signature and ACL): a NULL argument keeps the locked employee row's value, and the form rules
--                                                 (locked questions sent, Hidden keys refused, Required answers non-blank) are enforced inside the filing transaction (section 5).
--
-- No row is seeded: an absent row means revision 0 = the built-in form, so the migration and the code can ship in either order
-- (the app falls back to the built-in form while the table or the RPC is missing). The old app ignores the new tables, but the
-- re-created submit RPC applies the saved form rules to the old form too. ROLLBACK ORDER (the new app sends NULL for a question that was
-- Hidden on the form the guard loaded, e.g. City, and the old submit function would file that NULL as a blank answer in the report):
--   1. If any question is saved Hidden, save it back to shown from the Form tab first (history kept). Never delete the settings row:
--      the next save would restart at revision 1 and collide with the history rows, so every later save would fail.
--   2. Roll back the code. The re-created RPC stays and serves both builds: the old form files (a guard who leaves Line 2 blank while
--      it is saved Required is refused, the message names Line 2, until they fill it in); nothing is lost.
--   3. Restore the old submit function (section 5 Rollback) only once the new deployment can no longer receive a submit: in-flight
--      requests done AND, with Skew Protection, the new deployment deleted or its skew window over (open tabs and the installed app
--      keep posting to the build they loaded). Until then keep the re-created RPC.
--
-- Prod: only on the owner's explicit go for this migration.

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.accessibility_form_settings (
  id          boolean     PRIMARY KEY DEFAULT true CHECK (id),
  settings    jsonb       NOT NULL DEFAULT '{}'::jsonb,
  revision    integer     NOT NULL CHECK (revision >= 1),
  updated_by  uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS accessibility_form_settings_updated_by_idx ON public.accessibility_form_settings (updated_by);
COMMENT ON TABLE public.accessibility_form_settings IS
  'The single live settings row of the guard accessibility form. Written only by save_accessibility_form_settings(); absent row = revision 0 = the built-in form.';

CREATE TABLE IF NOT EXISTS public.accessibility_form_settings_history (
  revision   integer     PRIMARY KEY CHECK (revision >= 1),
  settings   jsonb       NOT NULL,
  saved_by   uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  saved_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS accessibility_form_settings_history_saved_by_idx ON public.accessibility_form_settings_history (saved_by);
COMMENT ON TABLE public.accessibility_form_settings_history IS
  'One row per saved revision of accessibility_form_settings (the settings as of that revision). Admin tier reads; only the save RPC writes.';

ALTER TABLE public.accessibility_form_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessibility_form_settings_history ENABLE ROW LEVEL SECURITY;

-- Grants (born closed). Sessions: SELECT only (the policies below decide which rows). Writes: the definer RPC and service_role.
REVOKE ALL ON public.accessibility_form_settings, public.accessibility_form_settings_history
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.accessibility_form_settings TO authenticated;
GRANT SELECT ON public.accessibility_form_settings_history TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.accessibility_form_settings TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.accessibility_form_settings_history TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. The edit gate: active + admin tier + (super admin / department manager OR a classification not restricted from writing 'deployment')
-- ---------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: accessibility_form_can_edit — the admin tier is checked through has_admin_tier_role(); the super_admin / department_manager literals mirror canEditSection's classification bypass, they are not the tier test.
CREATE OR REPLACE FUNCTION public.accessibility_form_can_edit()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT coalesce((
    SELECT p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'deployment' AND r.restricted_action IN ('all', 'write'))
         )
       )
      FROM public.profiles p
     WHERE p.id = (SELECT auth.uid())
  ), false)
$fn$;
COMMENT ON FUNCTION public.accessibility_form_can_edit() IS
  'Is the caller an active admin-tier user who may EDIT the deployment section (canEditSection + requireAdminSectionEdit)? The only gate of save_accessibility_form_settings(). DEFINER so it reads profiles and the restriction matrix without their RLS.';

REVOKE ALL ON FUNCTION public.accessibility_form_can_edit() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accessibility_form_can_edit() TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Policies: everyone signed in reads the live row; the admin tier reads the history; nobody writes through a policy
-- ---------------------------------------------------------------------------------------------------------------------
-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'accessibility_form_settings'
                 AND policyname = 'accessibility_form_settings: read signed-in') THEN
    CREATE POLICY "accessibility_form_settings: read signed-in" ON public.accessibility_form_settings
      FOR SELECT TO authenticated
      USING (true);
  END IF;
END
$pol$;
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'accessibility_form_settings_history'
                 AND policyname = 'accessibility_form_settings_history: admin tier read') THEN
    CREATE POLICY "accessibility_form_settings_history: admin tier read" ON public.accessibility_form_settings_history
      FOR SELECT TO authenticated
      USING ((SELECT public.is_admin_tier()));
  END IF;
END
$pol$;
-- END POLICIES

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. The save RPC
-- ---------------------------------------------------------------------------------------------------------------------
-- Errors are fixed codes (no payload text is ever echoed): 42501 not allowed; accessibility_form_bad_payload; accessibility_form_conflict.
-- Locked fields (contact_number, civil_status) are forced to 'required'. Per-text length caps stay in the app's parser: the reader
-- neutralises any bad value per key, this function only guarantees the SHAPE (keys, statuses, string types, total size).
-- admin-tier-ok: save_accessibility_form_settings — the caller is gated by accessibility_form_can_edit() (admin tier inside); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts: super_admin, department_manager, admin), not a role test.
CREATE OR REPLACE FUNCTION public.save_accessibility_form_settings(
  p_settings          jsonb,
  p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid       uuid := (SELECT auth.uid());
  v_field_keys constant text[] := ARRAY['contact_number', 'civil_status', 'children_visit_frequency', 'spouse_visit_frequency',
                                        'address_line_1', 'address_line_2', 'city', 'mode_of_transportation',
                                        'travel_time_to_detachment', 'travel_time_home'];
  v_locked    constant text[] := ARRAY['contact_number', 'civil_status'];
  v_top_keys  constant text[] := ARRAY['title', 'intro', 'submitLabel', 'fields'];
  v_text_keys constant text[] := ARRAY['title', 'intro', 'submitLabel'];
  v_new       jsonb;
  v_fields    jsonb;
  v_field     jsonb;
  v_k         text;
  v_f         text;
  v_old       jsonb;
  v_cur       integer;
  v_rev       integer;
  v_at        timestamptz;
  v_changed   text[] := ARRAY[]::text[];
  v_status    jsonb := '{}'::jsonb;
  v_old_field jsonb;
BEGIN
  IF NOT (SELECT public.accessibility_form_can_edit()) THEN
    RAISE EXCEPTION 'accessibility_form: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_expected_revision IS NULL OR p_expected_revision < 0 THEN
    RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
  END IF;
  IF p_settings IS NULL OR jsonb_typeof(p_settings) <> 'object' OR octet_length(p_settings::text) > 16384 THEN
    RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
  END IF;

  -- Shape: only the allowed top-level keys, string texts, a fields object of known keys, each {label, help, status} with a valid status.
  FOR v_k IN SELECT jsonb_object_keys(p_settings) LOOP
    IF NOT (v_k = ANY (v_top_keys)) THEN
      RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  FOREACH v_k IN ARRAY v_text_keys LOOP
    IF p_settings ? v_k AND jsonb_typeof(p_settings -> v_k) <> 'string' THEN
      RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  v_fields := p_settings -> 'fields';
  IF v_fields IS NOT NULL AND jsonb_typeof(v_fields) <> 'object' THEN
    RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
  END IF;
  v_new := p_settings - 'fields';
  IF v_fields IS NOT NULL THEN
    FOR v_k IN SELECT jsonb_object_keys(v_fields) LOOP
      IF NOT (v_k = ANY (v_field_keys)) THEN
        RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
      END IF;
      v_field := v_fields -> v_k;
      IF jsonb_typeof(v_field) <> 'object' THEN
        RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
      END IF;
      FOR v_f IN SELECT jsonb_object_keys(v_field) LOOP
        IF v_f NOT IN ('label', 'help', 'status') THEN
          RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
        END IF;
      END LOOP;
      IF (v_field ? 'label' AND jsonb_typeof(v_field -> 'label') <> 'string')
         OR (v_field ? 'help' AND jsonb_typeof(v_field -> 'help') <> 'string')
         OR (v_field ? 'status' AND (jsonb_typeof(v_field -> 'status') <> 'string'
                                     OR (v_field ->> 'status') NOT IN ('required', 'optional', 'hidden'))) THEN
        RAISE EXCEPTION 'accessibility_form_bad_payload' USING ERRCODE = 'P0001';
      END IF;
      IF v_k = ANY (v_locked) THEN
        v_fields := jsonb_set(v_fields, ARRAY[v_k], v_field || jsonb_build_object('status', 'required'));
      END IF;
    END LOOP;
    v_new := v_new || jsonb_build_object('fields', v_fields);
  END IF;

  -- Compare-and-swap on the revision. The row is locked first so the audit row can say what changed against what was stored.
  SELECT s.settings, s.revision INTO v_old, v_cur
    FROM public.accessibility_form_settings s WHERE s.id FOR UPDATE;
  IF NOT FOUND THEN
    v_old := '{}'::jsonb;
    v_cur := 0;
  END IF;
  IF v_cur <> p_expected_revision THEN
    RAISE EXCEPTION 'accessibility_form_conflict' USING ERRCODE = 'P0001';
  END IF;

  IF v_cur = 0 THEN
    INSERT INTO public.accessibility_form_settings (id, settings, revision, updated_by, updated_at)
    VALUES (true, v_new, 1, v_uid, now())
    ON CONFLICT (id) DO NOTHING
    RETURNING revision, updated_at INTO v_rev, v_at;
  ELSE
    UPDATE public.accessibility_form_settings s
       SET settings = v_new, revision = s.revision + 1, updated_by = v_uid, updated_at = now()
     WHERE s.id AND s.revision = v_cur
    RETURNING s.revision, s.updated_at INTO v_rev, v_at;
  END IF;
  IF v_rev IS NULL THEN
    RAISE EXCEPTION 'accessibility_form_conflict' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.accessibility_form_settings_history (revision, settings, saved_by, saved_at)
  VALUES (v_rev, v_new, v_uid, v_at);

  -- Audit metadata is built from the fixed key list: names of what changed and status values, never the free text.
  FOREACH v_k IN ARRAY v_text_keys LOOP
    IF (v_new -> v_k) IS DISTINCT FROM (v_old -> v_k) THEN v_changed := v_changed || v_k; END IF;
  END LOOP;
  FOREACH v_k IN ARRAY v_field_keys LOOP
    v_old_field := v_old #> ARRAY['fields', v_k];
    v_field := v_new #> ARRAY['fields', v_k];
    IF v_field IS DISTINCT FROM v_old_field THEN v_changed := v_changed || v_k; END IF;
    IF (v_field ->> 'status') IS DISTINCT FROM (v_old_field ->> 'status') AND (v_field ->> 'status') IS NOT NULL THEN
      v_status := v_status || jsonb_build_object(v_k, v_field ->> 'status');
    END IF;
  END LOOP;

  -- The trail lives in the transaction, so a direct RPC call leaves it too, and an audit failure rolls the save back.
  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  SELECT v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid),
         CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
              WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
              ELSE 'admin' END,
         'accessibility_form.update', 'accessibility_form_settings', 'singleton',
         jsonb_build_object('revision', v_rev, 'changedKeys', to_jsonb(v_changed), 'statusChanges', v_status, 'source', 'rpc');

  RETURN jsonb_build_object('revision', v_rev, 'updatedAt', v_at);
END
$fn$;
COMMENT ON FUNCTION public.save_accessibility_form_settings(jsonb, integer) IS
  'The only write path of accessibility_form_settings: gate, payload shape check, revision compare-and-swap, settings + history + audit in one transaction. Returns {revision, updatedAt}.';

REVOKE ALL ON FUNCTION public.save_accessibility_form_settings(jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_accessibility_form_settings(jsonb, integer) TO authenticated;


-- ---------------------------------------------------------------------------------------------------------------------
-- 5. The submit RPC keeps the LOCKED row's value for a field the form did not ask for (#2595 R1-B3)
-- ---------------------------------------------------------------------------------------------------------------------
-- The 20261231300000 statement (same signature, SECURITY DEFINER, search_path, lock_timeout) plus these rules, all judged on the locked row inside the transaction:
--   1. a text argument that is NULL means "not asked" and resolves to the locked employee row's value before anything is compared, written or recorded. Before, the
--      action read the stored value outside the transaction and passed it back, so an admin edit committed between that read and the lock was recorded stale in the report;
--   2. the contact number and the civil status are always on the form: a NULL for either is refused ('The form changed. Refresh the page and try again.');
--   3. a value sent for a key the saved settings mark Hidden is refused with the same sentence (the '' the form posts for a follow-up question the civil status does
--      not ask is allowed); nothing is written;
--   4. a Required answer must be non-blank on the EFFECTIVE value (sent, else the locked row's), using the saved status per key or the built-in form's when no settings
--      row exists; refused with 'The form changed. Refresh the page and fill in <label>.'. "Blank" means empty after trimming the whitespace set of JavaScript's trim()
--      (tab, newline, NBSP, U+FEFF and the Unicode spaces), the same as the action's norm(); the stored values are trimmed the same way.
-- The signature is unchanged (no new parameter). The old action sent text for all ten fields and its own Required list is the same as the built-in one, so a call from
-- the form files under the built-in settings; once a key is saved Hidden, the old form (which sends text for every field) is refused like any
-- stale form, and a call made outside the form (a NULL, a Hidden value, a blank Required answer) is refused.
-- Rollback: re-run the statement of 20261231300000_reseed_protect_confirmed_details.sql (section 5, with its REVOKE / GRANT), ONLY at
-- step 3 of the ROLLBACK ORDER in the file header (questions un-hidden first; the new deployment no longer reachable).
CREATE OR REPLACE FUNCTION public.submit_accessibility_report(
  p_employee_id               uuid,
  p_contact_number            text,
  p_civil_status              text,
  p_address_line_1            text,
  p_address_line_2            text,
  p_city                      text,
  p_mode_of_transportation    text,
  p_travel_time_to_detachment text,
  p_travel_time_home          text,
  p_children_visit_frequency  text,
  p_spouse_visit_frequency    text,
  p_had_changes               boolean,
  p_changed_fields            text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp record;
  v_id  uuid;
  v_cf  text[];
  v_had boolean;
  v_cfg jsonb;
  v_bad record;
  v_civil text;
  -- the whitespace set of JavaScript's String.prototype.trim() (the action's norm()), because btrim() / TRIM() with one argument strip only spaces: a tab- or newline-only
  -- answer must be as empty here as it is there (#2595 R4-B1)
  v_ws text := E'\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- the ownership read IS the lock (FOR NO KEY UPDATE: the same lock the roster import takes, which does not queue the guard's other inserts): either this
  -- report or an import chunk that holds the row commits first and the other then reads the committed result
  SELECT id, user_id, linked_user_ids, contact_number, civil_status, street, barangay, city, mode_of_transportation,
         travel_time_to_detachment, travel_time_home, children_visit_frequency, spouse_visit_frequency INTO v_emp
    FROM public.employees WHERE id = p_employee_id
     FOR NO KEY UPDATE;
  IF v_emp.id IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF v_emp.user_id IS DISTINCT FROM v_uid
     AND NOT (v_uid = ANY(COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) THEN
    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;

  -- the roster import writes only contact_number and civil_status on an existing row, so only those can have changed under the guard's open form: for
  -- those two fields the LOCKED row decides whether the report lists them (differs from the submitted value: listed and written, so the guard's
  -- confirmation wins; equal: not listed, whatever the form computed). Other fields in the caller's list are untouched. NULL elements are dropped first (they would make
  -- the ANY tests below NULL and skip the recompute).
  v_cf := array_remove(COALESCE(p_changed_fields, ARRAY[]::text[]), NULL);

  -- Required answers are judged on the EFFECTIVE value: what the guard sent, or the LOCKED row's value when the argument is NULL ("not asked"), with '' (and blanks)
  -- empty. The action's own check read the settings and the row earlier, so a Required change or an admin edit committed since must not let an empty answer be filed.
  -- Status per key = the saved settings' status, else the built-in form's (the same defaults as lib/accessibility/form-settings.ts: every field Required except Line 2),
  -- so it also holds before the first settings save. Contact number and civil status are always Required. The follow-up questions count only when the civil status
  -- asks them. Same refusal sentence as the action's stale-form refusal (the label is the saved one, else the built-in).
  SELECT s.settings INTO v_cfg FROM public.accessibility_form_settings s WHERE s.id;
  v_civil := btrim(COALESCE(p_civil_status, v_emp.civil_status, ''), v_ws);

  -- #2578: the form rules hold inside the filing transaction, so a call made outside the form cannot get round them. The two LOCKED questions (contact number,
  -- civil status) are always on the form, so they must be sent. A key the saved settings mark Hidden is not on the form, so it must arrive as NULL ("not asked"):
  -- a value for it is refused, nothing is written and the admin's value stands (owner decision 2026-11-24, the action's rule 4 and its sentence). The one value
  -- the form always sends for a hidden key is the '' it posts for a follow-up question the civil status does not ask: that blank is allowed.
  IF p_contact_number IS NULL OR p_civil_status IS NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
        ('address_line_1', p_address_line_1 IS NOT NULL),
        ('address_line_2', p_address_line_2 IS NOT NULL),
        ('city', p_city IS NOT NULL),
        ('mode_of_transportation', p_mode_of_transportation IS NOT NULL),
        ('travel_time_to_detachment', p_travel_time_to_detachment IS NOT NULL),
        ('travel_time_home', p_travel_time_home IS NOT NULL),
        ('children_visit_frequency', p_children_visit_frequency IS NOT NULL
           AND NOT (v_civil NOT IN ('married', 'separated') AND btrim(p_children_visit_frequency, v_ws) = '')),
        ('spouse_visit_frequency', p_spouse_visit_frequency IS NOT NULL
           AND NOT (v_civil <> 'married' AND btrim(p_spouse_visit_frequency, v_ws) = ''))
    ) AS h(k, sent)
     WHERE h.sent AND v_cfg -> 'fields' -> h.k ->> 'status' = 'hidden'
  ) THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;

  SELECT t.k, COALESCE(NULLIF(v_cfg -> 'fields' -> t.k ->> 'label', ''), t.label) AS label INTO v_bad
    FROM (VALUES
        ('contact_number', btrim(COALESCE(p_contact_number, v_emp.contact_number), v_ws), true, 'required', 'Contact Number'),
        ('civil_status', btrim(COALESCE(p_civil_status, v_emp.civil_status), v_ws), true, 'required', 'Civil Status'),
        ('address_line_1', btrim(COALESCE(p_address_line_1, v_emp.street), v_ws), true, 'required', 'Line 1'),
        ('address_line_2', btrim(COALESCE(p_address_line_2, v_emp.barangay), v_ws), true, 'optional', 'Line 2'),
        ('city', btrim(COALESCE(p_city, v_emp.city), v_ws), true, 'required', 'City'),
        ('mode_of_transportation', btrim(COALESCE(p_mode_of_transportation, v_emp.mode_of_transportation), v_ws), true, 'required', 'Mode of Transportation'),
        ('travel_time_to_detachment', btrim(COALESCE(p_travel_time_to_detachment, v_emp.travel_time_to_detachment), v_ws), true, 'required', 'Going to Detachment'),
        ('travel_time_home', btrim(COALESCE(p_travel_time_home, v_emp.travel_time_home), v_ws), true, 'required', 'Going back Home'),
        ('children_visit_frequency', btrim(COALESCE(p_children_visit_frequency, v_emp.children_visit_frequency), v_ws), v_civil IN ('married', 'separated'), 'required', 'Gaano kadalas nakikita ang mga anak?'),
        ('spouse_visit_frequency', btrim(COALESCE(p_spouse_visit_frequency, v_emp.spouse_visit_frequency), v_ws), v_civil = 'married', 'required', 'Gaano kadalas nakikita ang asawa?')
    ) AS t(k, answer, asked, dflt, label)
   WHERE t.asked AND COALESCE(t.answer, '') = ''
     AND COALESCE(v_cfg -> 'fields' -> t.k ->> 'status', t.dflt) = 'required'
   LIMIT 1;
  IF v_bad.k IS NOT NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and fill in %.', v_bad.label;
  END IF;

  -- a value sent as NULL means "the form did not ask for this field" (hidden, or not on the form the guard saw): the LOCKED row's value stands, in the table and in the
  -- report, and the key is never listed as changed. The action never sends a stored value for such a field, so an admin edit committed after the form loaded is not
  -- overwritten or recorded stale. A field the form asked for is sent as text ('' = cleared), never NULL.
  IF p_contact_number            IS NULL THEN v_cf := array_remove(v_cf, 'contact_number');            p_contact_number            := v_emp.contact_number; END IF;
  IF p_civil_status              IS NULL THEN v_cf := array_remove(v_cf, 'civil_status');              p_civil_status              := v_emp.civil_status; END IF;
  IF p_address_line_1            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_1');            p_address_line_1            := v_emp.street; END IF;
  IF p_address_line_2            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_2');            p_address_line_2            := v_emp.barangay; END IF;
  IF p_city                      IS NULL THEN v_cf := array_remove(v_cf, 'city');                      p_city                      := v_emp.city; END IF;
  IF p_mode_of_transportation    IS NULL THEN v_cf := array_remove(v_cf, 'mode_of_transportation');    p_mode_of_transportation    := v_emp.mode_of_transportation; END IF;
  IF p_travel_time_to_detachment IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_to_detachment'); p_travel_time_to_detachment := v_emp.travel_time_to_detachment; END IF;
  IF p_travel_time_home          IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_home');          p_travel_time_home          := v_emp.travel_time_home; END IF;
  IF p_children_visit_frequency  IS NULL THEN v_cf := array_remove(v_cf, 'children_visit_frequency');  p_children_visit_frequency  := v_emp.children_visit_frequency; END IF;
  IF p_spouse_visit_frequency    IS NULL THEN v_cf := array_remove(v_cf, 'spouse_visit_frequency');    p_spouse_visit_frequency    := v_emp.spouse_visit_frequency; END IF;

  IF btrim(COALESCE(v_emp.contact_number, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_contact_number, ''), v_ws) THEN
    IF NOT 'contact_number' = ANY (v_cf) THEN v_cf := v_cf || 'contact_number'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'contact_number'); END IF;
  IF btrim(COALESCE(v_emp.civil_status, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_civil_status, ''), v_ws) THEN
    IF NOT 'civil_status' = ANY (v_cf) THEN v_cf := v_cf || 'civil_status'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'civil_status'); END IF;
  v_had := cardinality(v_cf) > 0;

  IF v_had THEN
    -- only the fields the report lists are written (the caller's, plus the two the locked row disagreed on), each from its own form value: never the
    -- rest of the form over an edit that committed between the form's read and this lock
    UPDATE public.employees
       SET contact_number            = CASE WHEN 'contact_number' = ANY (v_cf) THEN NULLIF(btrim(p_contact_number, v_ws), '') ELSE contact_number END,
           civil_status              = CASE WHEN 'civil_status' = ANY (v_cf) THEN NULLIF(btrim(p_civil_status, v_ws), '') ELSE civil_status END,
           street                    = CASE WHEN 'address_line_1' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_1, v_ws), '') ELSE street END,
           barangay                  = CASE WHEN 'address_line_2' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_2, v_ws), '') ELSE barangay END,
           city                      = CASE WHEN 'city' = ANY (v_cf) THEN NULLIF(btrim(p_city, v_ws), '') ELSE city END,
           mode_of_transportation    = CASE WHEN 'mode_of_transportation' = ANY (v_cf) THEN NULLIF(btrim(p_mode_of_transportation, v_ws), '') ELSE mode_of_transportation END,
           travel_time_to_detachment = CASE WHEN 'travel_time_to_detachment' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_to_detachment, v_ws), '') ELSE travel_time_to_detachment END,
           travel_time_home          = CASE WHEN 'travel_time_home' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_home, v_ws), '') ELSE travel_time_home END,
           children_visit_frequency  = CASE WHEN 'children_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_children_visit_frequency, v_ws), '') ELSE children_visit_frequency END,
           spouse_visit_frequency    = CASE WHEN 'spouse_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_spouse_visit_frequency, v_ws), '') ELSE spouse_visit_frequency END
     WHERE id = p_employee_id;
  END IF;

  INSERT INTO public.accessibility_reports (
    employee_id, submitted_by,
    contact_number, civil_status,
    address_line_1, address_line_2, city,
    mode_of_transportation,
    travel_time_to_detachment, travel_time_home,
    children_visit_frequency, spouse_visit_frequency,
    had_changes, changed_fields
  ) VALUES (
    p_employee_id, v_uid,
    NULLIF(btrim(p_contact_number, v_ws), ''),
    NULLIF(btrim(p_civil_status, v_ws), ''),
    NULLIF(btrim(p_address_line_1, v_ws), ''),
    NULLIF(btrim(p_address_line_2, v_ws), ''),
    NULLIF(btrim(p_city, v_ws), ''),
    NULLIF(btrim(p_mode_of_transportation, v_ws), ''),
    NULLIF(btrim(p_travel_time_to_detachment, v_ws), ''),
    NULLIF(btrim(p_travel_time_home, v_ws), ''),
    NULLIF(btrim(p_children_visit_frequency, v_ws), ''),
    NULLIF(btrim(p_spouse_visit_frequency, v_ws), ''),
    v_had,
    v_cf
  ) RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) TO authenticated, service_role;
