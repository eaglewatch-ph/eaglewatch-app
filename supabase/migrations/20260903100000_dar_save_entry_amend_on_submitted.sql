-- supabase/migrations/20260903100000_dar_save_entry_amend_on_submitted.sql
--
-- A DAR row edited AFTER it was submitted must read as 'amended', not stay
-- 'submitted'. Until now dar_save_entry_locked never touched
-- draft_or_submitted in either of its update branches, so:
--   - the "Amending a submitted entry" badge in DARMobileCards was a claim the
--     data did not back,
--   - deriveStatus() could not tell a clean submit from a rewritten one.
--
-- INSERT still lands as 'draft' (a first save is a draft, not an amendment).
--
-- Preserved verbatim from the live definition: SECURITY INVOKER (no DEFINER),
-- the argument list, RETURNS TABLE(updated_at), and
-- `SET search_path TO 'public','extensions','pg_temp'` (added by the
-- 20260601140000 hardening pass — dropping it would silently un-harden the
-- function).
CREATE OR REPLACE FUNCTION public.dar_save_entry_locked(
  p_detachment_id uuid,
  p_work_date date,
  p_post_id uuid,
  p_shift text,
  p_guard_id uuid,
  p_status_code text,
  p_time_in timestamp with time zone,
  p_time_out timestamp with time zone,
  p_unmanned_reason text,
  p_photo_urls text[],
  p_updated_by uuid,
  p_is_late boolean,
  p_client_updated_at timestamp with time zone
)
RETURNS TABLE(updated_at timestamp with time zone)
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_row dar_entries%ROWTYPE;
  v_photos text[] := COALESCE(p_photo_urls, '{}'::text[]);
BEGIN
  IF p_client_updated_at IS NOT NULL THEN
    UPDATE dar_entries SET
      guard_id = p_guard_id,
      status_code = p_status_code,
      time_in = p_time_in,
      time_out = p_time_out,
      unmanned_reason = p_unmanned_reason,
      photo_urls = v_photos,
      updated_by_user_id = p_updated_by,
      is_late = p_is_late,
      draft_or_submitted = CASE
        WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended') THEN 'amended'
        ELSE dar_entries.draft_or_submitted
      END
    WHERE detachment_id = p_detachment_id
      AND work_date = p_work_date
      AND post_id = p_post_id
      AND shift = p_shift
      AND dar_entries.updated_at = p_client_updated_at
    RETURNING * INTO v_row;
    IF FOUND THEN
      RETURN QUERY SELECT v_row.updated_at;
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM dar_entries
      WHERE detachment_id = p_detachment_id
        AND work_date = p_work_date
        AND post_id = p_post_id
        AND shift = p_shift
    ) THEN
      RAISE EXCEPTION 'dar_save_entry_locked: optimistic lock conflict'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  INSERT INTO dar_entries (
    detachment_id, work_date, post_id, shift,
    guard_id, status_code, time_in, time_out, unmanned_reason, photo_urls,
    updated_by_user_id, is_late, draft_or_submitted
  ) VALUES (
    p_detachment_id, p_work_date, p_post_id, p_shift,
    p_guard_id, p_status_code, p_time_in, p_time_out, p_unmanned_reason, v_photos,
    p_updated_by, p_is_late, 'draft'
  )
  ON CONFLICT (detachment_id, work_date, post_id, shift) DO UPDATE SET
    guard_id = EXCLUDED.guard_id,
    status_code = EXCLUDED.status_code,
    time_in = EXCLUDED.time_in,
    time_out = EXCLUDED.time_out,
    unmanned_reason = EXCLUDED.unmanned_reason,
    photo_urls = EXCLUDED.photo_urls,
    updated_by_user_id = EXCLUDED.updated_by_user_id,
    is_late = EXCLUDED.is_late,
    draft_or_submitted = CASE
      WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended') THEN 'amended'
      ELSE dar_entries.draft_or_submitted
    END
  RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.updated_at;
END;
$function$;
