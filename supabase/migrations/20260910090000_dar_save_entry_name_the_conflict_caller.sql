-- supabase/migrations/20260910090000_dar_save_entry_name_the_conflict_caller.sql
--
-- INCIDENT 2026-09-10: production CPU pinned at 100% since 2026-09-04 12:30 PHT.
--
-- Something is calling dar_save_entry_locked ~100x/second, 24/7, with a
-- p_client_updated_at that can never match, and retrying forever:
--   * 8,638,005 `optimistic lock conflict` ERRORs in the last 24h, dead flat
--     at 359,950/hour (identical at 03:00 and 15:00 — a machine, not people),
--   * 11 PostgREST backends opened 04:30-04:51 UTC on 2026-09-04 are producing
--     all of it (~785k errors each per day) and hold the whole PostgREST pool,
--   * database-wide: 304,582,966 rollbacks vs 4,763,627 commits (98.5% failed),
--   * only 7 calls have SUCCEEDED in 14 days.
--
-- It is NOT lib/dar/save-entry.ts: that action runs a `detachments` deadline
-- read and a `dar_entries` prior-row read before the RPC, and those ran 4,503
-- times in 14 days — not 121 million. The flood also never reaches the API
-- gateway logs. So the caller is hitting /rest/v1/rpc/dar_save_entry_locked
-- directly and we cannot see its JWT from another backend.
--
-- This migration does two things, both one-line reversible:
--
-- 1. Names the caller in the conflict error. The RAISE already fires 100x/sec;
--    adding `sub`/`role` + the row key costs nothing extra and identifies the
--    caller from a single log line. Only `sub` and `role` are extracted — the
--    raw claims blob carries the user's email and must not reach the logs.
--    The extraction sits INSIDE the conflict branch (not the hot path) and is
--    wrapped so a malformed claims header cannot replace the 40001 with a cast
--    error — lib/dar/save-entry.ts keys on both `40001` and the literal
--    substring 'optimistic lock conflict', and both are preserved.
--
-- 2. Revokes EXECUTE from PUBLIC and anon. The function was executable by
--    PUBLIC (`=X/postgres`), so an unauthenticated loop with the public anon
--    key was possible. Nothing legitimate calls it that way: saveDarEntry runs
--    server-side under the caller's session (role `authenticated`).
--
-- Preserved verbatim from the live definition (md5 e748ee1f53020976991e54f92a810953):
-- SECURITY INVOKER (no DEFINER), the argument list, RETURNS TABLE(updated_at),
-- `SET search_path TO 'public','extensions','pg_temp'` (from the 20260601140000
-- hardening pass), and both UPDATE/INSERT branches including the
-- 20260903100000 'submitted'/'amended' amendment rule.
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
  v_claims jsonb;
  v_who text;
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
      -- INCIDENT DIAGNOSTIC (2026-09-10) — remove once the caller is found.
      BEGIN
        v_claims := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
        v_who := COALESCE(v_claims->>'sub', '-') || '/' || COALESCE(v_claims->>'role', '-');
      EXCEPTION WHEN OTHERS THEN
        v_who := 'unparsed';
      END;
      RAISE EXCEPTION 'dar_save_entry_locked: optimistic lock conflict [jwt=% by=% det=% date=% post=% shift=% client_ts=%]',
        v_who, p_updated_by, p_detachment_id, p_work_date, p_post_id, p_shift, p_client_updated_at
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

-- The function was `=X/postgres` (PUBLIC) + anon + authenticated + service_role.
-- Close the two that nothing legitimate uses.
REVOKE EXECUTE ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text,
  timestamp with time zone, timestamp with time zone,
  text, text[], uuid, boolean, timestamp with time zone
) FROM PUBLIC, anon;
