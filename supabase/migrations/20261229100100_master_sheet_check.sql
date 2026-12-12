-- 20261229100100_master_sheet_check.sql
-- Master sheet check, PR 1: the schema the reader, the pairing screen and the import read and write.
--
--   * five requirement columns on detachments (PPE, OJT allowance, lady guard flag + height, final interviewer);
--   * master_sheet_runs / master_sheet_rows (one saved read of the sheet's job-specs tab and its parsed rows),
--     master_sheet_links (sheet Row ID <-> detachment), master_sheet_import_previews (what a preview showed),
--     master_sheet_import_log (every applied change, old and new) and master_sheet_backfill_log (the one-time cleanup below);
--   * two SQL gates, master_sheet_can_view() / master_sheet_can_edit(), that mirror canViewSection / canEditSection for the
--     'clients' section plus the admin tier, so a restricted admin cannot reach the data by calling PostgREST or the RPCs directly;
--   * two SECURITY DEFINER RPCs that are the ONLY write paths a signed-in session has:
--       master_sheet_set_link(...)           pair / skip / unpair one sheet row
--       apply_master_sheet_import(...)       apply a previewed import atomically (claim, freshness, locks, typed update, log)
--   * a one-time, logged cleanup of two legacy value shapes in detachments.height_req / education_req.
--
-- The session roles hold SELECT only on the new tables (through the can_view policies). Runs, rows, previews, the logs and
-- (later) the differences are written by the service role (the reader) or by the definer RPCs below, never by a session.
--
-- Why DEFINER: the import must write master_sheet_import_log and mark the preview used, and the session has no grant to do
-- either. Because a definer bypasses the detachments UPDATE policies, master_sheet_can_edit() as the first statement is the
-- only gate and equals requireAdminSectionEdit('clients', ...). Triggers on public.detachments that read current_user pass a
-- definer's call (current_user = its owner); the one that does (detachments_guard_sa_columns) passes the owner, and the
-- app-side gate has already admitted only an admin-tier editor.
--
-- Prod: only on the owner's explicit go for this migration, after the private read-only preflight of the backfill (the
-- distinct values and counts of each bucket) was shown to the owner.

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Requirement columns
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS ppe_exposed boolean;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS ojt_allowance boolean;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS lady_guard_required boolean NOT NULL DEFAULT false;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS lg_height_req text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS final_interview_by text;
COMMENT ON COLUMN public.detachments.lg_height_req IS 'Height requirement for lady guards; height_req is the SG (security guard) height. Shown only while lady_guard_required.';
COMMENT ON COLUMN public.detachments.final_interview_by IS 'Who does the final interview (free text). final_interview_done is a separate, older yes/no.';

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. SQL gates (mirror canViewSection / canEditSection for 'clients', plus the admin tier)
-- ---------------------------------------------------------------------------------------------------------------------
-- view = active + admin tier + (super admin / department manager OR some classification with no 'all'/'read' restriction on clients)
-- edit = the same with 'all'/'write'. Edit deliberately does not require view: the app's predicates are separate too.
CREATE OR REPLACE FUNCTION public.master_sheet_can_view()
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
                               WHERE r.classification = cls.c AND r.section_key = 'clients' AND r.restricted_action IN ('all', 'read'))
         )
       )
      FROM public.profiles p
     WHERE p.id = (SELECT auth.uid())
  ), false)
$fn$;
COMMENT ON FUNCTION public.master_sheet_can_view() IS
  'Is the caller an active admin-tier user who may VIEW the clients section (canViewSection)? DEFINER so it reads profiles and the restriction matrix without their RLS.';

CREATE OR REPLACE FUNCTION public.master_sheet_can_edit()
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
                               WHERE r.classification = cls.c AND r.section_key = 'clients' AND r.restricted_action IN ('all', 'write'))
         )
       )
      FROM public.profiles p
     WHERE p.id = (SELECT auth.uid())
  ), false)
$fn$;
COMMENT ON FUNCTION public.master_sheet_can_edit() IS
  'Is the caller an active admin-tier user who may EDIT the clients section (canEditSection + requireAdminSectionEdit)? The only gate of the definer RPCs.';

REVOKE ALL ON FUNCTION public.master_sheet_can_view() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.master_sheet_can_edit() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.master_sheet_can_view() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.master_sheet_can_edit() TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Tables
-- ---------------------------------------------------------------------------------------------------------------------
-- One row per read of the tab. kind 'read' = a staff read (Read sheet now / import preview / import apply); kind 'check' = the
-- daily check (PR 2 publishes it): run_seq orders them, check_outcome / published_at belong to the check only.
CREATE TABLE IF NOT EXISTS public.master_sheet_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger       text NOT NULL CHECK (trigger IN ('cron', 'manual', 'import')),
  triggered_by  uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  outcome       text NOT NULL DEFAULT 'running' CHECK (outcome IN ('running', 'ok', 'failed')),
  row_count     integer,
  error         text,
  kind          text NOT NULL DEFAULT 'read' CHECK (kind IN ('read', 'check')),
  run_seq       bigint GENERATED ALWAYS AS IDENTITY,
  check_outcome text CHECK (check_outcome IN ('running', 'ok', 'failed')),
  published_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS master_sheet_runs_run_seq_key ON public.master_sheet_runs (run_seq);
