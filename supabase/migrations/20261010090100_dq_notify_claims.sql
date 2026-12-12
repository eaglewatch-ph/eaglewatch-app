-- 20261010090100_dq_notify_claims.sql
-- Store-shift follow-ups 3, spec §6 (owner D2 = atomic guarantee): one "please confirm this post" message per store
-- and shift every DQ_NOTIFY_DEDUPE_DAYS, for the single Notify SA button AND the bulk Ask SAs action, even when two
-- admins press at once. Today's dedupe is read-then-insert in app code (and its read is unpaged past 1,000 rows).
-- Now: a claim row + the notification inserts commit in ONE transaction inside send_dq_confirm_post; an insert error
-- rolls the claim back, so there is never a claim without a delivery. A BEFORE INSERT trigger on notifications
-- refuses this kind unless that RPC set its transaction-local flag, so no other path can bypass the claim.
-- Cutover: applied right before the merge (the backfill + trigger creation are atomic under a table lock, see the DO
-- block at the end); until the deploy finishes, old lambdas' single Notify SA fails LOUDLY (error toast), never double-sends.
-- Rollback (owner's go; drop the trigger FIRST if the app is rolled back, or the old sender keeps failing loudly):
--   DROP TRIGGER trg_notifications_guard_dq_confirm_post ON public.notifications;
--   DROP FUNCTION public.notifications_guard_dq_confirm_post();
--   DROP FUNCTION public.send_dq_confirm_post(uuid, text, timestamptz, uuid, jsonb);
--   DROP TABLE public.dq_notify_claims;

CREATE TABLE IF NOT EXISTS public.dq_notify_claims (
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  shift         text NOT NULL CHECK (shift IN ('day', 'night')),
  claimed_at    timestamptz NOT NULL,
  claimed_by    uuid,
  PRIMARY KEY (detachment_id, shift)
);
ALTER TABLE public.dq_notify_claims ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: dq_notify_claims — no session role (anon / authenticated) holds any privilege. service_role is granted
-- SELECT/INSERT/UPDATE/DELETE below (the definer RPC writes it, server code may read it); the platform's default ACL may
-- give service_role more, as it does on every table.
REVOKE ALL ON public.dq_notify_claims FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dq_notify_claims TO service_role;

CREATE OR REPLACE FUNCTION public.send_dq_confirm_post(p_det uuid, p_shift text, p_since timestamptz, p_by uuid, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claimed boolean;
  v_prev    timestamptz;
  v_n       integer;
  v_ids     jsonb;
BEGIN
  IF p_det IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'detachment is required';
  END IF;
  IF p_shift IS NULL OR p_shift NOT IN ('day', 'night') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'shift must be day or night';
  END IF;
  IF p_since IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'since is required';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'no recipients';
  END IF;

  -- Claim. Two overlapping calls serialize on the PK: the second waits, then sees the first's fresh claimed_at
  -- (>= p_since), updates nothing and gets no row back.
  INSERT INTO public.dq_notify_claims AS c (detachment_id, shift, claimed_at, claimed_by)
  VALUES (p_det, p_shift, now(), p_by)
  ON CONFLICT (detachment_id, shift) DO UPDATE SET claimed_at = now(), claimed_by = EXCLUDED.claimed_by
    WHERE c.claimed_at < p_since
  RETURNING true INTO v_claimed;

  IF v_claimed IS NULL THEN
    SELECT claimed_at INTO v_prev FROM public.dq_notify_claims WHERE detachment_id = p_det AND shift = p_shift;
    RETURN jsonb_build_object('status', 'already_sent', 'sent_at', v_prev);
  END IF;

  PERFORM set_config('eaglewatch.dq_notify_send', 'on', true);
  INSERT INTO public.notifications (recipient_id, kind, related_guard_id, payload)
  SELECT (e.r->>'recipient_id')::uuid,
         'store_shifts.dq_confirm_post',
         nullif(e.r->>'related_guard_id', '')::uuid,
         -- only a JSON object is merged: a JSON null / string / array payload becomes {} (the stamp keys still land)
         CASE WHEN jsonb_typeof(e.r->'payload') = 'object' THEN e.r->'payload' ELSE '{}'::jsonb END
           || jsonb_build_object('detachment_id', p_det, 'shift', p_shift)
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(r, ord)
  ORDER BY e.ord;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('eaglewatch.dq_notify_send', 'off', true);
  -- Safety belt: a row that never landed (e.g. a future BEFORE INSERT trigger on notifications returning NULL) would
  -- otherwise leave recipient_ids below listing a recipient who got nothing. Raising rolls the claim back too.
  IF v_n <> jsonb_array_length(p_rows) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001',
      MESSAGE = format('send_dq_confirm_post inserted %s of %s notifications', v_n, jsonb_array_length(p_rows));
  END IF;
  -- The reply lists the recipients in the caller's order (the call is all-or-nothing, so these are the inserted ones).
  SELECT coalesce(jsonb_agg((e.r->>'recipient_id')::uuid ORDER BY e.ord), '[]'::jsonb) INTO v_ids
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(r, ord);

  RETURN jsonb_build_object('status', 'sent', 'inserted', v_n, 'recipient_ids', v_ids);
END
$$;
REVOKE ALL ON FUNCTION public.send_dq_confirm_post(uuid, text, timestamptz, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_dq_confirm_post(uuid, text, timestamptz, uuid, jsonb) TO service_role;

-- The guard. SECURITY INVOKER on purpose: inside the definer RPC current_user is the function owner, so a session
-- role (authenticated / anon) can never be the current_user of an insert that carries the flag -- a direct PostgREST
-- insert is refused even if the caller could set the flag.
CREATE OR REPLACE FUNCTION public.notifications_guard_dq_confirm_post()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'store_shifts.dq_confirm_post'
     AND (TG_OP = 'INSERT' OR OLD.kind IS DISTINCT FROM NEW.kind)
     AND (coalesce(current_setting('eaglewatch.dq_notify_send', true), '') <> 'on'
          OR current_user IN ('authenticated', 'anon')) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'store_shifts.dq_confirm_post is sent only through send_dq_confirm_post().';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.notifications_guard_dq_confirm_post() FROM PUBLIC, anon, authenticated;


-- CUTOVER (Codex plan check P1 + recheck R4). Everything above is inert until the guard trigger exists, so the only step
-- that must be atomic is: read history -> backfill the claims -> create the trigger, with NO legacy notification insert
-- able to land in between (a message an old server sent after the backfill read but before the trigger would have no claim,
-- and the next send would double-send). One DO block does it: LOCK TABLE ... SHARE ROW EXCLUSIVE blocks every INSERT /
-- UPDATE / DELETE on notifications from before the backfill reads until the block ends (plain reads, e.g. the bell's
-- unread counts, are NOT blocked: the trigger is replaced with CREATE OR REPLACE TRIGGER, which keeps the lock at SHARE ROW
-- EXCLUSIVE; a DROP TRIGGER would upgrade it to ACCESS EXCLUSIVE and block every read and risk deadlocks), and the
-- block is ONE statement, so the lock and the trigger are atomic however the file is applied. Do NOT hoist the LOCK to a
-- top-level statement: the Supabase CLI (`supabase db reset`, the CI replay) runs a file statement by statement with no
-- surrounding transaction, and a top-level LOCK TABLE then fails with "can only be used in transaction blocks". Inside a
-- function body the check does not apply and the lock lives to the end of the enclosing transaction (the DO statement
-- itself, or the whole file where a runner wraps one). Inserts of every kind wait for the few seconds this takes. The
-- lock waits at most 5 s (lock_timeout set INSIDE the block: a top-level SET LOCAL is a no-op without a transaction). If it
-- times out, nothing in the block applied: retry in a quiet minute. Every statement above is re-runnable (IF NOT EXISTS /
-- CREATE OR REPLACE / idempotent grants), so re-applying the whole file after a timeout is safe.
DO $cutover$
BEGIN
  -- Transaction-local: fail fast instead of queueing behind a long writer (precedent: 20261006170100_store_group_names_activate).
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE public.notifications IN SHARE ROW EXCLUSIVE MODE;

  -- Backfill from history: the latest actual send per (store, shift). Malformed / orphan payloads are skipped; the CASE
  -- guards the cast so a bad row can never abort the migration. Generic: a no-op where no such notifications exist.
  WITH parsed AS (
    SELECT CASE WHEN n.payload->>'detachment_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN (n.payload->>'detachment_id')::uuid END AS detachment_id,
           n.payload->>'shift' AS shift,
           n.created_at
    FROM public.notifications n
    WHERE n.kind = 'store_shifts.dq_confirm_post'
  )
  INSERT INTO public.dq_notify_claims (detachment_id, shift, claimed_at, claimed_by)
  SELECT p.detachment_id, p.shift, max(p.created_at), NULL
  FROM parsed p
  JOIN public.detachments d ON d.id = p.detachment_id
  WHERE p.shift IN ('day', 'night')
  GROUP BY p.detachment_id, p.shift
  ON CONFLICT (detachment_id, shift) DO UPDATE SET claimed_at = greatest(public.dq_notify_claims.claimed_at, EXCLUDED.claimed_at);

  CREATE OR REPLACE TRIGGER trg_notifications_guard_dq_confirm_post
    BEFORE INSERT OR UPDATE OF kind ON public.notifications
    FOR EACH ROW EXECUTE FUNCTION public.notifications_guard_dq_confirm_post();
END
$cutover$;
