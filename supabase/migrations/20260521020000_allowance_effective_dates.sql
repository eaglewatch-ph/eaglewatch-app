-- Task 33: effective-dated allowance ranges.
--
-- Adds (effective_from, effective_to) to detachment_supervisor_allowance so
-- a (detachment, supervisor) pair can have a history of allowance amounts —
-- the math drawer's 12-month chart can replay any past date accurately, and
-- a future "audit as of YYYY-MM-DD" feature has the data it needs.
--
-- The audit table (detachment_supervisor_allowance_audit) is unchanged —
-- it still captures every write event via to_jsonb(OLD/NEW). The new
-- columns just appear in those JSON blobs going forward.
--
-- Backfill safety: live DB currently has 0 rows in this table, so the
-- backfill UPDATE is a no-op. If rows existed, they'd inherit
-- effective_from = updated_at::date and effective_to = NULL (active).

ALTER TABLE public.detachment_supervisor_allowance
  ADD COLUMN id              uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN effective_from  date NOT NULL DEFAULT current_date,
  ADD COLUMN effective_to    date NULL;

UPDATE public.detachment_supervisor_allowance
   SET effective_from = updated_at::date
 WHERE updated_at IS NOT NULL;

-- Replace the old composite PK with a surrogate id, plus a unique partial
-- index that enforces "at most one active row per (det, emp)".
ALTER TABLE public.detachment_supervisor_allowance
  DROP CONSTRAINT IF EXISTS detachment_supervisor_allowance_pkey;
ALTER TABLE public.detachment_supervisor_allowance
  ADD PRIMARY KEY (id);
CREATE UNIQUE INDEX uniq_dsa_active
  ON public.detachment_supervisor_allowance (detachment_id, employee_id)
  WHERE effective_to IS NULL;
CREATE INDEX idx_dsa_lookup
  ON public.detachment_supervisor_allowance (detachment_id, employee_id, effective_from);

-- ─── apply_supervisor_allowance RPC ────────────────────────────────────────
-- Single entry point used by every caller that writes an allowance value
-- (the Supervisors-tab inline editor, bulk paste, copy-from-detachment).
-- Handles the three cases:
--
--   (a) No active row exists → INSERT a new range starting today.
--   (b) Active row exists, values match → no-op (idempotent saves).
--   (c) Active row exists, effective_from = today → UPDATE in place
--       (admin saved twice in one day — don't create micro-ranges).
--   (d) Active row exists, effective_from < today → CLOSE the prior
--       range (set effective_to = today - 1) and INSERT a fresh active.
--
-- SECURITY INVOKER so the existing admin-only RLS policy on the table
-- still gates writes. The function only has effect when the caller is
-- already authorized to write.

CREATE OR REPLACE FUNCTION public.apply_supervisor_allowance(
  p_detachment_id   uuid,
  p_employee_id     uuid,
  p_client          text,
  p_agency          text,
  p_count_override  integer,
  p_standard_override text
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = 'public'
AS $$
DECLARE
  v_active_id     uuid;
  v_active_from   date;
  v_active_same   boolean;
  v_today         date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  SELECT id, effective_from,
    (client_subsidized   IS NOT DISTINCT FROM p_client
     AND agency_subsidized IS NOT DISTINCT FROM p_agency
     AND count_override    IS NOT DISTINCT FROM p_count_override
     AND standard_override IS NOT DISTINCT FROM p_standard_override)
  INTO v_active_id, v_active_from, v_active_same
    FROM public.detachment_supervisor_allowance
   WHERE detachment_id = p_detachment_id
     AND employee_id   = p_employee_id
     AND effective_to IS NULL
   LIMIT 1;

  IF v_active_id IS NULL THEN
    INSERT INTO public.detachment_supervisor_allowance
      (detachment_id, employee_id, client_subsidized, agency_subsidized,
       count_override, standard_override, effective_from, updated_at, updated_by)
    VALUES
      (p_detachment_id, p_employee_id, p_client, p_agency,
       p_count_override, p_standard_override, v_today, now(), auth.uid());
    RETURN;
  END IF;

  IF v_active_same THEN
    RETURN;
  END IF;

  IF v_active_from = v_today THEN
    UPDATE public.detachment_supervisor_allowance
       SET client_subsidized = p_client,
           agency_subsidized = p_agency,
           count_override    = p_count_override,
           standard_override = p_standard_override,
           updated_at        = now(),
           updated_by        = auth.uid()
     WHERE id = v_active_id;
    RETURN;
  END IF;

  -- Close prior range one day before today; the new active range opens today.
  UPDATE public.detachment_supervisor_allowance
     SET effective_to = v_today - 1
   WHERE id = v_active_id;

  INSERT INTO public.detachment_supervisor_allowance
    (detachment_id, employee_id, client_subsidized, agency_subsidized,
     count_override, standard_override, effective_from, updated_at, updated_by)
  VALUES
    (p_detachment_id, p_employee_id, p_client, p_agency,
     p_count_override, p_standard_override, v_today, now(), auth.uid());
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_supervisor_allowance(uuid, uuid, text, text, integer, text) TO authenticated;
