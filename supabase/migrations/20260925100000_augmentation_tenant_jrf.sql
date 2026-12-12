-- 20260925100000_augmentation_tenant_jrf.sql
--
-- Tenant + JRF (Job Request Form) fields on augmentation reports. At a site
-- like Eton Centris, an "augmentation" is a tenant-paid extra guard (BDO,
-- Anytime Fitness, ...) — the client's own sheet records WHO asked/pays
-- (tenant) and the date the tenant SIGNED the JRF. Owner decisions (final,
-- see the PR brief):
--   1. Two nullable columns. One signed date, no reference number. NOT all
--      detachments use JRFs — blank is normal, NEVER flagged/warned/counted
--      anywhere; the UI renders a blank as a muted "—" / "Not recorded".
--   2. The filer may enter both, optionally, at filing time. Admins may add
--      or correct both from the review panel at ANY status (pending,
--      approved, awaiting_closeout, completed, rejected) — the JRF often
--      arrives on paper after the guard is already deployed. Supervisors do
--      not edit after filing (same as every other augmentation_reports
--      column — RLS already has no supervisor UPDATE policy, see below).
--   3. On approval, approve_augmentation_report() names the temporary
--      idof_entries line's post_assignment after the tenant (trimmed),
--      falling back to 'General' when blank — same as before this PR. When
--      an admin later corrects the tenant on a report whose linked temp
--      IDOF line still exists, the new set_augmentation_report_tenant_jrf()
--      RPC re-syncs that one line's post_assignment in the same statement.
--   4. sendAugmentationCloseoutSummary (lib/augmentation/notify.ts) appends
--      the tenant / JRF date to the accounting closeout notice when present
--      — code-only, no SQL change; not verified by this file's postcondition.
--
-- ── CHECK bounds, and why ────────────────────────────────────────────────
--   tenant_name:    NULL, or a CANONICAL value: no control characters
--                   anywhere (`!~ '[[:cntrl:]]'`), no leading/trailing
--                   whitespace, non-empty, <= 120 chars (matches
--                   reviewer_notes-class free text elsewhere in this table;
--                   120 is generous for "BDO — 4th flr Eton Centris").
--                   Measured empirically in a throwaway postgres:17-alpine
--                   (2026-09-25, see scripts/sql-arms for the arms): the
--                   single-arg `btrim(x)` this constraint used to read only
--                   strips the ASCII space character — `btrim(E'\t')` and
--                   `btrim(E'\n')` are BOTH no-ops (length unchanged), so the
--                   old `btrim(tenant_name) <> ''` shape let a PostgREST
--                   caller (the insert policy below does not pin
--                   tenant_name) store a bare tab/newline/NBSP or
--                   '  BDO  ' — approve_augmentation_report's own
--                   `NULLIF(btrim(...), '')` then wrote that straight onto
--                   the temp IDOF line's post_assignment, rendering blank.
--                   `!~ '[[:cntrl:]]'` catches tab/newline/CR (all in the
--                   POSIX control class) anywhere in the string. The
--                   remaining edge case is NBSP (U+00A0): it is NOT a
--                   control character and — measured the same way —
--                   POSIX `[[:space:]]` does NOT match it either
--                   (`chr(160) ~ '[[:space:]]'` is false), so a regex built
--                   only from those classes still misses it. `btrim(x, ' ' ||
--                   chr(160))` closes that: its two-arg form strips exactly
--                   the characters named, so it trims leading/trailing
--                   ASCII space AND NBSP (repeatedly, from both ends) while
--                   leaving internal spaces ("BDO Inc") alone; requiring
--                   `tenant_name = btrim(tenant_name, ' ' || chr(160))`
--                   rejects anything with a leading/trailing space or NBSP,
--                   and a separate `char_length(tenant_name) > 0` rejects
--                   the empty string specifically (NULL is the "blank" — an
--                   empty string is not, and IS NULL already short-circuits
--                   this whole branch via the outer OR).
--   jrf_signed_on:  NULL, or >= 2000-01-01 (keeps out obvious garbage like a
--                   1900 default) and <= report_date + 366 days. There is
--                   deliberately NO lower bound tied to report_date — a JRF
--                   is routinely signed well AFTER the guard is already
--                   deployed (the whole reason admins can correct it at any
--                   status), so "jrf_signed_on >= report_date" would reject
--                   the normal case. The upper bound exists only to catch a
--                   fat-fingered date (report next year) rather than to
--                   express any real business rule; 366 covers a slow
--                   closeout without policing genuine long-tail JRFs. Chosen
--                   deliberately looser than the analogous
--                   augmentation_reports_end_after_start_check, which is a
--                   real ordering constraint — this one is a typo net.
--
-- ── GRANTs: column-level check ───────────────────────────────────────────
-- augmentation_reports has NO per-column ACL (verified on prod: relacl is
-- `authenticated=arwd/postgres`, a whole-TABLE grant, and
-- pg_attribute.attacl is NULL for every column) — so `authenticated` already
-- has INSERT/SELECT/UPDATE/DELETE on any column that exists, including these
-- two the moment they're added. No new GRANT statement is needed or issued
-- here; the postcondition asserts the table stays column-ACL-free so this
-- stays true after this migration too.
--
-- RLS is unchanged and needs no new policy: "aug: insert own" pins specific
-- columns (review_status, idof_entry_id, reviewer_*, completed_*) to their
-- filing-time values but does not enumerate every column, so a filer may
-- freely set tenant_name / jrf_signed_on on INSERT today, satisfying
-- decision 2's "filer may enter both at filing" with no policy change.
-- "aug: admin update" is the ONLY UPDATE policy on this table (no supervisor
-- UPDATE policy exists at all) — supervisors already cannot edit a filed
-- report through PostgREST, satisfying decision 2's "supervisors do not edit
-- after filing". The new admin-edit RPC below runs SECURITY DEFINER as
-- service_role and bypasses RLS by design, same as every other augmentation
-- RPC; the server action gates the admin role before calling it.
BEGIN;