CREATE INDEX IF NOT EXISTS master_sheet_runs_triggered_by_idx ON public.master_sheet_runs (triggered_by);

CREATE TABLE IF NOT EXISTS public.master_sheet_rows (
  run_id        uuid NOT NULL REFERENCES public.master_sheet_runs(id) ON DELETE CASCADE,
  row_number    integer NOT NULL,
  sheet_row_id  text,
  is_live       boolean NOT NULL,
  name          text NOT NULL,
  data          jsonb NOT NULL,
  PRIMARY KEY (run_id, row_number)
);
CREATE INDEX IF NOT EXISTS master_sheet_rows_run_row_id_idx ON public.master_sheet_rows (run_id, sheet_row_id);

-- sheet Row ID <-> detachment. detachment_id NULL + skip_reason = "this sheet row has no app detachment". The unique index on
-- detachment_id refuses a second sheet row for one detachment (23505). ON DELETE RESTRICT: a paired detachment is never deleted silently.
CREATE TABLE IF NOT EXISTS public.master_sheet_links (
  sheet_row_id  text PRIMARY KEY,
  detachment_id uuid UNIQUE REFERENCES public.detachments(id) ON DELETE RESTRICT,
  skip_reason   text,
  paired_by     uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  paired_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT master_sheet_links_target CHECK (detachment_id IS NOT NULL OR skip_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS master_sheet_links_paired_by_idx ON public.master_sheet_links (paired_by);

-- What a preview showed: items [{sheet_row_id, detachment_id, field, old, new, group}]. Used once (consumed_at), by its creator, for 2 hours.
CREATE TABLE IF NOT EXISTS public.master_sheet_import_previews (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          uuid NOT NULL REFERENCES public.master_sheet_runs(id) ON DELETE CASCADE,
  created_by      uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '2 hours',
  items           jsonb NOT NULL,
  consumed_at     timestamptz,
  consumed_run_id uuid -- the fresh read that backed the apply; no FK on purpose (a bogus id must read as "stale", not as a 23503)
);
CREATE INDEX IF NOT EXISTS master_sheet_import_previews_run_idx ON public.master_sheet_import_previews (run_id);
CREATE INDEX IF NOT EXISTS master_sheet_import_previews_created_by_idx ON public.master_sheet_import_previews (created_by);

-- Every applied change: the restore source for an import. detachment_id has no FK so the history survives a deleted detachment.
CREATE TABLE IF NOT EXISTS public.master_sheet_import_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  preview_id    uuid REFERENCES public.master_sheet_import_previews(id) ON DELETE SET NULL,
  detachment_id uuid NOT NULL,
  field         text NOT NULL,
  old_value     jsonb,
  new_value     jsonb,
  applied_by    uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  applied_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS master_sheet_import_log_preview_idx ON public.master_sheet_import_log (preview_id);
CREATE INDEX IF NOT EXISTS master_sheet_import_log_detachment_idx ON public.master_sheet_import_log (detachment_id);
CREATE INDEX IF NOT EXISTS master_sheet_import_log_applied_by_idx ON public.master_sheet_import_log (applied_by);

-- The one-time cleanup's originals (section 6): the restore source for it. Service role only (an owner restore runs as the owner).
CREATE TABLE IF NOT EXISTS public.master_sheet_backfill_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id uuid NOT NULL,
  column_name   text NOT NULL,
  old_value     text,
  new_value     text,
  at            timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.master_sheet_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.master_sheet_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.master_sheet_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.master_sheet_import_previews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.master_sheet_import_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.master_sheet_backfill_log ENABLE ROW LEVEL SECURITY;

-- Grants (born closed). Sessions: SELECT only, on the five tables the page reads; the backfill log admits no session at all.
-- The service role (the reader and the cron) writes runs / rows / previews / logs.
REVOKE ALL ON public.master_sheet_runs, public.master_sheet_rows, public.master_sheet_links,
              public.master_sheet_import_previews, public.master_sheet_import_log, public.master_sheet_backfill_log
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.master_sheet_runs TO authenticated;
GRANT SELECT ON public.master_sheet_rows TO authenticated;
GRANT SELECT ON public.master_sheet_links TO authenticated;
GRANT SELECT ON public.master_sheet_import_previews TO authenticated;
GRANT SELECT ON public.master_sheet_import_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_runs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_rows TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_links TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_import_previews TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_import_log TO service_role;
-- table-grant-ok: master_sheet_backfill_log — written once by this migration, read by the owner's restore SQL; no session role needs it.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_backfill_log TO service_role;

-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_runs'
                 AND policyname = 'master_sheet_runs: clients viewers read') THEN
    CREATE POLICY "master_sheet_runs: clients viewers read" ON public.master_sheet_runs
      FOR SELECT TO authenticated
      USING ((SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_rows'
                 AND policyname = 'master_sheet_rows: clients viewers read') THEN
    CREATE POLICY "master_sheet_rows: clients viewers read" ON public.master_sheet_rows
      FOR SELECT TO authenticated
      USING ((SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_links'
                 AND policyname = 'master_sheet_links: clients viewers read') THEN
    CREATE POLICY "master_sheet_links: clients viewers read" ON public.master_sheet_links
      FOR SELECT TO authenticated
      USING ((SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_import_previews'
                 AND policyname = 'master_sheet_import_previews: creator reads') THEN
    CREATE POLICY "master_sheet_import_previews: creator reads" ON public.master_sheet_import_previews
      FOR SELECT TO authenticated
      USING (created_by = (SELECT auth.uid()) AND (SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'master_sheet_import_log'
                 AND policyname = 'master_sheet_import_log: clients viewers read') THEN
    CREATE POLICY "master_sheet_import_log: clients viewers read" ON public.master_sheet_import_log
      FOR SELECT TO authenticated
      USING ((SELECT public.master_sheet_can_view()));
  END IF;
END
$pol$;
-- END POLICIES

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. The import projection (what "the same sheet row" means for freshness)
-- ---------------------------------------------------------------------------------------------------------------------
-- A fixed slice of a parsed row's JSON: the name, status, live flag, batch, reliever ratio and every import spec. A row that
-- moved down a line (rowNumber) or whose headcount grid changed still projects the same; a changed batch or spec does not.
CREATE OR REPLACE FUNCTION public.master_sheet_import_projection(p_data jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
  SELECT jsonb_build_object(
    'name', p_data -> 'name',
    'status', p_data -> 'status',
    'isLive', p_data -> 'isLive',
    'batch', p_data -> 'batch',
    'relieverRatio', p_data -> 'relieverRatio',
    'specs', p_data -> 'specs')
$fn$;
REVOKE ALL ON FUNCTION public.master_sheet_import_projection(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.master_sheet_import_projection(jsonb) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. The two definer RPCs
-- ---------------------------------------------------------------------------------------------------------------------
-- master_sheet_set_link: pair / skip / unpair one sheet row. Lock order: link row, then (inside the pair checks) nothing else;
-- the import takes link rows first and detachments second, so the two never wait on each other in a cycle.
-- admin-tier-ok: master_sheet_set_link — the caller is gated by master_sheet_can_edit() (admin tier inside); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts: super_admin, department_manager, admin), not a role test.
CREATE OR REPLACE FUNCTION public.master_sheet_set_link(
  p_action        text,
  p_sheet_row_id  text,
  p_detachment_id uuid,
  p_skip_reason   text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_run    uuid;
  v_rows   integer;
  v_live   boolean;
  v_name   text;
  v_status text;
  v_prev   uuid;
  v_target record;
BEGIN
  IF NOT (SELECT public.master_sheet_can_edit()) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('pair', 'skip', 'unpair') OR btrim(coalesce(p_sheet_row_id, '')) = '' THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;

  -- Serialise with an import that holds this link (it locks link rows first). An unpair that waits here finds the
  -- apply's result committed; an apply that waits on this lock finds the link gone or re-pointed and is stale.
  PERFORM 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id FOR UPDATE;

  IF p_action = 'unpair' THEN
    -- p_detachment_id and p_skip_reason are what the caller's page showed (NULL detachment = a skipped row; NULL reason = a paired one): a link
    -- another editor has since replaced, even by a skip with another reason, is not deleted.
    DELETE FROM public.master_sheet_links WHERE sheet_row_id = p_sheet_row_id AND detachment_id IS NOT DISTINCT FROM p_detachment_id
                                            AND skip_reason IS NOT DISTINCT FROM p_skip_reason
    RETURNING detachment_id INTO v_prev;
    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id) THEN
        RAISE EXCEPTION 'master_sheet_link_changed' USING ERRCODE = 'P0001';
      END IF;
      RAISE EXCEPTION 'master_sheet_link_missing' USING ERRCODE = 'P0001';
    END IF;
    -- The trail lives in the transaction, so a direct RPC call leaves it too: who, when (created_at), which row, the target it had.
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  SELECT v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid),
         CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
              WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
              ELSE 'admin' END,
         'detachment.master_sheet.pair', 'master_sheet', p_sheet_row_id,
         jsonb_build_object('op', 'unpair', 'sheetRowId', p_sheet_row_id, 'detachmentId', NULL::uuid, 'previousDetachmentId', v_prev, 'source', 'rpc');
    RETURN;
  END IF;

  -- pair / skip need the latest successful read to hold this Row ID exactly once, on a live row.
  SELECT r.id INTO v_run FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1;
  IF v_run IS NULL THEN
    RAISE EXCEPTION 'master_sheet_row_not_in_latest_read' USING ERRCODE = 'P0001';
  END IF;
  SELECT count(*), bool_and(s.is_live), min(s.name), min(s.data ->> 'status')
    INTO v_rows, v_live, v_name, v_status
    FROM public.master_sheet_rows s
   WHERE s.run_id = v_run AND s.sheet_row_id = p_sheet_row_id;
  IF v_rows <> 1 OR NOT coalesce(v_live, false) THEN
    RAISE EXCEPTION 'master_sheet_row_not_in_latest_read' USING ERRCODE = 'P0001';
  END IF;

  IF p_action = 'skip' THEN
    IF btrim(coalesce(p_skip_reason, '')) = '' THEN
      RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
    END IF;
    -- A row that already has a link (paired or skipped) is changed only by unpair first: a stale page must not overwrite it.
    INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by)
    VALUES (p_sheet_row_id, NULL, btrim(p_skip_reason), v_uid)
    ON CONFLICT (sheet_row_id) DO NOTHING;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  SELECT v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid),
         CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
              WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
              ELSE 'admin' END,
         'detachment.master_sheet.pair', 'master_sheet', p_sheet_row_id,
         jsonb_build_object('op', 'skip', 'sheetRowId', p_sheet_row_id, 'detachmentId', NULL::uuid, 'previousDetachmentId', NULL::uuid, 'source', 'rpc');
    RETURN;
  END IF;

  -- pair
  IF p_detachment_id IS NULL THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;
  SELECT d.id, d.status, d.is_main_office,
         EXISTS (SELECT 1 FROM public.detachments c WHERE c.parent_detachment_id = d.id) AS has_subs
    INTO v_target
    FROM public.detachments d WHERE d.id = p_detachment_id;
  IF NOT FOUND OR v_target.status = 'terminated' THEN
    RAISE EXCEPTION 'master_sheet_pair_bad_target' USING ERRCODE = 'P0001';
  END IF;
  -- A combined "A / B" operational sheet row stands for a pool; it pairs to the app's main, not to one of its subs.
  IF v_status = 'operational' AND position('/' IN v_name) > 0 AND NOT (coalesce(v_target.is_main_office, false) OR v_target.has_subs) THEN
    RAISE EXCEPTION 'master_sheet_pair_needs_main' USING ERRCODE = 'P0001';
  END IF;
  -- A detachment already linked to ANOTHER sheet row raises 23505 on master_sheet_links_detachment_id_key (the action maps it).
  INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by)
  VALUES (p_sheet_row_id, p_detachment_id, NULL, v_uid)
  ON CONFLICT (sheet_row_id) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  SELECT v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid),
         CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
              WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
              ELSE 'admin' END,
         'detachment.master_sheet.pair', 'master_sheet', p_sheet_row_id,
         jsonb_build_object('op', 'pair', 'sheetRowId', p_sheet_row_id, 'detachmentId', p_detachment_id, 'previousDetachmentId', NULL::uuid, 'source', 'rpc');
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_set_link(text, text, uuid, text) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links. First statement is master_sheet_can_edit() (42501), which is the whole authorization; it writes master_sheet_links and appends one audit_log row per pair / skip / unpair.';
REVOKE ALL ON FUNCTION public.master_sheet_set_link(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_set_link(text, text, uuid, text) TO authenticated;

-- apply_master_sheet_import: one transaction. Order: edit gate; claim the preview (a second concurrent call blocks here and then
-- finds it used); fresh read evidence; per picked row "same sheet row" by projection; lock link rows (then they must still point
-- at the preview's detachment); lock the detachments FOR NO KEY UPDATE (not FOR UPDATE: it would conflict with the FOR KEY SHARE
-- every FK insert takes); typed validation; ONE update per detachment guarded by every field's IS NOT DISTINCT FROM old; log.
-- Any raise rolls back all of it, the claim included.
CREATE OR REPLACE FUNCTION public.apply_master_sheet_import(
  p_preview_id   uuid,
  p_fresh_run_id uuid,
  p_picks        jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET statement_timeout = '120s'
SET lock_timeout = '10s'
AS $fn$
DECLARE
  -- The only columns this function can ever write. Dynamic SQL below takes column names from here via format('%I'), never from the caller.
  c_fields constant text[] := ARRAY['batch_id', 'reliever_ratio', 'min_years_experience', 'height_req', 'lady_guard_required',
                                    'lg_height_req', 'education_req', 'uniform_type', 'ppe_exposed', 'ojt_allowance',
                                    'additional_req', 'final_interview_by', 'ojt_days'];
  v_uid     uuid := (SELECT auth.uid());
  v_prev    record;
  v_pick    jsonb;
  v_sid     text;
  v_field   text;
  v_count   integer;
  v_item    jsonb;
  v_chosen  jsonb := '[]'::jsonb;
  v_sids    text[] := ARRAY[]::text[];
  v_keys    text[] := ARRAY[]::text[];
  v_fresh   record;
  v_old_row record;
  v_link    record;
  v_nlinks  integer := 0;
  v_ndets   integer := 0;
  v_dets    uuid[];
  v_det     uuid;
  v_new     jsonb;
  v_old     jsonb;
  v_val     text;
  v_raw     text;
  v_sql     text;
  v_rows    integer;
BEGIN
  IF NOT (SELECT public.master_sheet_can_edit()) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_picks IS NULL OR jsonb_typeof(p_picks) <> 'array' OR jsonb_array_length(p_picks) = 0 THEN
    RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
  END IF;

  -- 1. Claim the preview first: one use, by its creator, before it expires.
  UPDATE public.master_sheet_import_previews pv
     SET consumed_at = now(), consumed_run_id = p_fresh_run_id
   WHERE pv.id = p_preview_id AND pv.consumed_at IS NULL AND pv.created_by = v_uid AND pv.expires_at > now()
  RETURNING pv.run_id, pv.items, pv.created_at INTO v_prev;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master_sheet_import_used' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Fresh read evidence: a read of this user, for an import, that started after the preview, finished within 5 minutes and is the newest ok read.
  --    The session cannot write runs, so it cannot forge one.
  IF p_fresh_run_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.master_sheet_runs r
        WHERE r.id = p_fresh_run_id AND r.kind = 'read' AND r.trigger = 'import' AND r.triggered_by = v_uid
          AND r.outcome = 'ok' AND r.started_at >= v_prev.created_at AND r.finished_at > now() - interval '5 minutes'
          -- and it is still the newest successful read: a later ok read (anyone's) supersedes it
          AND NOT EXISTS (SELECT 1 FROM public.master_sheet_runs n WHERE n.outcome = 'ok' AND n.run_seq > r.run_seq)) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 3. Parse the picks into the chosen preview items (each must exist exactly once in the preview, on an allowlisted field).
  FOR v_pick IN SELECT e.value FROM jsonb_array_elements(p_picks) AS e(value) LOOP
    -- NULL-safe: a pick without 'sheet_row_id' or 'fields' makes jsonb_typeof() NULL, which a plain <> would let through.
    IF jsonb_typeof(v_pick) IS DISTINCT FROM 'object' OR jsonb_typeof(v_pick -> 'sheet_row_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_pick -> 'fields') IS DISTINCT FROM 'array'
       OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(v_pick -> 'fields') = 'array' THEN v_pick -> 'fields' END), 0) = 0 THEN
      RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
    END IF;
    v_sid := v_pick ->> 'sheet_row_id';
    IF v_sid = ANY (v_sids) THEN
      RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
    END IF;
    v_sids := v_sids || v_sid;
    FOR v_field IN SELECT e.value FROM jsonb_array_elements_text(v_pick -> 'fields') AS e(value) LOOP
      IF NOT (v_field = ANY (c_fields)) THEN
        RAISE EXCEPTION 'master_sheet_import_bad_field' USING ERRCODE = 'P0001';
      END IF;
      IF (v_sid || '|' || v_field) = ANY (v_keys) THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
      v_keys := v_keys || (v_sid || '|' || v_field);
      SELECT count(*) INTO v_count FROM jsonb_array_elements(v_prev.items) AS it(value)
       WHERE it.value ->> 'sheet_row_id' = v_sid AND it.value ->> 'field' = v_field;
      IF v_count <> 1 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
      SELECT it.value INTO v_item FROM jsonb_array_elements(v_prev.items) AS it(value)
       WHERE it.value ->> 'sheet_row_id' = v_sid AND it.value ->> 'field' = v_field;
      v_chosen := v_chosen || jsonb_build_array(v_item);
    END LOOP;
  END LOOP;

  -- 4. The same sheet row: held exactly once, live, with the same import projection in the fresh read and the preview's read.
  FOREACH v_sid IN ARRAY v_sids LOOP
    SELECT count(*) INTO v_count FROM public.master_sheet_rows s WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_sid;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    SELECT count(*) INTO v_count FROM public.master_sheet_rows s WHERE s.run_id = v_prev.run_id AND s.sheet_row_id = v_sid;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    SELECT s.is_live, s.data INTO v_fresh FROM public.master_sheet_rows s WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_sid;
    SELECT s.data INTO v_old_row FROM public.master_sheet_rows s WHERE s.run_id = v_prev.run_id AND s.sheet_row_id = v_sid;
    IF NOT v_fresh.is_live
       OR public.master_sheet_import_projection(v_fresh.data) IS DISTINCT FROM public.master_sheet_import_projection(v_old_row.data) THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  -- 5. Lock the link rows (sorted), then each must still point at the detachment the preview named.
  FOR v_link IN
    SELECT l.sheet_row_id, l.detachment_id FROM public.master_sheet_links l
     WHERE l.sheet_row_id = ANY (v_sids) ORDER BY l.sheet_row_id FOR UPDATE
  LOOP
    v_nlinks := v_nlinks + 1;
    IF v_link.detachment_id IS NULL OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value)
          WHERE c.value ->> 'sheet_row_id' = v_link.sheet_row_id
            AND (c.value ->> 'detachment_id')::uuid IS DISTINCT FROM v_link.detachment_id) THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  IF v_nlinks <> cardinality(v_sids) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 6. The lady-guard group is one unit: if any member of a row was picked, every member the preview offered must be.
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_prev.items) AS it(value)
        WHERE it.value ->> 'group' = 'lg'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value)
                       WHERE c.value ->> 'sheet_row_id' = it.value ->> 'sheet_row_id' AND c.value ->> 'group' = 'lg')
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value)
                           WHERE c.value ->> 'sheet_row_id' = it.value ->> 'sheet_row_id' AND c.value ->> 'field' = it.value ->> 'field')) THEN
    RAISE EXCEPTION 'master_sheet_import_partial_group' USING ERRCODE = 'P0001';
  END IF;

  -- 7. Typed validation of every new value. A missing or JSON-null new is refused; false and 0 are real values.
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_chosen) AS e(value) LOOP
    v_field := v_item ->> 'field';
    v_val := v_item #>> '{new}';
    IF v_item -> 'new' IS NULL OR jsonb_typeof(v_item -> 'new') = 'null' THEN
      RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
    END IF;
    IF v_field IN ('lady_guard_required', 'ppe_exposed', 'ojt_allowance') THEN
      IF jsonb_typeof(v_item -> 'new') <> 'boolean' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'min_years_experience' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'number' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      IF v_val::numeric < 0 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'ojt_days' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'number' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      IF v_val::numeric <> trunc(v_val::numeric) OR v_val::numeric NOT BETWEEN 0 AND 60 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'reliever_ratio' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR v_val NOT IN ('4:1', '5:1', '6:1') THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'batch_id' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR v_val !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      -- The batch must still be active AND still carry the number the fresh sheet row names (a renumber since the preview is stale).
      IF NOT EXISTS (SELECT 1 FROM public.payroll_batches b
                       JOIN public.master_sheet_rows s ON s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id'
                      WHERE b.id = v_val::uuid AND b.active AND b.batch_number::text = s.data ->> 'batch') THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR btrim(v_val) = '' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;

  -- 8. Lock the detachments (sorted, FOR NO KEY UPDATE), then ONE guarded update per detachment.
  SELECT array_agg(DISTINCT (c.value ->> 'detachment_id')::uuid ORDER BY (c.value ->> 'detachment_id')::uuid)
    INTO v_dets FROM jsonb_array_elements(v_chosen) AS c(value);
  -- A uniform change fires the option-list statement trigger (shared advisory lock); option_list_rename takes that lock first and
  -- then updates detachments, so take it BEFORE the detachment row locks to keep one lock order.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value) WHERE c.value ->> 'field' = 'uniform_type') THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
  END IF;
  -- A detachment terminated since it was paired is no longer a target (the count check below then raises stale).
  FOR v_det IN SELECT d.id FROM public.detachments d WHERE d.id = ANY (v_dets) AND d.status <> 'terminated' ORDER BY d.id FOR NO KEY UPDATE LOOP
    v_ndets := v_ndets + 1;
  END LOOP;
  IF v_ndets <> cardinality(v_dets) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 8b. Re-check, now that the locks are held, what the checks above could only read before a lock wait.
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_chosen) AS e(value) WHERE e.value ->> 'field' IN ('batch_id', 'uniform_type')
                 ORDER BY e.value ->> 'field', e.value ->> 'new' LOOP
    IF v_item ->> 'field' = 'batch_id' THEN
      -- Lock the batch (FOR SHARE, in a fixed order) so the batch editor cannot renumber or deactivate it before the write.
      PERFORM 1 FROM public.payroll_batches b
        JOIN public.master_sheet_rows s ON s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id'
       WHERE b.id = (v_item ->> 'new')::uuid AND b.active AND b.batch_number::text = s.data ->> 'batch'
         FOR SHARE OF b;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      -- The preview stored the alias-resolved label; an option-list merge undone since means the sheet's own label now resolves elsewhere.
      SELECT s.data #>> '{specs,uniform}' INTO v_raw FROM public.master_sheet_rows s
       WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id';
      IF v_raw IS NULL OR public._option_list_resolve('uniform_type', v_raw, v_uid) IS DISTINCT FROM (v_item ->> 'new') THEN
        RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;
  FOREACH v_det IN ARRAY v_dets LOOP
    SELECT jsonb_object_agg(c.value ->> 'field', c.value -> 'new'), jsonb_object_agg(c.value ->> 'field', c.value -> 'old')
      INTO v_new, v_old
      FROM jsonb_array_elements(v_chosen) AS c(value) WHERE (c.value ->> 'detachment_id')::uuid = v_det;
    -- SET only the picked columns (so UPDATE OF triggers on other columns do not fire); WHERE carries every picked field's old value.
    SELECT 'UPDATE public.detachments d SET ' ||
             string_agg(format('%I = %s', f.col, f.set_expr), ', ') ||
           ' WHERE d.id = $3 AND ' ||
             string_agg(format('d.%I IS NOT DISTINCT FROM %s', f.col, f.old_expr), ' AND ')
      INTO v_sql
      FROM (
        SELECT k.col,
               CASE k.col
                 WHEN 'batch_id'              THEN format('($1 ->> %L)::uuid', k.col)
                 WHEN 'min_years_experience'  THEN format('($1 ->> %L)::numeric', k.col)
                 WHEN 'ojt_days'              THEN format('($1 ->> %L)::integer', k.col)
                 WHEN 'lady_guard_required'   THEN format('($1 ->> %L)::boolean', k.col)
                 WHEN 'ppe_exposed'           THEN format('($1 ->> %L)::boolean', k.col)
                 WHEN 'ojt_allowance'         THEN format('($1 ->> %L)::boolean', k.col)
                 ELSE format('btrim($1 ->> %L)', k.col)
               END AS set_expr,
               CASE k.col
                 WHEN 'batch_id'              THEN format('($2 ->> %L)::uuid', k.col)
                 WHEN 'min_years_experience'  THEN format('($2 ->> %L)::numeric', k.col)
                 WHEN 'ojt_days'              THEN format('($2 ->> %L)::integer', k.col)
                 WHEN 'lady_guard_required'   THEN format('($2 ->> %L)::boolean', k.col)
                 WHEN 'ppe_exposed'           THEN format('($2 ->> %L)::boolean', k.col)
                 WHEN 'ojt_allowance'         THEN format('($2 ->> %L)::boolean', k.col)
                 ELSE format('($2 ->> %L)', k.col)
               END AS old_expr
          FROM (SELECT unnest(c_fields) AS col) k
         WHERE v_new ? k.col
      ) f;
    -- A lone lg_height_req (the flag was already true at preview, so the planner did not offer it; step 6 forces the flag in whenever it
    -- was offered) is only valid while the flag is still true: another editor switching it off since makes the height orphaned.
    IF v_new ? 'lg_height_req' AND NOT v_new ? 'lady_guard_required' THEN
      v_sql := v_sql || ' AND d.lady_guard_required IS TRUE';
    END IF;
    -- The reverse: a lone flag is only valid while the height the preview left out (it equalled the sheet's) is still the saved one.
    IF v_new ? 'lady_guard_required' AND NOT v_new ? 'lg_height_req' THEN
      SELECT c.value INTO v_item FROM jsonb_array_elements(v_chosen) AS c(value)
       WHERE (c.value ->> 'detachment_id')::uuid = v_det AND c.value ->> 'field' = 'lady_guard_required';
      IF v_item ? 'lg_height_app' THEN
        v_sql := v_sql || ' AND d.lg_height_req IS NOT DISTINCT FROM ($2 ->> ''lg_height_req'')';
        v_old := v_old || jsonb_build_object('lg_height_req', v_item -> 'lg_height_app');
      END IF;
    END IF;
    EXECUTE v_sql USING v_new, v_old, v_det;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.master_sheet_import_log (preview_id, detachment_id, field, old_value, new_value, applied_by)
    -- new_value is what the row now HOLDS (a uniform alias is stored as its canonical label by the option-list trigger), not what the preview offered.
    SELECT p_preview_id, v_det, c.value ->> 'field', c.value -> 'old',
           (SELECT to_jsonb(d) -> (c.value ->> 'field') FROM public.detachments d WHERE d.id = v_det), v_uid
      FROM jsonb_array_elements(v_chosen) AS c(value) WHERE (c.value ->> 'detachment_id')::uuid = v_det;
  END LOOP;

  -- Last, after every write and so after every lock wait in this function (the batch FOR SHARE, the detachment updates and their triggers, the
  -- log insert's FOR KEY SHARE on the applier's profile row): a read that finished during any of them supersedes the supplied one, and raising
  -- here rolls every write back. Best effort: a read published between this check and COMMIT is equivalent to one published right after the
  -- commit. The written values stay guarded by the row locks and the per-field old-value WHERE above.
  IF EXISTS (SELECT 1 FROM public.master_sheet_runs r JOIN public.master_sheet_runs n ON n.outcome = 'ok' AND n.run_seq > r.run_seq
              WHERE r.id = p_fresh_run_id) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object('detachments', cardinality(v_dets), 'fields', jsonb_array_length(v_chosen));
END
$fn$;
COMMENT ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) IS
  'SECURITY DEFINER on purpose: it must write master_sheet_import_log and mark the preview used, for which the session holds no grant. First statement is master_sheet_can_edit() (42501), the only gate; writes only the allowlisted detachments columns, the log and the preview claim.';
