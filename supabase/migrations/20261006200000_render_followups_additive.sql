-- 20261006200000_render_followups_additive.sql
-- Render follow-ups (PR D) — PART 1, ADDITIVE ONLY.
-- Spec: docs/superpowers/specs/2026-10-06-render-followups-design.md · Plan: docs/superpowers/plans/2026-10-06-render-followups.md
-- Applied to prod BEFORE the PR merges (owner OK). Harmless to the code deployed at that time:
--   nullable / defaulted columns, a NEW 4-arg RPC overload beside the old 3-arg one (Part 2 drops the old one),
--   a BEFORE UPDATE guard that only acts when ONLY round_windows_rev changed, and a service-role-only function.
SET check_function_bodies = off;

-- ── (b) DMC same-name placeholder: the "open key" ───────────────────────────────────────────
-- The placeholder that currently answers to a normalized name in a detachment. Part 2 makes
-- (detachment_id, placeholder_open_key) unique; retiring a placeholder sets it back to NULL.
-- Name normalization (every copy below, Part 2 and the claim RPC must match): runs of ASCII whitespace AND
-- U+00A0 (a name pasted from Excel / Word / chat) fold to one space. NBSP is in neither [[:space:]] nor \s, so
-- it is added with chr(160) — the source holds no invisible character (precedent: 20261005120000).
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS placeholder_open_key text;
COMMENT ON COLUMN public.employees.placeholder_open_key IS
  'DMC free-text placeholder open key: the normalized full_name (lower-cased, trimmed, every run of ASCII whitespace or U+00A0 folded to one space) for the ONE placeholder that answers to that name in its detachment; NULL once retired. Unique per detachment (Part 2 index).';

-- Backfill: the newest same-name placeholder per detachment holds the key. Idempotent (Part 2 re-runs it).
WITH ranked AS (
  SELECT id, detachment_id,
         lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) AS k,
         row_number() OVER (
           PARTITION BY detachment_id, lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')))
           ORDER BY created_at DESC, id ASC) AS rn
    FROM public.employees
   WHERE is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
     AND detachment_id IS NOT NULL AND full_name IS NOT NULL
)
UPDATE public.employees e
   SET placeholder_open_key = r.k
  FROM ranked r
 WHERE e.id = r.id AND r.rn = 1 AND r.k <> ''
   AND e.placeholder_open_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM public.employees h
                    WHERE h.detachment_id = r.detachment_id AND h.placeholder_open_key = r.k);

-- Unique NOW, not in Part 2: only the PR D code writes this column (the deployed code never does, and the
-- backfill above keys one row per name), so the index is harmless before merge — and the new code's race
-- handling depends on it from its first request (Codex plan review P1-5).
CREATE UNIQUE INDEX IF NOT EXISTS employees_placeholder_open_key_uniq
  ON public.employees (detachment_id, placeholder_open_key)
  WHERE placeholder_open_key IS NOT NULL;

-- Permanent name key: survives retirement, so "is a same-name placeholder already on THIS DMC?" sees
-- retired holders too (open key = who answers to the name now; name key = every placeholder ever made
-- for that name). Not unique.
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS placeholder_name_key text;
UPDATE public.employees
   SET placeholder_name_key = lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')))
 WHERE is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
   AND full_name IS NOT NULL AND placeholder_name_key IS NULL;
CREATE INDEX IF NOT EXISTS employees_placeholder_name_key_idx
  ON public.employees (detachment_id, placeholder_name_key) WHERE placeholder_name_key IS NOT NULL;

-- The whole free-text add in ONE transaction, serialized per (detachment, name). Called only by the
-- server action with the service role, after its role gate, detachment scope and period lock (SECURITY
-- INVOKER on purpose: service_role bypasses RLS, nobody else can execute it).
CREATE OR REPLACE FUNCTION public.dmc_claim_free_text_placeholder(
  p_detachment_id uuid, p_display_name text, p_period_start date, p_period_end date,
  p_added_by uuid, p_history text[]
) RETURNS TABLE(guard_id uuid, outcome text)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key    text := lower(btrim(regexp_replace(coalesce(p_display_name, ''), '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')));
  v_holder uuid;
  v_pair   text;
  v_tbl    text;
  v_col    text;
  v_hit    boolean := false;