ALTER TABLE public.augmentation_reports
  ADD COLUMN IF NOT EXISTS tenant_name    text,
  ADD COLUMN IF NOT EXISTS jrf_signed_on  date;

ALTER TABLE public.augmentation_reports
  DROP CONSTRAINT IF EXISTS augmentation_reports_tenant_name_check;
ALTER TABLE public.augmentation_reports
  ADD CONSTRAINT augmentation_reports_tenant_name_check
  CHECK (
    tenant_name IS NULL
    OR (
      tenant_name !~ '[[:cntrl:]]'
      AND tenant_name = btrim(tenant_name, ' ' || chr(160))
      AND char_length(tenant_name) > 0
      AND char_length(tenant_name) <= 120
    )
  );

ALTER TABLE public.augmentation_reports
  DROP CONSTRAINT IF EXISTS augmentation_reports_jrf_signed_on_check;
ALTER TABLE public.augmentation_reports
  ADD CONSTRAINT augmentation_reports_jrf_signed_on_check
  CHECK (jrf_signed_on IS NULL OR (jrf_signed_on >= DATE '2000-01-01' AND jrf_signed_on <= report_date + 366));

-- ── approve_augmentation_report — restated VERBATIM from the LIVE prod
-- definition (pg_get_functiondef, read 2026-09-24; identical to the version
-- in 20260717170100_augmentation_rpcs.sql — no drift since it was written),
-- with exactly one change: post_assignment on the temporary IDOF line is now
-- the trimmed tenant name, falling back to 'General' when blank, instead of
-- the literal 'General'. Everything else — including the SECURITY DEFINER /
-- search_path pin and every other line — is unchanged. ──────────────────────
CREATE OR REPLACE FUNCTION public.approve_augmentation_report(p_report_id uuid, p_reviewer uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r public.augmentation_reports%ROWTYPE; v_idof uuid; v_rt text; v_ds int; v_ns int; v_name text; v_post_assignment text;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'pending' OR r.idof_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'report % is not pending / already has a ledger row', p_report_id; END IF;

  v_rt := CASE WHEN r.report_kind = 'temporary_reduction' THEN 'decrease' ELSE 'increase' END;
  v_ds := CASE WHEN r.shift = 'day'   THEN r.guards_count ELSE 0 END;
  v_ns := CASE WHEN r.shift = 'night' THEN r.guards_count ELSE 0 END;
  v_post_assignment := COALESCE(NULLIF(btrim(r.tenant_name), ''), 'General');
  SELECT full_name INTO v_name FROM public.employees WHERE id = r.augmenting_guard_id;

  INSERT INTO public.idof_entries (
    detachment_id, post_assignment, post_type, request_type, shift,
    start_date, end_date, hours_per_day,
    mon_ds_count,tue_ds_count,wed_ds_count,thu_ds_count,fri_ds_count,sat_ds_count,sun_ds_count,
    mon_ns_count,tue_ns_count,wed_ns_count,thu_ns_count,fri_ns_count,sat_ns_count,sun_ns_count,
    mon_count,tue_count,wed_count,thu_count,fri_count,sat_count,sun_count,
    remarks, created_by, augmentation_report_id, import_source
  ) VALUES (
    r.detachment_id, v_post_assignment, 'temporary', v_rt, r.shift,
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
END $function$;

-- CREATE OR REPLACE keeps the existing ACL (service_role only, since
-- 20260717170100), but restated explicitly anyway so this file is correct on
-- its own and lint:definer-grants doesn't have to trust that — matches the
-- pattern 20260924120000 used for the three RPCs it touched.
REVOKE EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid) TO service_role;

-- ── set_augmentation_report_tenant_jrf — new admin-edit RPC, modeled on the
-- LIVE prod set_augmentation_report_end_date (same shape: SECURITY DEFINER,
-- search_path pin, %ROWTYPE + FOR UPDATE, service-role-only EXECUTE, an
-- unused-but-present p_actor param kept for parity/future audit use exactly
-- like the end-date RPC's own p_actor). Unlike the end-date RPC it carries
-- NO review_status guard — decision 2 is explicit that admins may correct
-- tenant/JRF at ANY status, not just pending/approved, because the JRF
-- paperwork routinely lands after the report (and even the ledger window)
-- has closed. Ownership/detachment-scope is intentionally NOT checked here
-- either: only admins may call this action in the first place (server
-- action gates requireAdminSectionEdit, no supervisor path exists — see
-- decision 2), so there is no "whose report is this" question to ask,
-- unlike set_augmentation_report_end_date which a supervisor also calls for
-- their own report.
--
-- RETURNS the prior (pre-update) values it already holds after its own
-- `FOR UPDATE` — the caller's own pre-read (needed only for report_date, to
-- bound the JRF upper limit — report_date is immutable post-filing) happens
-- BEFORE this function takes the row lock, so under two concurrent admin
-- edits that pre-read can be stale by the time this RPC actually writes.
-- Returning the row-locked prior state lets the caller log a "before" that
-- is actually accurate, instead of a value that raced. `synced_line` is
-- true only when a linked line was found AND actually matched (id +
-- augmentation_report_id + post_type = 'temporary') — false covers both "no
-- linked line" and "linked line exists but isn't the temporary post this
-- report owns" (e.g. it was somehow repointed at a permanent post). This is
-- a NEW function in this migration, so its return type is fixed here —
-- CREATE OR REPLACE cannot change a function's return type later. ────────
CREATE OR REPLACE FUNCTION public.set_augmentation_report_tenant_jrf(
  p_report_id uuid, p_tenant_name text, p_jrf_signed_on date, p_actor uuid
)
 RETURNS TABLE (prev_tenant_name text, prev_jrf_signed_on date, idof_entry_id uuid, synced_line boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r public.augmentation_reports%ROWTYPE; v_tenant text; v_rows int := 0;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;

  -- Normalize with the SAME rule as the column CHECK above (leading/trailing
  -- ASCII space AND NBSP trimmed; NULLIF collapses an all-whitespace/NBSP
  -- result to NULL). Any other non-canonical shape (a control character
  -- anywhere, e.g. a stray tab) is NOT re-validated here — the column CHECK
  -- is the backstop and simply rejects the UPDATE below, same as any other
  -- write. The TS layer (lib/augmentation/tenant-jrf.ts) is the friendly
  -- front line; this normalization is belt-and-braces for a caller that
  -- reaches the RPC directly.
  v_tenant := NULLIF(btrim(p_tenant_name, ' ' || chr(160)), '');

  UPDATE public.augmentation_reports
    SET tenant_name = v_tenant, jrf_signed_on = p_jrf_signed_on, updated_at = now()
    WHERE id = p_report_id;

  -- Sync the linked TEMPORARY IDOF line's post_assignment only — same guard
  -- shape as every other augmentation RPC since 20260924120000 (belt and
  -- braces: a forged/stale idof_entry_id on an old row, or one repointed at
  -- a permanent post, never matches this AND clause, so it is never
  -- touched).
  IF r.idof_entry_id IS NOT NULL THEN
    UPDATE public.idof_entries
       SET post_assignment = COALESCE(v_tenant, 'General')
     WHERE id = r.idof_entry_id AND augmentation_report_id = r.id AND post_type = 'temporary';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT r.tenant_name, r.jrf_signed_on, r.idof_entry_id, (v_rows > 0);
END $function$;

REVOKE EXECUTE ON FUNCTION public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid) TO service_role;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'augmentation_reports' AND column_name = 'tenant_name'
  ) THEN
    problems := problems || format('tenant_name column is missing');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'augmentation_reports' AND column_name = 'jrf_signed_on'
  ) THEN
    problems := problems || format('jrf_signed_on column is missing');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.augmentation_reports'::regclass
                    AND conname = 'augmentation_reports_tenant_name_check') THEN
    problems := problems || format('augmentation_reports_tenant_name_check is missing');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.augmentation_reports'::regclass
                    AND conname = 'augmentation_reports_jrf_signed_on_check') THEN
    problems := problems || format('augmentation_reports_jrf_signed_on_check is missing');
  END IF;

  -- No per-column ACL should ever appear on this table (see the GRANTs note
  -- above) — a column-level grant here would mean a NEW column silently
  -- ships without authenticated's usual access next time one is added.
  IF EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'public.augmentation_reports'::regclass AND attacl IS NOT NULL
  ) THEN
    problems := problems || format('augmentation_reports has grown a per-column ACL');
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.approve_augmentation_report(uuid, uuid)'::regprocedure;
  IF v_src IS NULL OR v_src NOT LIKE '%COALESCE(NULLIF(btrim(r.tenant_name), ''''), ''General'')%' THEN
    problems := problems || format('approve_augmentation_report does not derive post_assignment from tenant_name');
  END IF;

  IF NOT has_function_privilege('service_role', 'public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid)', 'EXECUTE') THEN
    problems := problems || format('service_role cannot EXECUTE set_augmentation_report_tenant_jrf');
  END IF;
  IF has_function_privilege('anon', 'public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid)', 'EXECUTE') THEN
    problems := problems || format('anon can EXECUTE set_augmentation_report_tenant_jrf');
  END IF;
  IF has_function_privilege('authenticated', 'public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid)', 'EXECUTE') THEN
    problems := problems || format('authenticated can EXECUTE set_augmentation_report_tenant_jrf');
  END IF;

  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid)'::regprocedure;
  IF v_src IS NULL OR v_src NOT LIKE '%augmentation_report_id = r.id AND post_type = ''temporary''%' THEN
    problems := problems || format('set_augmentation_report_tenant_jrf does not guard the linked ledger row');
  END IF;
  IF v_src IS NULL OR v_src NOT LIKE '%btrim(p_tenant_name, '' '' || chr(160))%' THEN
    problems := problems || format('set_augmentation_report_tenant_jrf does not normalize with the canonical (space+NBSP) rule');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = 'public.set_augmentation_report_tenant_jrf(uuid, text, date, uuid)'::regprocedure
       AND p.proretset  -- RETURNS TABLE(...) is a set-returning function
  ) THEN
    problems := problems || format('set_augmentation_report_tenant_jrf no longer returns the prior-values row');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20260925100000: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;

COMMIT;
