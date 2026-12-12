-- doc201 digests: a "delivered" marker and stale-claim reclaim on doc201_digest_claims (issues #1904, #1905; follow-ups of #1899).
--
-- WHY. Both once-per-ISO-week digests (the weekly HR overdue-promises digest, kind 'overdue_digest', and the HR licence-change notice,
-- kind 'license_offscreen_digest') claim their week BEFORE they send, and give the claim back when the send fails. If the release itself
-- fails (the same database outage that broke the send) or the function is killed between claim and send, the row stays and every later
-- run answers already_sent although nothing was delivered. A claim therefore needs a state: claimed (send not confirmed) versus delivered,
-- and an abandoned claim must be reclaimable.
--
-- WHAT.
--   1. doc201_digest_claims.delivered_at timestamptz DEFAULT now(), nullable. NULL = claimed, the send is not confirmed. The DEFAULT makes
--      every existing row and every insert by the code that is deployed today (the overdue claim RPC below, and the off-screen notice's direct
--      PostgREST insert) count as delivered, i.e. exactly today's behaviour; the new code inserts NULL explicitly through the RPCs.
--   2. doc201_digest_claim_take(kind, window, stale_seconds): one atomic claim for both digests. Returns claimed (with a fresh claim_token),
--      already_sent (a delivered row), or in_progress (an undelivered row younger than the stale window: another run is mid-send). An
--      undelivered row OLDER than the window is reclaimed in ONE UPDATE with a new token, so two concurrent reclaimers cannot both win and
--      the abandoned run's token is dead (it can neither mark delivered nor release).
--      doc201_digest_claim_delivered(kind, window, token): token-fenced, stamps delivered_at.
--      doc201_digest_claim_release(kind, window, token): token-fenced, deletes ONLY an undelivered row (a delivered claim is never deleted).
--   3. doc201_overdue_digest_figures(date): the numbers half of doc201_overdue_digest_claim, claiming nothing. doc201_overdue_digest_claim
--      is rebuilt on top of it with its OLD semantics byte for byte (it stays the entry point of the app that is deployed today).
--   4. COMMENT ON TABLE states the real writers (#1905): the old comment said only the SECURITY DEFINER RPCs write the table, but the
--      off-screen notice also inserts and deletes rows directly as service_role.
--
-- COMPATIBILITY. Applying this migration alone changes nothing for the deployed app: it only calls doc201_overdue_digest_claim /
-- doc201_overdue_digest_release (unchanged semantics) and writes/deletes claims directly (the default marks them delivered).
-- DEPLOY. Migration first (production only on the owner's explicit go); then the app that calls the new RPCs. Service role only.
-- BACKOUT: DROP FUNCTION doc201_digest_claim_take(text, text, int), doc201_digest_claim_delivered(text, text, uuid),
--          doc201_digest_claim_release(text, text, uuid), doc201_overdue_digest_figures(date);
--          then re-create doc201_overdue_digest_claim(date) from 20261109150000; ALTER TABLE doc201_digest_claims DROP COLUMN delivered_at;
--          (undelivered rows left by the new app would then read as delivered: a possibly missed notice that week, nothing worse).

ALTER TABLE public.doc201_digest_claims ADD COLUMN IF NOT EXISTS delivered_at timestamptz DEFAULT now();

-- No new table grant: the RPCs below are SECURITY DEFINER and the existing service_role grant (SELECT, INSERT, DELETE) is left as is.
COMMENT ON TABLE public.doc201_digest_claims IS
  'Once-per-window claims of the doc201 digests (one row per kind x ISO week, e.g. 2026-W46). Written by the SECURITY DEFINER claim RPCs: doc201_digest_claim_take / _delivered / _release (both digests) and the legacy doc201_overdue_digest_claim / _release (kept for the deploy window of 20261120100000). service_role also still holds direct SELECT/INSERT/DELETE (the HR licence notice inserted and deleted rows directly through PostgREST before 20261120100000); those grants stay so the deploy window is safe, and a later migration may revoke them. delivered_at: NULL = claimed, the send is not confirmed (reclaimable by doc201_digest_claim_take after the stale window); set = delivered (the default stamps rows written by older code as delivered). claim_token fences delivered/release to the run that holds the claim.';

-- ── The numbers, without a claim ─────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.doc201_overdue_digest_figures(p_today date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_week    text;
  v_totals  jsonb;
  v_top     jsonb;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'doc201_overdue_digest_figures: p_today is required' USING ERRCODE = '22023';
  END IF;
  IF extract(isodow FROM p_today) <> 1 THEN
    RETURN jsonb_build_object('status', 'not_monday');
  END IF;
  v_week := to_char(p_today, 'IYYY') || '-W' || to_char(p_today, 'IW');

  -- the projection the badges and the Overview card read: overdue promises (guard-held and with-supervisor, both lanes) of
  -- non-expired documents of active guards that have a detachment
  WITH o AS MATERIALIZED (
    SELECT r.detachment_id, COALESCE(NULLIF(r.detachment_name, ''), 'Unnamed detachment') AS detachment_name, r.employee_id, r.lane,
           (r.possession = 'with_supervisor') AS with_supervisor, r.overdue_days
      FROM public.doc201_copy_rows(p_today) r
     WHERE r.detachment_id IS NOT NULL
       AND NOT r.is_expired
       AND public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)
  ), per AS (
    SELECT d.detachment_id, max(d.detachment_name) AS detachment_name, count(*) AS overdue,
           count(*) FILTER (WHERE d.with_supervisor) AS ws, COALESCE(max(d.overdue_days), 0) AS worst
      FROM o d
     GROUP BY d.detachment_id
  )
  SELECT (SELECT jsonb_build_object(
                   'overdue', count(*),
                   'with_supervisor_overdue', count(*) FILTER (WHERE x.with_supervisor),
                   'current_lane', count(*) FILTER (WHERE x.lane = 'current'),
                   'pending_lane', count(*) FILTER (WHERE x.lane = 'pending'),
                   'guards', count(DISTINCT x.employee_id),
                   'detachments', count(DISTINCT x.detachment_id),
                   'worst_overdue_days', COALESCE(max(x.overdue_days), 0))
            FROM o x),
         (SELECT COALESCE(jsonb_agg(t.j ORDER BY t.rn), '[]'::jsonb)
            FROM (
              SELECT row_number() OVER (ORDER BY g.overdue DESC, g.worst DESC, g.detachment_name, g.detachment_id) AS rn,
                     jsonb_build_object('detachment_id', g.detachment_id, 'name', g.detachment_name, 'overdue', g.overdue,
                                        'with_supervisor_overdue', g.ws, 'worst_overdue_days', g.worst) AS j
                FROM per g
               ORDER BY g.overdue DESC, g.worst DESC, g.detachment_name, g.detachment_id
               LIMIT 5
            ) t)
    INTO v_totals, v_top;

  IF (v_totals ->> 'overdue')::int = 0 THEN
    RETURN jsonb_build_object('status', 'nothing', 'week', v_week);
  END IF;
  RETURN jsonb_build_object('status', 'figures', 'week', v_week, 'totals', v_totals, 'top', v_top);
END;
$$;

COMMENT ON FUNCTION public.doc201_overdue_digest_figures(date) IS
  'The numbers of the weekly HR overdue-promises digest WITHOUT a claim (20261120100000; the figures half of doc201_overdue_digest_claim). {status:not_monday} | {status:nothing, week} | {status:figures, week, totals, top 5 detachments}. The app takes the claim afterwards through doc201_digest_claim_take. Counts and detachment names only. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_overdue_digest_figures(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_overdue_digest_figures(date) TO service_role;

-- ── The legacy claim, same behaviour, now on top of the figures ──────────────────────────────────────────────────────────────────────
-- The INSERT leaves delivered_at to its DEFAULT (now()): a claim taken by this entry point counts as delivered, as before.
CREATE OR REPLACE FUNCTION public.doc201_overdue_digest_claim(p_today date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_fig   jsonb;
  v_week  text;
  v_token uuid;
BEGIN
  IF p_today IS NULL THEN
    RAISE EXCEPTION 'doc201_overdue_digest_claim: p_today is required' USING ERRCODE = '22023';
  END IF;
  v_fig := public.doc201_overdue_digest_figures(p_today);
  IF v_fig ->> 'status' <> 'figures' THEN
    RETURN v_fig;   -- not_monday | nothing: no claim
  END IF;
  v_week := v_fig ->> 'week';

  -- the claim: exactly one of any number of concurrent runs inserts the row
  INSERT INTO public.doc201_digest_claims (kind, window_key)
  VALUES ('overdue_digest', v_week)
  ON CONFLICT (kind, window_key) DO NOTHING
  RETURNING claim_token INTO v_token;
  IF v_token IS NULL THEN
    RETURN jsonb_build_object('status', 'already_sent', 'week', v_week);
  END IF;

  RETURN jsonb_build_object('status', 'claimed', 'week', v_week, 'claim_token', v_token, 'totals', v_fig -> 'totals', 'top', v_fig -> 'top');
END;
$$;

COMMENT ON FUNCTION public.doc201_overdue_digest_claim(date) IS
  'LEGACY entry point, kept for the deploy window of 20261120100000 (the app deployed before it calls this). Same behaviour as 20261109150000: Monday only (not_monday otherwise), {status:nothing} without a claim when none are overdue, otherwise claims (overdue_digest, ISO week) -- already_sent when a row exists, claimed with {week, claim_token, totals, top 5 detachments} to the single winner; the claim counts as delivered (delivered_at default). New code calls doc201_overdue_digest_figures + doc201_digest_claim_take instead. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_overdue_digest_claim(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_overdue_digest_claim(date) TO service_role;

-- ── The shared claim lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.doc201_digest_claim_take(p_kind text, p_window_key text, p_stale_after_seconds int)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token     uuid;
  v_delivered timestamptz;
  v_found     boolean;
  v_attempt   int := 0;
BEGIN
  IF p_kind IS NULL OR p_kind !~ '^[a-z0-9_.]{1,60}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_take: p_kind has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_window_key IS NULL OR p_window_key !~ '^[0-9]{4}-W[0-9]{2}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_take: p_window_key has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_stale_after_seconds IS NULL OR p_stale_after_seconds < 60 OR p_stale_after_seconds > 86400 THEN
    RAISE EXCEPTION 'doc201_digest_claim_take: p_stale_after_seconds must be 60..86400' USING ERRCODE = '22023';
  END IF;

  -- A concurrent release can delete the row between our steps; a couple of passes settle it.
  WHILE v_attempt < 3 LOOP
    v_attempt := v_attempt + 1;

    -- 1. first claim of the window (delivered_at NULL = send not confirmed); exactly one concurrent run inserts the row
    INSERT INTO public.doc201_digest_claims (kind, window_key, delivered_at)
    VALUES (p_kind, p_window_key, NULL)
    ON CONFLICT (kind, window_key) DO NOTHING
    RETURNING claim_token INTO v_token;
    IF v_token IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'claimed', 'claim_token', v_token);
    END IF;

    -- 2. reclaim an abandoned claim in ONE statement: the row lock plus the re-checked WHERE let exactly one of two reclaimers win
    UPDATE public.doc201_digest_claims
       SET claim_token = gen_random_uuid(), claimed_at = now()
     WHERE kind = p_kind AND window_key = p_window_key
       AND delivered_at IS NULL
       AND claimed_at < now() - make_interval(secs => p_stale_after_seconds)
    RETURNING claim_token INTO v_token;
    IF v_token IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'claimed', 'claim_token', v_token);
    END IF;

    -- 3. someone holds it
    SELECT c.delivered_at, true INTO v_delivered, v_found
      FROM public.doc201_digest_claims c
     WHERE c.kind = p_kind AND c.window_key = p_window_key;
    IF COALESCE(v_found, false) THEN
      IF v_delivered IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'already_sent');
      END IF;
      RETURN jsonb_build_object('status', 'in_progress');
    END IF;
    -- the row vanished (a release landed in between): go round and claim it
  END LOOP;
  RETURN jsonb_build_object('status', 'in_progress');
END;
$$;

COMMENT ON FUNCTION public.doc201_digest_claim_take(text, text, int) IS
  'Takes the once-per-window claim of a doc201 digest (20261120100000). {status:claimed, claim_token} to the single winner (a new row, or an undelivered row older than p_stale_after_seconds, reclaimed atomically with a NEW token); {status:already_sent} when the window was delivered; {status:in_progress} when an undelivered claim is younger than the stale window (another run is mid-send). p_kind and p_window_key are validated against the table checks, p_stale_after_seconds must be 60..86400 (22023 otherwise). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_digest_claim_take(text, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_digest_claim_take(text, text, int) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_digest_claim_delivered(p_kind text, p_window_key text, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows int;
BEGIN
  IF p_kind IS NULL OR p_kind !~ '^[a-z0-9_.]{1,60}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_delivered: p_kind has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_window_key IS NULL OR p_window_key !~ '^[0-9]{4}-W[0-9]{2}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_delivered: p_window_key has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_token IS NULL THEN
    RAISE EXCEPTION 'doc201_digest_claim_delivered: p_token is required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.doc201_digest_claims
     SET delivered_at = now()
   WHERE kind = p_kind AND window_key = p_window_key AND claim_token = p_token AND delivered_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

COMMENT ON FUNCTION public.doc201_digest_claim_delivered(text, text, uuid) IS
  'Marks a digest claim delivered after the send went out (20261120100000). Token-fenced: only the run that holds the current claim_token can do it, and only while the row is undelivered. Returns whether a row was marked. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_digest_claim_delivered(text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_digest_claim_delivered(text, text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_digest_claim_release(p_kind text, p_window_key text, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows int;
BEGIN
  IF p_kind IS NULL OR p_kind !~ '^[a-z0-9_.]{1,60}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_release: p_kind has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_window_key IS NULL OR p_window_key !~ '^[0-9]{4}-W[0-9]{2}$' THEN
    RAISE EXCEPTION 'doc201_digest_claim_release: p_window_key has the wrong shape' USING ERRCODE = '22023';
  END IF;
  IF p_token IS NULL THEN
    RAISE EXCEPTION 'doc201_digest_claim_release: p_token is required' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.doc201_digest_claims
   WHERE kind = p_kind AND window_key = p_window_key AND claim_token = p_token AND delivered_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

COMMENT ON FUNCTION public.doc201_digest_claim_release(text, text, uuid) IS
  'Gives back a digest claim after the send failed or found the kind disabled (20261120100000). Token-fenced, and ONLY an undelivered row is deleted: a delivered claim is never released. Returns whether a row was released. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_digest_claim_release(text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_digest_claim_release(text, text, uuid) TO service_role;