BEGIN
  IF v_key = '' THEN RAISE EXCEPTION 'empty name' USING ERRCODE = '22023'; END IF;
  -- A NULL here would make the advisory lock below a silent no-op (it is STRICT), so refuse it first.
  IF p_detachment_id IS NULL OR p_period_start IS NULL OR p_period_end IS NULL OR p_added_by IS NULL THEN
    RAISE EXCEPTION 'detachment, period and added_by are required' USING ERRCODE = '22023';
  END IF;
  -- Validate the WHOLE history list up front (not only when a holder exists): only a real FK column of a
  -- public table into employees may be probed.
  FOREACH v_pair IN ARRAY coalesce(p_history, ARRAY[]::text[]) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.contype = 'f' AND c.confrelid = 'public.employees'::regclass
         AND r.relname = split_part(v_pair, '.', 1) AND a.attname = split_part(v_pair, '.', 2)) THEN
      RAISE EXCEPTION 'not a guard-history FK: %', v_pair USING ERRCODE = '22023';
    END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-placeholder:' || p_detachment_id::text || ':' || v_key, 0));

  -- Wedge guard (under the lock): a row still holding THIS name's open key although it no longer answers to the
  --    name — promoted (is_placeholder = false), given a guard code, or renamed — gives the key back. Without
  --    this, step 3's INSERT would hit the unique index for good (the name is un-addable on this detachment),
  --    and step 1 would call a renamed row "already on this DMC". Only the open key moves: the row and its
  --    permanent name key stay as they are. Same normalization expression as v_key above.
  UPDATE public.employees SET placeholder_open_key = NULL
   WHERE detachment_id = p_detachment_id AND placeholder_open_key = v_key
     AND NOT coalesce(is_placeholder AND guard_code IS NULL
                      AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key, false);

  -- 0. Adopt placeholders the pre-PR D code wrote (no keys) for this name — the Part 1/Part 2 backfill rule,
  --    scoped to this name and run under the lock, so a claim made between the deploy and Part 2 still sees
  --    an old row already on this DMC (Codex follow-up P1-1). Never-keyed rows only: a RETIRED holder always
  --    has its name key, so it is never re-opened here.
  IF NOT EXISTS (SELECT 1 FROM public.employees WHERE detachment_id = p_detachment_id AND placeholder_open_key = v_key) THEN
    UPDATE public.employees SET placeholder_open_key = v_key
     WHERE id = (SELECT id FROM public.employees
                  WHERE detachment_id = p_detachment_id AND is_placeholder AND guard_code IS NULL
                    AND employee_type = 'guard' AND placeholder_name_key IS NULL
                    AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key
                  ORDER BY created_at DESC, id ASC LIMIT 1);
  END IF;
  UPDATE public.employees SET placeholder_name_key = v_key
   WHERE detachment_id = p_detachment_id AND is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
     AND placeholder_name_key IS NULL
     AND lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key;

  -- 1. Any same-name placeholder (open OR retired) already on THIS period's roster → nothing to do.
  SELECT e.id INTO v_holder
    FROM public.employees e
    JOIN public.dmc_added_guards g ON g.guard_id = e.id
   WHERE e.detachment_id = p_detachment_id AND e.is_placeholder AND e.placeholder_name_key = v_key
     AND lower(btrim(regexp_replace(e.full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) = v_key   -- a renamed row no longer answers to the name
     AND g.detachment_id = p_detachment_id AND g.period_start = p_period_start AND g.period_end = p_period_end
   LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT v_holder, 'already_on_dmc'::text; RETURN;
  END IF;

  -- 2. The current holder of the name, if any.
  SELECT e.id INTO v_holder FROM public.employees e
   WHERE e.detachment_id = p_detachment_id AND e.placeholder_open_key = v_key AND e.is_placeholder
   FOR UPDATE;
  IF FOUND THEN
    FOREACH v_pair IN ARRAY coalesce(p_history, ARRAY[]::text[]) LOOP
      v_tbl := split_part(v_pair, '.', 1);
      v_col := split_part(v_pair, '.', 2);   -- validated above
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I = $1)', v_tbl, v_col) INTO v_hit USING v_holder;
      EXIT WHEN v_hit;
    END LOOP;
    IF NOT v_hit THEN
      INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by)
      VALUES (p_detachment_id, v_holder, p_period_start, p_period_end, p_added_by)
      ON CONFLICT DO NOTHING;   -- defensive only: step 1 already returned if this holder is on this roster, and the lock serializes same-name claims
      RETURN QUERY SELECT v_holder, 'reused'::text; RETURN;
    END IF;
    -- History: never hand it to a new same-name person. Retire (it keeps its rows and its name key).
    UPDATE public.employees SET placeholder_open_key = NULL WHERE id = v_holder;
  END IF;

  -- 3. A fresh placeholder takes the name, linked in the same transaction.
  INSERT INTO public.employees (full_name, employee_type, status, detachment_id, guard_code, is_placeholder,
                                placeholder_open_key, placeholder_name_key)
  VALUES (btrim(p_display_name), 'guard', 'on_duty', p_detachment_id, NULL, true, v_key, v_key)
  RETURNING id INTO v_holder;
  INSERT INTO public.dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by)
  VALUES (p_detachment_id, v_holder, p_period_start, p_period_end, p_added_by);
  RETURN QUERY SELECT v_holder, 'inserted'::text;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[]) TO service_role;

