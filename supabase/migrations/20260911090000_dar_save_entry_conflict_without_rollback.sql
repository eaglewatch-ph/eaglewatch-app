-- supabase/migrations/20260911090000_dar_save_entry_conflict_without_rollback.sql
--
-- Make the DAR optimistic-lock conflict RETURN instead of RAISE, so a conflict
-- stops being a rolled-back transaction.
--
-- WHY. From 2026-09-04 04:30 to 2026-09-10 08:57:49 UTC production CPU sat at
-- 100% and 98.5% of every transaction on the database was a rollback
-- (304,582,966 rollbacks vs 4,763,627 commits). The cause was this function's
-- conflict branch:
--
--     RAISE EXCEPTION 'dar_save_entry_locked: optimistic lock conflict'
--       USING ERRCODE = '40001';
--
-- '40001' is serialization_failure — the SQLSTATE that tells every layer above
-- "this is transient, try again". PostgREST took that literally. Eleven of its
-- backends re-issued the statement themselves, each in a FRESH virtual
-- transaction ~13ms apart (vxid 77/20762 → 20763 → 20764, session_line_num
-- 1, 2, 3…), and kept going for six days after the browser that started them
-- had gone. Measured on 2026-09-08 19:00-20:00 UTC — 4am PHT, nobody working,
-- ZERO requests in edge_logs — the same eleven source ports were still firing
-- ~33,000 errors an hour EACH, holding the whole PostgREST pool.
--
-- Only 40001 looped. In the same window on the same function, 22007 and 23505
-- occur 3-8 times on short-lived backends and never repeat. The retry is
-- specific to the serialization-failure class, which is exactly what the
-- optimistic lock was raising.
--
-- So the amplifier was not a runaway client. The application
-- (lib/dar/save-entry.ts) made about FIFTEEN requests; total edge_logs rows for
-- /rest/v1/rpc/dar_save_entry_locked across the whole of 09-04 was 84. See
-- docs/ship-reports/2026-09-11-dar-conflict-storm-audit-review.html.
--
-- CORRECTION TO 20260910090000. That migration's header (and the SCOPE note in
-- PR #1102) concluded the flood was NOT lib/dar/save-entry.ts and reached the
-- RPC directly, bypassing the action. That is wrong on mechanism: absence from
-- the gateway log meant a PostgREST-INTERNAL retry, not a caller bypassing the
-- gateway. The 4,503-reads-vs-121M-calls mismatch was real; the resolution is
-- that the 121M were retries of a handful of requests, not fresh calls.
-- #1102's practical conclusion stands — a per-user cap cannot stop a six-day
-- loop that has no client. THIS is the fix that stops it.
--
-- WHAT CHANGES. The conflict branch now RETURNs a row with `conflict = true`
-- carrying the entry as the server currently holds it. Three consequences:
--
--   1. The transaction COMMITS. A conflict costs a commit of zero changed rows
--      instead of an abort, so even a runaway client is a fraction of the CPU.
--   2. There is no 40001 for PostgREST to classify as retryable, so the
--      unbounded-retry amplifier has nothing to latch onto.
--   3. The caller gets the current row in the SAME round trip, which retires
--      the follow-up SELECT that PR #1102 added on the conflict path.
--
-- The diagnostic RAISE added by 20260910090000 ("remove once the caller is
-- found") goes with it. The caller is found.
--
-- !! DEPLOY ORDER: CODE FIRST, THEN THIS MIGRATION !!  The two orderings are
-- not symmetric:
--
--   NEW code + OLD function  -> SAFE. The old function still RAISEs 40001; the
--     action's `if (error)` branch still keys on both the SQLSTATE and the
--     literal 'optimistic lock conflict', and reports a conflict with no
--     snapshot, which the card handles as the reload banner.
--
--   OLD code + NEW function  -> UNSAFE. A conflict now returns HTTP 200 with a
--     populated `updated_at`, and the pre-change action reads `updated_at` off
--     the response as proof of a successful save. The card would report "saved"
--     for a write that did not happen and would adopt the OTHER writer's
--     timestamp as its own lock. No error anywhere.
--
-- So: let the Vercel deploy of the accompanying code land, THEN apply this.
-- Same reasoning as "data repair after the deploy, not before".
--
-- WHY DROP + CREATE AND NOT CREATE OR REPLACE. Adding columns to RETURNS TABLE
-- changes the function's return type, which CREATE OR REPLACE refuses
-- ("cannot change return type of existing function"). Both statements are in
-- this one migration, so they apply in a single transaction and there is no
-- window in which the function is missing. Checked before writing this: NOTHING
-- in the database depends on it — no trigger, no view, no other function
-- references dar_save_entry_locked — and no e2e/Playwright test names it. The
-- only caller is lib/dar/save-entry.ts.
--
-- !! THE TRAP IN THE DROP !!  A DROP discards the ACL that 20260910090000
-- tightened, and the CREATE hands a fresh one back — reachable by anon again,
-- silently. The REVOKE / GRANT pair below is therefore mandatory, not
-- decorative, and the DO block at the end asserts the result rather than
-- trusting it.
--
-- The mechanism is worth getting right, because the obvious reading is wrong.
-- 20260907130000 DID already revoke EXECUTE from public/anon/authenticated in
-- the default privileges for postgres-owned functions in this schema, and that
-- is live — measured 2026-09-11:
--
--   pg_default_acl (postgres, public, 'f') = {postgres=X, service_role=X}
--
-- It still does not make a new function born closed, and no
-- ALTER DEFAULT PRIVILEGES can. Postgres computes a new object's ACL as
-- acldefault() MERGED WITH the pg_default_acl rows, and for a function
--
--   acldefault('f','postgres'::regrole) = {=X/postgres, postgres=X/postgres}
--
-- — that leading `=X/` is a grant to PUBLIC, and PUBLIC covers anon and
-- authenticated. So the grant this REVOKE removes comes in via PUBLIC, not via
-- an explicit anon entry, and `REVOKE … FROM PUBLIC` is the load-bearing half
-- (naming anon as well is belt-and-braces, and harmless). The assertion block
-- therefore tests for the PUBLIC shapes `{=X/` and `,=X/`, not just `anon=`.
--
-- PRESERVED VERBATIM from the live definition (md5 383f201db96e1d30239b0f0d3072c2aa):
-- SECURITY INVOKER (no DEFINER), the 13-argument list and its types, the
-- `SET search_path TO 'public','extensions','pg_temp'` hardening from
-- 20260601140000 (npm run lint:plan-cache reads the FINAL proconfig — dropping
-- the SET here would silently unpin it), and both write branches including the
-- 20260903100000 'submitted'/'amended' amendment rule.

DROP FUNCTION IF EXISTS public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text,
  timestamp with time zone, timestamp with time zone,
  text, text[], uuid, boolean, timestamp with time zone
);

