-- PR 3, Task 10B: dar_save_entry_locked RPC.
--
-- PostgREST upsert + .eq('updated_at', clientUpdatedAt) has fragile lock
-- semantics — on filter miss the upsert silently falls back to INSERT and
-- either errors or no-ops depending on ignoreDuplicates. This RPC makes the
-- lock explicit:
--   - If p_client_updated_at is provided, attempt locked UPDATE first. On
--     match, return the new updated_at. On no-match where a row exists,
--     raise ERRCODE '40001' (serialization_failure) so the caller can map
--     it to a 'conflict' response. On no-match where no row exists, fall
--     through to INSERT.
--   - If p_client_updated_at is NULL, plain UPSERT.

CREATE OR REPLACE FUNCTION dar_save_entry_locked(
  p_detachment_id     uuid,
  p_work_date         date,
  p_post_id           uuid,
  p_shift             text,
  p_guard_id          uuid,
  p_status_code       text,
  p_time_in           timestamptz,
  p_time_out          timestamptz,
  p_unmanned_reason   text,
  p_photo_urls        text[],
  p_updated_by        uuid,
  p_is_late           boolean,
  p_client_updated_at timestamptz
) RETURNS TABLE (updated_at timestamptz) LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_row dar_entries%ROWTYPE;
  -- dar_entries.photo_urls is NOT NULL with DEFAULT '{}'::text[]. The default
  -- doesn't apply when callers pass NULL explicitly, so we coalesce here so
  -- both UPDATE and INSERT paths satisfy the constraint when no photos are
  -- attached. Discovered via smoke test on 2026-05-29.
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
      is_late = p_is_late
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
    -- No row exists yet — fall through to INSERT below.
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
    is_late = EXCLUDED.is_late
  RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.updated_at;
END;
$$;

GRANT EXECUTE ON FUNCTION dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text, timestamptz, timestamptz, text, text[], uuid, boolean, timestamptz
) TO authenticated;
