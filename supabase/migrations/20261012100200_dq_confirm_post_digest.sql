-- 20261012100200_dq_confirm_post_digest.sql
-- Store-shift follow-ups 4, Task 3. Bulk "Ask SAs" used to send one card per (store, shift), so an SA with 8 blank stores
-- got 8 messages. send_dq_confirm_post_digest claims MANY (store, shift) pairs and delivers ONE card per recipient
-- listing every store that recipient has to answer for, in one transaction. Same dedupe guarantee as the single RPC
-- (20261010090100): a claim is taken only together with a delivery, and an error rolls the whole call back.
--   * The single "Notify SA" button keeps using send_dq_confirm_post (one store, one card per login) unchanged.
--   * The card keeps the kind store_shifts.dq_confirm_post, so the registry entry, per-user opt-out and the existing
--     guard trigger (trg_notifications_guard_dq_confirm_post) apply as they are: this function sets the same
--     transaction-local flag eaglewatch.dq_notify_send, and a session role still cannot insert the kind (the guard
--     keys on current_user, and INSERT on notifications is revoked from authenticated by 20261012100100).
--   * payload = the caller's row payload || {digest: true, stores: [{detachment_id, shift, store}, ...]}. A digest
--     payload has NO top-level detachment_id / shift (it has many): readers go through payload.stores
--     (lib/notifications/render-personal.ts). dq_notify_claims is the dedupe source of truth, not the notification rows.
--
-- Inputs. p_pairs: [{detachment_id, shift, store}], distinct on (detachment_id, shift). p_rows: [{recipient_id,
-- related_guard_id, payload, pairs: [0-based index into p_pairs]}], one row per recipient login. Every pair must be
-- referenced by at least one row (a claim without any delivery is never taken). Bad input raises 22023.
--
-- Stale logins: notifications.recipient_id references auth.users, but the caller's logins come from employees.user_id /
-- linked_user_ids (no FK), so a deleted login would fail the FK and sink the whole batch. Rows whose recipient is not in
-- auth.users are dropped BEFORE any claim; a pair left with no valid row is NOT claimed and comes back with status
-- 'no_recipient' (the app reports it as the existing no_login skip). The belts below count only valid rows.
--
-- Claims are taken in (detachment_id, shift) order, so two overlapping bulk calls lock their shared pairs in the same
-- order and cannot deadlock. Per row only the pairs this call actually claimed are kept; a row left with none is
-- skipped. Safety belts (raise => the claims roll back too): the number of inserted cards equals the number of rows
-- with at least one claimed pair, and every claimed pair is in at least one inserted card.
--
-- The caller's row payload may not carry detachment_id / shift / note (those keys describe ONE store; a digest has none
-- at top level): they are stripped before the digest keys are merged in.
--
-- Returns {pairs: [{detachment_id, shift, status: 'sent' | 'already_sent' | 'no_recipient', sent_at}] in p_pairs order, recipients:
-- [{recipient_id, stores: [{detachment_id, shift}]}] for the cards inserted, in p_rows order}.
--
-- Rollout: adds one function only, no table or trigger change. Apply BEFORE the merge (the new bulk action calls it;
-- until the deploy finishes the old lambdas keep using send_dq_confirm_post, which is untouched).
-- Rollback (owner's go; roll the app back first, or the new bulk action fails loudly with a missing function):
--   DROP FUNCTION public.send_dq_confirm_post_digest(jsonb, timestamptz, uuid, jsonb);

CREATE OR REPLACE FUNCTION public.send_dq_confirm_post_digest(p_pairs jsonb, p_since timestamptz, p_by uuid, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_uuid     constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_np       integer;
  v_nr       integer;
  v_status   text[];
  v_valid    boolean[];
  v_claimable boolean[];
  v_at       timestamptz[];
  v_covered  integer[] := ARRAY[]::integer[];
  v_i        integer;
  v_det      uuid;
  v_shift    text;
  v_claimed  boolean;
  v_prev     timestamptz;
  v_row      record;
  v_stores   jsonb;
  v_ixs      integer[];
  v_k        integer;
  v_n        integer;
  v_expected integer := 0;
  v_inserted integer := 0;
  v_recips   jsonb := '[]'::jsonb;
  v_pairs_out jsonb;
BEGIN
  IF p_since IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'since is required';
  END IF;
  IF p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' OR jsonb_array_length(p_pairs) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'no store shifts';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'no recipients';
  END IF;
  v_np := jsonb_array_length(p_pairs);
  v_nr := jsonb_array_length(p_rows);

  -- ---- validate pairs: object, uuid detachment, day|night shift, optional string store, distinct (det, shift)
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_pairs) e(p)
    WHERE jsonb_typeof(e.p) <> 'object'
       OR jsonb_typeof(e.p->'detachment_id') IS DISTINCT FROM 'string'
       OR lower(e.p->>'detachment_id') !~ c_uuid
       OR coalesce(e.p->>'shift', '') NOT IN ('day', 'night')
       OR (e.p ? 'store' AND jsonb_typeof(e.p->'store') NOT IN ('string', 'null'))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'each pair needs a detachment_id uuid, a day or night shift and a text store';
  END IF;
  IF (SELECT count(DISTINCT (lower(e.p->>'detachment_id'), e.p->>'shift')) FROM jsonb_array_elements(p_pairs) e(p)) <> v_np THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'duplicate store shift in p_pairs';
  END IF;

  -- ---- validate rows: object, uuid recipient, optional uuid guard, non-empty distinct in-range pair indexes
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e(r)
    WHERE jsonb_typeof(e.r) <> 'object'
       OR jsonb_typeof(e.r->'recipient_id') IS DISTINCT FROM 'string'
       OR lower(e.r->>'recipient_id') !~ c_uuid
       OR (coalesce(e.r->>'related_guard_id', '') <> '' AND lower(e.r->>'related_guard_id') !~ c_uuid)
       OR CASE WHEN jsonb_typeof(e.r->'pairs') = 'array' THEN jsonb_array_length(e.r->'pairs') = 0 ELSE true END
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'each row needs a recipient_id uuid and a non-empty pairs array';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e(r), jsonb_array_elements(e.r->'pairs') x(ix)
    WHERE CASE WHEN jsonb_typeof(x.ix) = 'number' AND (x.ix #>> '{}') ~ '^[0-9]{1,9}$'
               THEN (x.ix #>> '{}')::integer >= v_np ELSE true END
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'pair index out of range';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e(r)
    WHERE (SELECT count(DISTINCT x.ix #>> '{}') FROM jsonb_array_elements(e.r->'pairs') x(ix)) <> jsonb_array_length(e.r->'pairs')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'duplicate pair index in a row';
  END IF;
  IF (SELECT count(DISTINCT lower(e.r->>'recipient_id')) FROM jsonb_array_elements(p_rows) e(r)) <> v_nr THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'duplicate recipient in p_rows';
  END IF;
  IF EXISTS (
    SELECT 1 FROM generate_series(0, v_np - 1) g(ix)
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e(r), jsonb_array_elements(e.r->'pairs') x(ix)
                      WHERE (x.ix #>> '{}')::integer = g.ix)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'a store shift has no recipient';
  END IF;

  -- ---- drop rows whose recipient is not a real login, then find the pairs that still have a recipient
  SELECT array_agg(EXISTS (SELECT 1 FROM auth.users u WHERE u.id = lower(e.r->>'recipient_id')::uuid) ORDER BY e.ord)
    INTO v_valid
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(r, ord);
  SELECT array_agg(EXISTS (
           SELECT 1 FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(r, ord),
                         jsonb_array_elements(e.r->'pairs') x(ix)
           WHERE v_valid[e.ord::integer] AND (x.ix #>> '{}')::integer = g.ix) ORDER BY g.ix)
    INTO v_claimable
  FROM generate_series(0, v_np - 1) g(ix);

  -- ---- claim, in (detachment_id, shift) order so overlapping calls cannot deadlock. Two overlapping calls on one pair
  -- serialize on the PK: the second waits, then sees the first's fresh claimed_at (>= p_since) and gets no row back.
  v_status := array_fill(NULL::text, ARRAY[v_np]);
  v_at := array_fill(NULL::timestamptz, ARRAY[v_np]);
  FOR v_i, v_det, v_shift IN
    SELECT (e.ord - 1)::integer, lower(e.p->>'detachment_id')::uuid, e.p->>'shift'
    FROM jsonb_array_elements(p_pairs) WITH ORDINALITY AS e(p, ord)
    ORDER BY lower(e.p->>'detachment_id')::uuid, e.p->>'shift'
  LOOP
    IF NOT v_claimable[v_i + 1] THEN
      v_status[v_i + 1] := 'no_recipient'::text;
      CONTINUE;
    END IF;
    v_claimed := NULL;
    INSERT INTO public.dq_notify_claims AS c (detachment_id, shift, claimed_at, claimed_by)
    VALUES (v_det, v_shift, now(), p_by)
    ON CONFLICT (detachment_id, shift) DO UPDATE SET claimed_at = now(), claimed_by = EXCLUDED.claimed_by
      WHERE c.claimed_at < p_since
    RETURNING true INTO v_claimed;
    IF v_claimed IS NULL THEN
      SELECT claimed_at INTO v_prev FROM public.dq_notify_claims WHERE detachment_id = v_det AND shift = v_shift;
      v_status[v_i + 1] := 'already_sent'::text;
      v_at[v_i + 1] := v_prev;
    ELSE
      v_status[v_i + 1] := 'sent'::text;
      v_at[v_i + 1] := now();
    END IF;
  END LOOP;

  -- ---- deliver: one card per row, listing only the pairs THIS call claimed for it
  PERFORM set_config('eaglewatch.dq_notify_send', 'on', true);
  FOR v_row IN
    SELECT e.r AS r, e.ord AS ord FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(r, ord) ORDER BY e.ord
  LOOP
    IF NOT v_valid[v_row.ord::integer] THEN CONTINUE; END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'detachment_id', lower(pp->>'detachment_id'), 'shift', pp->>'shift', 'store', coalesce(pp->>'store', ''))
             ORDER BY x.o), '[]'::jsonb),
           coalesce(array_agg((x.ix #>> '{}')::integer ORDER BY x.o), ARRAY[]::integer[]),
           count(*)
      INTO v_stores, v_ixs, v_k
    FROM jsonb_array_elements(v_row.r->'pairs') WITH ORDINALITY AS x(ix, o)
    CROSS JOIN LATERAL (SELECT p_pairs -> (x.ix #>> '{}')::integer AS pp) q
    WHERE v_status[(x.ix #>> '{}')::integer + 1] = 'sent';
    IF v_k = 0 THEN CONTINUE; END IF;
    v_expected := v_expected + 1;

    INSERT INTO public.notifications (recipient_id, kind, related_guard_id, payload)
    VALUES (
      (v_row.r->>'recipient_id')::uuid,
      'store_shifts.dq_confirm_post',
      nullif(v_row.r->>'related_guard_id', '')::uuid,
      -- only a JSON object is merged: a JSON null / string / array payload becomes {} (the digest keys still land)
      (CASE WHEN jsonb_typeof(v_row.r->'payload') = 'object' THEN v_row.r->'payload' ELSE '{}'::jsonb END
        - 'detachment_id' - 'shift' - 'note')
        || jsonb_build_object('digest', true, 'stores', v_stores)
    );
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_inserted := v_inserted + v_n;
    IF v_n = 1 THEN
      v_covered := v_covered || v_ixs;
      v_recips := v_recips || jsonb_build_array(jsonb_build_object(
        'recipient_id', (v_row.r->>'recipient_id')::uuid,
        'stores', (SELECT jsonb_agg(jsonb_build_object('detachment_id', s->>'detachment_id', 'shift', s->>'shift'))
                   FROM jsonb_array_elements(v_stores) s)));
    END IF;
  END LOOP;
  PERFORM set_config('eaglewatch.dq_notify_send', 'off', true);

  -- ---- safety belts: raising rolls every claim back, so there is never a claim without a delivery
  IF v_inserted <> v_expected THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001',
      MESSAGE = format('send_dq_confirm_post_digest inserted %s of %s notifications', v_inserted, v_expected);
  END IF;
  -- Belt 2 is defence in depth: with belt 1 on and the validation above (every pair is listed by some row, a row's pairs
  -- are distinct) it cannot fire on its own. It only becomes reachable if belt 1 is off, and exists so a future edit that
  -- weakens belt 1 still cannot leave a claim without a delivery.
  IF EXISTS (
    SELECT 1 FROM generate_series(1, v_np) g(i) WHERE v_status[g.i] = 'sent' AND NOT (g.i - 1) = ANY (v_covered)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001',
      MESSAGE = 'send_dq_confirm_post_digest claimed a store shift that no inserted notification lists';
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'detachment_id', lower(e.p->>'detachment_id'), 'shift', e.p->>'shift',
           'status', v_status[e.ord::integer], 'sent_at', v_at[e.ord::integer]) ORDER BY e.ord)
    INTO v_pairs_out
  FROM jsonb_array_elements(p_pairs) WITH ORDINALITY AS e(p, ord);

  RETURN jsonb_build_object('pairs', v_pairs_out, 'recipients', v_recips);
END
$$;
REVOKE ALL ON FUNCTION public.send_dq_confirm_post_digest(jsonb, timestamptz, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_dq_confirm_post_digest(jsonb, timestamptz, uuid, jsonb) TO service_role;
