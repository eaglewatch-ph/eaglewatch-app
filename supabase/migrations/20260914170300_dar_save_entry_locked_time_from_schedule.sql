-- Carry time_from_schedule through the supervisor autosave / amendment RPC.
-- Spec §5.9, completing 20260914170100.
--
-- performDarSubmit stamps the flag on every row it writes, but the OTHER path
-- that reaches dtr_entries is saveDarEntry -> dar_save_entry_locked: it promotes
-- a submitted row to 'amended', which fires upsert_dtr_from_dar. Without the
-- flag here, amending any field of a signed row would silently clear a true
-- time_from_schedule back to the column default.
--
-- Adding a parameter cannot be done with CREATE OR REPLACE — it would leave the
-- 13-argument function in place as a second overload and make the PostgREST
-- call ambiguous. So this is a DROP + CREATE.
--
-- 🚨 A dropped-and-recreated function is born with the default `PUBLIC EXECUTE`
-- ACL: the 2026-09-07 default-privilege lockdown covered TABLES and SEQUENCES
-- only. The grants below restore EXACTLY what the live function held
-- (postgres, service_role, authenticated — no anon, no PUBLIC), and the REVOKE
-- must come first.
--
-- The new argument is last and defaults to false so the window between this
-- migration landing and the new bundle deploying does not 404 the autosave for
-- every supervisor mid-shift.

DROP FUNCTION IF EXISTS public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text, timestamptz, timestamptz, text, text[], uuid, boolean, timestamptz);

CREATE FUNCTION public.dar_save_entry_locked(
  p_detachment_id uuid,
  p_work_date date,
  p_post_id uuid,
  p_shift text,
  p_guard_id uuid,
  p_status_code text,
  p_time_in timestamptz,
  p_time_out timestamptz,
  p_unmanned_reason text,
  p_photo_urls text[],
  p_updated_by uuid,
  p_is_late boolean,
  p_client_updated_at timestamptz,
  p_time_from_schedule boolean DEFAULT false
)
RETURNS TABLE(
  updated_at timestamptz,
  conflict boolean,
  guard_id uuid,
  status_code text,
  time_in timestamptz,
  time_out timestamptz,
  unmanned_reason text
)
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_row dar_entries%ROWTYPE;
  v_photos text[] := COALESCE(p_photo_urls, '{}'::text[]);
BEGIN
  -- Every reference below is qualified (v_row.x / d.x). RETURNS TABLE declares
  -- its output columns as plpgsql variables, so a BARE `guard_id` in a query
  -- over dar_entries would be "column reference is ambiguous" at runtime — a
  -- failure tsc and vitest cannot see.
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
      time_from_schedule = p_time_from_schedule,
      draft_or_submitted = CASE
        WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended') THEN 'amended'
        ELSE dar_entries.draft_or_submitted
      END
    WHERE dar_entries.detachment_id = p_detachment_id
      AND dar_entries.work_date = p_work_date
      AND dar_entries.post_id = p_post_id
      AND dar_entries.shift = p_shift
      AND dar_entries.updated_at = p_client_updated_at
    RETURNING * INTO v_row;
    IF FOUND THEN
      RETURN QUERY SELECT
        v_row.updated_at, false, v_row.guard_id, v_row.status_code,
        v_row.time_in, v_row.time_out, v_row.unmanned_reason;
      RETURN;
    END IF;

    -- The lock did not match. If the row exists, somebody (or the same person's
    -- other tab) moved it: report the conflict AS DATA and hand back what the
    -- row now says, so the caller can re-arm its lock from a live value instead
    -- of staying wedged on a timestamp the row has already passed. No RAISE —
    -- see the header. If the row does NOT exist there is nothing to conflict
    -- with, and we fall through to the INSERT below exactly as before.
    --
    -- The EXISTS probe is deliberate rather than testing FOUND after a
    -- RETURN QUERY: neither FOUND nor ROW_COUNT is documented as being set by
    -- RETURN QUERY, so branching on it would be relying on unspecified
    -- behaviour. This keeps the original control flow (the branch the RAISE
    -- used to sit in) and costs one extra unique-index lookup.
    IF EXISTS (
      SELECT 1 FROM dar_entries d
      WHERE d.detachment_id = p_detachment_id
        AND d.work_date = p_work_date
        AND d.post_id = p_post_id
        AND d.shift = p_shift
    ) THEN
      RETURN QUERY
        SELECT d.updated_at, true, d.guard_id, d.status_code,
               d.time_in, d.time_out, d.unmanned_reason
        FROM dar_entries d
        WHERE d.detachment_id = p_detachment_id
          AND d.work_date = p_work_date
          AND d.post_id = p_post_id
          AND d.shift = p_shift;
      RETURN;
    END IF;
  END IF;

  INSERT INTO dar_entries (
    detachment_id, work_date, post_id, shift,
    guard_id, status_code, time_in, time_out, unmanned_reason, photo_urls,
    updated_by_user_id, is_late, draft_or_submitted, time_from_schedule
  ) VALUES (
    p_detachment_id, p_work_date, p_post_id, p_shift,
    p_guard_id, p_status_code, p_time_in, p_time_out, p_unmanned_reason, v_photos,
    p_updated_by, p_is_late, 'draft', p_time_from_schedule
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
    time_from_schedule = EXCLUDED.time_from_schedule,
    draft_or_submitted = CASE
      WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended') THEN 'amended'
      ELSE dar_entries.draft_or_submitted
    END
  RETURNING * INTO v_row;

  RETURN QUERY SELECT
    v_row.updated_at, false, v_row.guard_id, v_row.status_code,
    v_row.time_in, v_row.time_out, v_row.unmanned_reason;
END;
$function$;

REVOKE ALL ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text, timestamptz, timestamptz, text, text[], uuid, boolean, timestamptz, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text, timestamptz, timestamptz, text, text[], uuid, boolean, timestamptz, boolean)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text, timestamptz, timestamptz, text, text[], uuid, boolean, timestamptz, boolean)
  TO service_role;