REVOKE ALL ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 6. One-time cleanup of two legacy value shapes (logged first, originals restorable from master_sheet_backfill_log)
-- ---------------------------------------------------------------------------------------------------------------------
-- (a) height_req "SG - LG" with BOTH sides a complete height (5'6, 5'6 1/2) and SG >= LG in inches: SG stays in height_req, the
--     LG half moves to lg_height_req and lady_guard_required becomes true. Anything else is left untouched.
-- (b) education_req: the exact tokens SG / LG are dropped from the comma list; a value holding BOTH tokens is left alone (they
--     carry per-gender meaning); other text is kept; an empty result becomes NULL.
WITH h AS (
  SELECT d.id, d.height_req AS old_height, m[1] || '''' || m[2] || coalesce(m[3], '') AS sg, m[4] || '''' || m[5] || coalesce(m[6], '') AS lg
    FROM public.detachments d, LATERAL regexp_match(d.height_req, '^\s*(\d)''(\d{1,2})(\s?1/2)?\s*-\s*(\d)''(\d{1,2})(\s?1/2)?\s*$') AS m
   -- m: 1 feet, 2 whole inches, 3 half-inch suffix (SG); 4 feet, 5 whole inches, 6 half-inch suffix (LG). Inches are compared as captured, never re-read from "41/2".
   WHERE d.height_req IS NOT NULL AND m IS NOT NULL
     AND (m[1]::numeric * 12 + m[2]::numeric + CASE WHEN m[3] IS NOT NULL THEN 0.5 ELSE 0 END)
      >= (m[4]::numeric * 12 + m[5]::numeric + CASE WHEN m[6] IS NOT NULL THEN 0.5 ELSE 0 END)
), logged AS (
  INSERT INTO public.master_sheet_backfill_log (detachment_id, column_name, old_value, new_value)
  SELECT id, 'height_req', old_height, sg FROM h
  UNION ALL SELECT id, 'lg_height_req', NULL, lg FROM h
  UNION ALL SELECT id, 'lady_guard_required', 'false', 'true' FROM h
)
UPDATE public.detachments d
   SET height_req = h.sg, lg_height_req = h.lg, lady_guard_required = true
  FROM h
 WHERE d.id = h.id;