-- ── (d) manhour archive upload idempotency key ──────────────────────────────────────────────
ALTER TABLE public.manhour_documents ADD COLUMN IF NOT EXISTS client_submission_id uuid;
-- Same reasoning: only PR D writes it. Same shape as the 17 *_client_submission_id_key indexes.
CREATE UNIQUE INDEX IF NOT EXISTS manhour_documents_client_submission_id_key
  ON public.manhour_documents (client_submission_id)
  WHERE client_submission_id IS NOT NULL;

-- ── (f) round windows concurrency token ─────────────────────────────────────────────────────
-- A separate counter (not updated_at) so General-card edits never stale the windows editor.
ALTER TABLE public.inspection_configs ADD COLUMN IF NOT EXISTS round_windows_rev bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.replace_inspection_round_windows(
  p_detachment_id uuid,
  p_shift text,
  p_windows jsonb,
  p_expected_rev bigint
) RETURNS bigint
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_rev bigint;
BEGIN
  IF p_shift NOT IN ('DS','NS') THEN
    RAISE EXCEPTION 'shift must be DS or NS';
  END IF;
  SELECT round_windows_rev INTO v_rev
    FROM public.inspection_configs
   WHERE detachment_id = p_detachment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no inspection config for this detachment' USING ERRCODE = 'P0002';
  END IF;
  IF v_rev IS DISTINCT FROM p_expected_rev THEN
    -- EWT01 = business rule, never retried. (A 40001 here would be retried by PostgREST.)
    RAISE EXCEPTION 'round windows changed since they were loaded' USING ERRCODE = 'EWT01';
  END IF;
  DELETE FROM public.inspection_round_windows
   WHERE detachment_id = p_detachment_id AND shift = p_shift;
  INSERT INTO public.inspection_round_windows (detachment_id, shift, round_no, start_time, end_time)
  SELECT p_detachment_id, p_shift,
         (w->>'round_no')::int, (w->>'start_time')::time, (w->>'end_time')::time
    FROM jsonb_array_elements(p_windows) AS w;
  UPDATE public.inspection_configs
     SET round_windows_rev = v_rev + 1
   WHERE detachment_id = p_detachment_id;
  RETURN v_rev + 1;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.replace_inspection_round_windows(uuid, text, jsonb, bigint) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.replace_inspection_round_windows(uuid, text, jsonb, bigint) TO authenticated, service_role;

-- The OLD 3-arg overload stays callable until Part 2 drops it (requests in flight during the deploy, or a
-- direct PostgREST call). Same signature, so CREATE OR REPLACE keeps its grants; it now takes the same row
-- lock and bumps the same rev, so it can never slip a replace past the 4-arg overload's check.
CREATE OR REPLACE FUNCTION public.replace_inspection_round_windows(
  p_detachment_id uuid,
  p_shift text,
  p_windows jsonb
) RETURNS void
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_shift NOT IN ('DS','NS') THEN
    RAISE EXCEPTION 'shift must be DS or NS';
  END IF;
  PERFORM 1 FROM public.inspection_configs WHERE detachment_id = p_detachment_id FOR UPDATE;
  DELETE FROM public.inspection_round_windows
   WHERE detachment_id = p_detachment_id AND shift = p_shift;
  INSERT INTO public.inspection_round_windows (detachment_id, shift, round_no, start_time, end_time)
  SELECT p_detachment_id, p_shift,
         (w->>'round_no')::int, (w->>'start_time')::time, (w->>'end_time')::time
    FROM jsonb_array_elements(p_windows) AS w;
  UPDATE public.inspection_configs SET round_windows_rev = round_windows_rev + 1
   WHERE detachment_id = p_detachment_id;
END;
$$;

-- The rev bump above is an UPDATE, so inspection_configs_touch_trg moves updated_at — which is the
-- General card's concurrency token. Fires AFTER the touch trigger (BEFORE triggers run in name order:
-- "…_touch_trg" < "…_zz_…") and puts updated_at back when round_windows_rev is the ONLY change.
CREATE OR REPLACE FUNCTION public.inspection_configs_rev_keeps_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF NEW.round_windows_rev IS DISTINCT FROM OLD.round_windows_rev
     AND (to_jsonb(NEW) - 'round_windows_rev' - 'updated_at') = (to_jsonb(OLD) - 'round_windows_rev' - 'updated_at') THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.inspection_configs_rev_keeps_updated_at() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS inspection_configs_zz_rev_keeps_updated_at ON public.inspection_configs;
CREATE TRIGGER inspection_configs_zz_rev_keeps_updated_at
  BEFORE UPDATE ON public.inspection_configs
  FOR EACH ROW EXECUTE FUNCTION public.inspection_configs_rev_keeps_updated_at();