CREATE FUNCTION public.dar_save_entry_locked(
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
RETURNS TABLE(
  updated_at      timestamp with time zone,
  conflict        boolean,
  guard_id        uuid,
  status_code     text,
  time_in         timestamp with time zone,
  time_out        timestamp with time zone,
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

  RETURN QUERY SELECT
    v_row.updated_at, false, v_row.guard_id, v_row.status_code,
    v_row.time_in, v_row.time_out, v_row.unmanned_reason;
END;
$function$;

-- Restore the ACL the DROP discarded. A fresh CREATE is born with EXECUTE to
-- PUBLIC — which covers anon — so this REVOKE is what keeps 20260910090000's
-- lockdown in force (see the header for why the default-privileges revoke does
-- not do it for us).
-- Target state: {postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}.
REVOKE EXECUTE ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text,
  timestamp with time zone, timestamp with time zone,
  text, text[], uuid, boolean, timestamp with time zone
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.dar_save_entry_locked(
  uuid, date, uuid, text, uuid, text,
  timestamp with time zone, timestamp with time zone,
  text, text[], uuid, boolean, timestamp with time zone
) TO authenticated, service_role;

-- Assert the ACL rather than trust it: the whole point of the REVOKE above is
-- that its absence is SILENT. This holds on a from-zero replay too (the
-- function is created 40 lines up), so it needs no replay guard — there is no
-- prod-keyed row to find and nothing to skip when the count is zero.
DO $$
DECLARE
  v_acl text;
BEGIN
  SELECT COALESCE(proacl::text, '(default)') INTO v_acl
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'dar_save_entry_locked';

  IF v_acl IS NULL THEN
    RAISE EXCEPTION 'dar_save_entry_locked is missing after the DROP/CREATE';
  END IF;
  IF v_acl LIKE '%anon=%' THEN
    RAISE EXCEPTION 'dar_save_entry_locked still grants anon EXECUTE: %', v_acl;
  END IF;
  -- `=X/` with no grantee before it is a grant to PUBLIC.
  IF v_acl LIKE '%{=X/%' OR v_acl LIKE '%,=X/%' THEN
    RAISE EXCEPTION 'dar_save_entry_locked still grants PUBLIC EXECUTE: %', v_acl;
  END IF;
  IF v_acl NOT LIKE '%authenticated=X/%' THEN
    RAISE EXCEPTION 'dar_save_entry_locked lost the authenticated grant: %', v_acl;
  END IF;
  IF v_acl NOT LIKE '%service_role=X/%' THEN
    RAISE EXCEPTION 'dar_save_entry_locked lost the service_role grant: %', v_acl;
  END IF;

  RAISE NOTICE 'dar_save_entry_locked ACL verified: %', v_acl;
END $$;