WITH e AS (
  SELECT d.id, d.education_req AS old_education,
         nullif(array_to_string(
           ARRAY(SELECT btrim(x.part) FROM unnest(string_to_array(d.education_req, ',')) WITH ORDINALITY AS x(part, ord)
                  WHERE upper(btrim(x.part)) NOT IN ('SG', 'LG') ORDER BY x.ord), ', '), '') AS new_education
    FROM public.detachments d
   WHERE d.education_req IS NOT NULL
     AND EXISTS (SELECT 1 FROM unnest(string_to_array(d.education_req, ',')) AS x(part) WHERE upper(btrim(x.part)) IN ('SG', 'LG'))
     AND NOT (
           EXISTS (SELECT 1 FROM unnest(string_to_array(d.education_req, ',')) AS x(part) WHERE upper(btrim(x.part)) = 'SG')
       AND EXISTS (SELECT 1 FROM unnest(string_to_array(d.education_req, ',')) AS x(part) WHERE upper(btrim(x.part)) = 'LG'))
), logged AS (
  INSERT INTO public.master_sheet_backfill_log (detachment_id, column_name, old_value, new_value)
  SELECT id, 'education_req', old_education, new_education FROM e
)
UPDATE public.detachments d
   SET education_req = e.new_education
  FROM e
 WHERE d.id = e.id;