-- ── (g) renewal orphan-scan sweeper ─────────────────────────────────────────────────────────
-- Scans under employee-documents/renewals/ that NOTHING references, older than 48h (a timed-out
-- submit can commit late, and C2 keeps the scan on an uncertain outcome). The 48h floor is enforced
-- here, not trusted from the caller. Approve copies the scan to a NEW key and records that; the renewals/
-- original stays referenced by the approved submission. A record in employee_document_records that points
-- into renewals/ also counts as a reference (defence in depth).
CREATE OR REPLACE FUNCTION public.get_orphan_renewal_scans(older_than_hours int DEFAULT 48, limit_n int DEFAULT 500)
RETURNS TABLE(name text, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.name, o.created_at
    FROM storage.objects o
   WHERE o.bucket_id = 'employee-documents'
     AND o.name LIKE 'renewals/%'
     AND o.created_at < now() - make_interval(hours => greatest(coalesce(older_than_hours, 48), 48))
     -- referenced = any submission EXCEPT one withdrawn more than the threshold ago (withdraw no longer
     -- deletes its scan; this sweep does, once no live row can still need it)
     AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s
                      WHERE s.file_path = o.name
                        AND NOT (s.status = 'withdrawn'
                                 AND s.updated_at < now() - make_interval(hours => greatest(coalesce(older_than_hours, 48), 48))))
     AND NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = o.name)
   ORDER BY o.created_at, o.name
   LIMIT least(greatest(coalesce(limit_n, 500), 0), 1000);
$$;
REVOKE ALL ON FUNCTION public.get_orphan_renewal_scans(int, int) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_renewal_scans(int, int) TO service_role;
COMMENT ON FUNCTION public.get_orphan_renewal_scans(int, int) IS
  'Unreferenced renewal scans (employee-documents/renewals/) older than max(48h, arg). Service-role only; used by /api/cron/renewal-scan-sweep.';

-- A renewal submission may only reference a scan the sweeper cannot select yet.
-- INVARIANT: the sweeper (get_orphan_renewal_scans) selects only objects OLDER than 48h; a submission is accepted
-- only for objects YOUNGER than 24h (this function, called by performRenewalSubmit before the insert). The two
-- sets are disjoint and an object's age only grows, so a scan a delayed submit could still claim is never a
-- deletion candidate and no claim/tombstone protocol is needed. Do not raise this above, or lower the sweeper's
-- floor below, 24h/48h without redoing that argument. The 24h is read on the DATABASE clock.
CREATE OR REPLACE FUNCTION public.renewal_scan_is_fresh(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM storage.objects o
     WHERE o.bucket_id = 'employee-documents'
       AND o.name LIKE 'renewals/%'
       AND o.name = p_name
       AND o.created_at > now() - interval '24 hours'
  );
$$;
REVOKE ALL ON FUNCTION public.renewal_scan_is_fresh(text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.renewal_scan_is_fresh(text) TO service_role;
COMMENT ON FUNCTION public.renewal_scan_is_fresh(text) IS
  'True iff employee-documents/renewals/<name> exists and is under 24h old (DB clock). Disjoint from get_orphan_renewal_scans (over 48h). Service-role only; used by performRenewalSubmit.';

-- ── replay drift: 000_bootstrap_out_of_band.sql created these columns without the FKs prod has;
-- name-guarded, so a no-op on prod ─────────────────────────────────────────────────────────────────
-- Prod carries all three (ON DELETE SET NULL, validated). Without them a from-zero replay has 88 FK
-- columns into employees instead of 91, and scripts/check-placeholder-history.mjs (which lists these
-- three as guard history) would report them stale.
DO $slot_fks$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'branch_guard_slots_employee_id_fkey'
                  AND conrelid = 'public.branch_guard_slots'::regclass) THEN
    ALTER TABLE public.branch_guard_slots ADD CONSTRAINT branch_guard_slots_employee_id_fkey
      FOREIGN KEY (employee_id) REFERENCES public.employees(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'guard_slot_history_new_employee_id_fkey'
                  AND conrelid = 'public.guard_slot_history'::regclass) THEN
    ALTER TABLE public.guard_slot_history ADD CONSTRAINT guard_slot_history_new_employee_id_fkey
      FOREIGN KEY (new_employee_id) REFERENCES public.employees(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'guard_slot_history_old_employee_id_fkey'
                  AND conrelid = 'public.guard_slot_history'::regclass) THEN
    ALTER TABLE public.guard_slot_history ADD CONSTRAINT guard_slot_history_old_employee_id_fkey
      FOREIGN KEY (old_employee_id) REFERENCES public.employees(id) ON DELETE SET NULL;
  END IF;
END
$slot_fks$;
