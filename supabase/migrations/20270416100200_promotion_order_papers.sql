-- Promotion orders, part 3 of the database: the signature ticks, the uploaded files and the orders each one shows, and orders typed in from papers that already
-- exist. It uses the helpers of 20270416100100 and keeps its rules: service role only, the account checked first (42501), a malformed request is 22023, a
-- refusal is an answer {"result": "<word>"} with nothing written, a lock not given is busy.
--
-- A cancelled order never changes: not its state, version, files or ticks.
--
-- LOCK ORDER, as in 20270416100100: order rows by id, then file rows by id. A save of a paper takes its request key and site locks before both.
--
-- BACKOUT (before 20270416100100's):
--   DROP FUNCTION public.save_promotion_signatures(uuid, uuid, jsonb, integer), public.add_promotion_file(uuid, uuid, text, text, text, bigint),
--     public.attach_promotion_file(uuid, uuid, uuid[], integer, boolean), public.mark_promotion_file_unreadable(uuid, uuid, uuid, text),
--     public.discard_promotion_file(uuid, uuid, text), public.save_paper_promotion_order(uuid, uuid, jsonb, uuid[]),
--     public.set_paper_fully_signed(uuid, uuid, boolean, integer), public.promotion_order_claim_file(uuid, uuid, uuid[], integer),
--     public.promotion_order_file_orders(uuid), public.promotion_order_lock_files(uuid[]);

-- ---- 1. helpers ---------------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.promotion_order_lock_files(p_files uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  PERFORM 1 FROM public.promotion_order_files f WHERE f.id = ANY (p_files) ORDER BY f.id FOR UPDATE;
END
$fn$;

-- The orders a file is on, for an answer that has to name them. A paper order has no number.
CREATE OR REPLACE FUNCTION public.promotion_order_file_orders(p_file uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'order_number', o.order_number, 'order_date', o.order_date)
                                    ORDER BY o.order_date, o.order_number, o.id)
                     FROM public.promotion_order_file_links l JOIN public.promotion_orders o ON o.id = l.order_id
                    WHERE l.file_id = p_file), '[]'::jsonb);
END
$fn$;

-- The one step that takes a file out of the inbox and links it to its orders. False: it was not in the inbox, and nothing was written. The caller holds the
-- order rows and the file row, and recomputes the orders afterwards.
CREATE OR REPLACE FUNCTION public.promotion_order_claim_file(p_actor uuid, p_file uuid, p_orders uuid[], p_page_no integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  UPDATE public.promotion_order_files f SET state = 'used' WHERE f.id = p_file AND f.state = 'inbox';
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.promotion_order_file_links (file_id, order_id, page_no, linked_by)
  SELECT p_file, x.id, p_page_no, p_actor FROM unnest(p_orders) x(id);
  RETURN true;
END
$fn$;

-- ---- 2. the signature ticks ---------------------------------------------------------------------------------------------------------------------------------
-- App orders only. p_slots: [{"slot_no", "signed_on" (null: not signed)}]. Lines not sent, and lines sent with the day they already have, are left as they
-- are; when no line changes, neither does "version".
-- result: saved (+ state, version) | cancelled | stale | future | not_found (no such order or signature line) | busy
CREATE OR REPLACE FUNCTION public.save_promotion_signatures(p_actor uuid, p_order uuid, p_slots jsonb, p_expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_slot  jsonb;
  v_nos   integer[] := '{}';
  v_order public.promotion_orders%ROWTYPE;
  v_today date;
  v_now   jsonb;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_order IS NULL OR p_expected_version IS NULL OR jsonb_typeof(p_slots) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'save_promotion_signatures: invalid input' USING ERRCODE = '22023';
  END IF;
  FOR v_slot IN SELECT s FROM jsonb_array_elements(p_slots) s LOOP
    PERFORM public.promotion_order_check_object(v_slot, '{}', '{signed_on}', '{}', '{slot_no}', '{}');
    -- a missing "signed_on" would read as "not signed" and clear a tick
    IF coalesce(v_slot ->> 'slot_no', '') !~ '^[1-9][0-9]{0,5}$' OR NOT v_slot ? 'signed_on' THEN
      RAISE EXCEPTION 'save_promotion_signatures: invalid signature line' USING ERRCODE = '22023';
    END IF;
    v_nos := array_append(v_nos, (v_slot ->> 'slot_no')::integer);
  END LOOP;
  IF cardinality(v_nos) = 0 OR (SELECT count(*) <> count(DISTINCT n) FROM unnest(v_nos) n) THEN
    RAISE EXCEPTION 'save_promotion_signatures: no signature line, or one twice' USING ERRCODE = '22023';
  END IF;

  BEGIN
    PERFORM public.promotion_order_lock_orders(ARRAY[p_order]);
    SELECT * INTO v_order FROM public.promotion_orders o WHERE o.id = p_order;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
    IF v_order.kind <> 'app' THEN
      RAISE EXCEPTION 'save_promotion_signatures: a paper order has no signature lines' USING ERRCODE = '22023';
    END IF;
    IF v_order.state = 'cancelled' THEN RETURN jsonb_build_object('result', 'cancelled'); END IF;
    IF v_order.version <> p_expected_version THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_nos) n
                WHERE NOT EXISTS (SELECT 1 FROM public.promotion_order_signatures g WHERE g.order_id = p_order AND g.slot_no = n)) THEN
      RETURN jsonb_build_object('result', 'not_found');
    END IF;
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_slots) s WHERE (s ->> 'signed_on')::date > v_today) THEN
      RETURN jsonb_build_object('result', 'future');
    END IF;

    UPDATE public.promotion_order_signatures g
       SET signed_on = x.signed_on,
           ticked_by = CASE WHEN x.signed_on IS NOT NULL THEN p_actor END,
           ticked_at = CASE WHEN x.signed_on IS NOT NULL THEN clock_timestamp() END
      FROM jsonb_to_recordset(p_slots) AS x(slot_no integer, signed_on date)
     WHERE g.order_id = p_order AND g.slot_no = x.slot_no AND g.signed_on IS DISTINCT FROM x.signed_on;
    IF FOUND THEN
      v_now := public.promotion_order_recompute(p_order);
    ELSE
      v_now := jsonb_build_object('state', v_order.state, 'version', v_order.version);
    END IF;
    RETURN jsonb_build_object('result', 'saved') || v_now;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 3. an uploaded file ------------------------------------------------------------------------------------------------------------------------------------
-- One object already in the bucket becomes an inbox row. p_submission_id names the upload: the same one again, by the same account and with the same digest,
-- answers with its row.
-- result: saved (+ file_id; + "repeat": true) | duplicate (+ file_id, orders: the same digest is already waiting or in use) | busy
CREATE OR REPLACE FUNCTION public.add_promotion_file(p_actor uuid, p_submission_id uuid, p_path text, p_sha256 text, p_mime text, p_bytes bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_file public.promotion_order_files%ROWTYPE;
  v_id   uuid;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_submission_id IS NULL OR coalesce(p_path, '') !~ '\S' OR coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' OR coalesce(p_mime, '') !~ '\S'
     OR coalesce(p_bytes, 0) <= 0 THEN
    RAISE EXCEPTION 'add_promotion_file: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    SELECT * INTO v_file FROM public.promotion_order_files f WHERE f.submission_id = p_submission_id;
    IF v_file.id IS NULL THEN
      IF NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'promotion-orders' AND o.name = p_path) THEN
        RAISE EXCEPTION 'add_promotion_file: no such object' USING ERRCODE = '22023';
      END IF;
      -- waits for a first try, or another upload of the same digest, that has not ended yet; the unique indexes decide
      INSERT INTO public.promotion_order_files (path, submission_id, sha256, mime, bytes, uploaded_by)
      VALUES (p_path, p_submission_id, p_sha256, p_mime, p_bytes, p_actor)
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_id;
      IF v_id IS NOT NULL THEN RETURN jsonb_build_object('result', 'saved', 'file_id', v_id); END IF;
      SELECT * INTO v_file FROM public.promotion_order_files f WHERE f.submission_id = p_submission_id;
    END IF;

    IF v_file.id IS NOT NULL THEN
      IF v_file.uploaded_by IS DISTINCT FROM p_actor THEN
        RAISE EXCEPTION 'Not authorized: this upload belongs to another account' USING ERRCODE = '42501';
      END IF;
      IF v_file.sha256 <> p_sha256 THEN
        RAISE EXCEPTION 'add_promotion_file: this upload id was used for another file' USING ERRCODE = '22023';
      END IF;
      RETURN jsonb_build_object('result', 'saved', 'file_id', v_file.id, 'repeat', true);
    END IF;

    SELECT f.id INTO v_id FROM public.promotion_order_files f WHERE f.sha256 = p_sha256 AND f.state IN ('inbox', 'used');
    IF v_id IS NOT NULL THEN
      RETURN jsonb_build_object('result', 'duplicate', 'file_id', v_id, 'orders', public.promotion_order_file_orders(v_id));
    END IF;
    IF EXISTS (SELECT 1 FROM public.promotion_order_files f WHERE f.path = p_path) THEN
      RAISE EXCEPTION 'add_promotion_file: this path already has a row' USING ERRCODE = '22023';
    END IF;
    -- the row that was in the way has just been set aside: the next try saves
    RETURN jsonb_build_object('result', 'busy');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 4. a file and its orders -------------------------------------------------------------------------------------------------------------------------------
-- Links one file to one or more orders, all or nothing. A file in the inbox is claimed once. Adding another order to a file already in use needs p_also.
-- result: saved (+ "repeat": true when every order already has the file) | taken (+ orders) | cancelled | unreadable | not_found | busy
CREATE OR REPLACE FUNCTION public.attach_promotion_file(p_actor uuid, p_file uuid, p_orders uuid[], p_page_no integer, p_also boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_state text;
  v_new   uuid[];
  v_order uuid;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_file IS NULL OR coalesce(cardinality(p_orders), 0) = 0 OR p_page_no < 1
     OR (SELECT count(*) <> count(DISTINCT o) FROM unnest(p_orders) o) THEN
    RAISE EXCEPTION 'attach_promotion_file: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM public.promotion_order_lock_orders(p_orders);
    PERFORM public.promotion_order_lock_files(ARRAY[p_file]);
    SELECT f.state INTO v_state FROM public.promotion_order_files f WHERE f.id = p_file;
    IF v_state IS NULL OR v_state = 'discarded'
       OR (SELECT count(*) FROM public.promotion_orders o WHERE o.id = ANY (p_orders)) <> cardinality(p_orders) THEN
      RETURN jsonb_build_object('result', 'not_found');
    END IF;
    IF v_state = 'unreadable'
       OR EXISTS (SELECT 1 FROM public.promotion_order_file_links l WHERE l.file_id = p_file AND l.order_id = ANY (p_orders) AND NOT l.readable) THEN
      RETURN jsonb_build_object('result', 'unreadable');
    END IF;
    v_new := ARRAY(SELECT x.id FROM unnest(p_orders) x(id)
                    WHERE NOT EXISTS (SELECT 1 FROM public.promotion_order_file_links l WHERE l.file_id = p_file AND l.order_id = x.id)
                    ORDER BY x.id);
    -- a repeat writes nothing, so it is answered even when an order was cancelled since
    IF cardinality(v_new) = 0 THEN RETURN jsonb_build_object('result', 'saved', 'repeat', true); END IF;
    IF EXISTS (SELECT 1 FROM public.promotion_orders o WHERE o.id = ANY (p_orders) AND o.state = 'cancelled') THEN
      RETURN jsonb_build_object('result', 'cancelled');
    END IF;

    IF NOT public.promotion_order_claim_file(p_actor, p_file, p_orders, p_page_no) THEN
      IF p_also IS NOT TRUE THEN
        RETURN jsonb_build_object('result', 'taken', 'orders', public.promotion_order_file_orders(p_file));
      END IF;
      INSERT INTO public.promotion_order_file_links (file_id, order_id, page_no, linked_by)
      SELECT p_file, x.id, p_page_no, p_actor FROM unnest(v_new) x(id);
    END IF;
    FOREACH v_order IN ARRAY v_new LOOP
      PERFORM public.promotion_order_recompute(v_order);
    END LOOP;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- With p_order: the file cannot be read for that order; the other orders of the scan keep theirs. With p_order NULL: a file still in the inbox.
-- result: saved | cancelled | reason_needed | not_found | taken (a file in use, no order named) | busy
CREATE OR REPLACE FUNCTION public.mark_promotion_file_unreadable(p_actor uuid, p_file uuid, p_order uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_state    text;
  v_readable boolean;
  v_order    text;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_file IS NULL THEN
    RAISE EXCEPTION 'mark_promotion_file_unreadable: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF p_order IS NOT NULL THEN PERFORM public.promotion_order_lock_orders(ARRAY[p_order]); END IF;
    PERFORM public.promotion_order_lock_files(ARRAY[p_file]);
    SELECT f.state INTO v_state FROM public.promotion_order_files f WHERE f.id = p_file;
    IF v_state IS NULL THEN RETURN jsonb_build_object('result', 'not_found'); END IF;

    IF p_order IS NULL THEN
      IF v_state = 'discarded' THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
      IF v_state = 'used' THEN RETURN jsonb_build_object('result', 'taken'); END IF;
      IF v_state = 'unreadable' THEN RETURN jsonb_build_object('result', 'saved'); END IF;
      IF coalesce(p_reason, '') !~ '\S' THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
      UPDATE public.promotion_order_files f
         SET state = 'unreadable', reason = btrim(p_reason, E' \t\r\n'), marked_by = p_actor, marked_at = clock_timestamp()
       WHERE f.id = p_file;
      RETURN jsonb_build_object('result', 'saved');
    END IF;

    SELECT l.readable, o.state INTO v_readable, v_order
      FROM public.promotion_order_file_links l JOIN public.promotion_orders o ON o.id = l.order_id
     WHERE l.file_id = p_file AND l.order_id = p_order;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
    IF v_order = 'cancelled' THEN RETURN jsonb_build_object('result', 'cancelled'); END IF;
    IF NOT v_readable THEN RETURN jsonb_build_object('result', 'saved'); END IF;
    IF coalesce(p_reason, '') !~ '\S' THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
    UPDATE public.promotion_order_file_links l
       SET readable = false, reason = btrim(p_reason, E' \t\r\n'), marked_by = p_actor, marked_at = clock_timestamp()
     WHERE l.file_id = p_file AND l.order_id = p_order;
    PERFORM public.promotion_order_recompute(p_order);
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- Sets aside a file that is on no order, which frees its digest for another upload.
-- result: saved | taken (the file is on an order) | reason_needed | not_found | busy
CREATE OR REPLACE FUNCTION public.discard_promotion_file(p_actor uuid, p_file uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_state text;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_file IS NULL THEN
    RAISE EXCEPTION 'discard_promotion_file: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM public.promotion_order_lock_files(ARRAY[p_file]);
    SELECT f.state INTO v_state FROM public.promotion_order_files f WHERE f.id = p_file;
    IF v_state IS NULL THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
    IF v_state = 'discarded' THEN RETURN jsonb_build_object('result', 'saved'); END IF;
    IF v_state = 'used' OR EXISTS (SELECT 1 FROM public.promotion_order_file_links l WHERE l.file_id = p_file) THEN
      RETURN jsonb_build_object('result', 'taken');
    END IF;
    IF coalesce(p_reason, '') !~ '\S' THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
    UPDATE public.promotion_order_files f
       SET state = 'discarded', reason = btrim(p_reason, E' \t\r\n'), marked_by = p_actor, marked_at = clock_timestamp()
     WHERE f.id = p_file;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 5. an order from a paper that already exists -----------------------------------------------------------------------------------------------------------
-- p_paper: {"order_date", "people_listed", "paper_fully_signed" (true | false | null: not answered),
--           "sites": [{"detachment_id", "detachment_name", "location",
--                      "lines": [{"print_no", "employee_id" (null: not in the app), "name_printed", "position", "shift", "label_printed", "supervisor_since",
--                                 "position_since", "amount_source": "not_on_paper"}]}]}
-- No number, no signature lines, no amounts, and no position history is written. A site may be closed and the date may be any day up to today.
-- p_files: inbox files to claim for the order. It may be empty: a scan already in use is added afterwards with attach_promotion_file(..., p_also => true).
-- result: saved (+ orders; + "repeat": true) | date_too_late | taken (+ file_id, orders) | unreadable (+ file_id) | not_found (+ detachment_id or file_id) | busy
CREATE OR REPLACE FUNCTION public.save_paper_promotion_order(p_actor uuid, p_request_key uuid, p_paper jsonb, p_files uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_site    jsonb;
  v_line    jsonb;
  v_listed  boolean;
  v_lines   integer := 0;
  v_saved   jsonb;
  v_det     uuid[] := '{}';
  v_people  uuid[] := '{}';
  v_at      uuid[] := '{}';
  v_gone    uuid;
  v_date    date;
  v_file    uuid;
  v_state   text;
  v_site_no integer;
  v_id      uuid;
  v_site_id uuid;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;

  IF p_request_key IS NULL OR p_files IS NULL OR (SELECT count(*) <> count(DISTINCT f) FROM unnest(p_files) f) THEN
    RAISE EXCEPTION 'save_paper_promotion_order: invalid input' USING ERRCODE = '22023';
  END IF;
  PERFORM public.promotion_order_check_object(p_paper, '{}', '{order_date}', '{}', '{}', '{people_listed,paper_fully_signed,sites}');
  IF p_paper ->> 'order_date' IS NULL OR jsonb_typeof(p_paper -> 'people_listed') IS DISTINCT FROM 'boolean'
     OR coalesce(jsonb_typeof(p_paper -> 'paper_fully_signed'), 'null') NOT IN ('boolean', 'null')
     OR jsonb_typeof(p_paper -> 'sites') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'save_paper_promotion_order: invalid order' USING ERRCODE = '22023';
  END IF;
  v_date := (p_paper ->> 'order_date')::date;
  v_listed := (p_paper ->> 'people_listed')::boolean;
  FOR v_site IN SELECT s FROM jsonb_array_elements(p_paper -> 'sites') s LOOP
    PERFORM public.promotion_order_check_object(v_site, '{detachment_name,location}', '{}', '{detachment_id}', '{}', '{lines}');
    IF v_site ->> 'detachment_id' IS NULL OR coalesce(v_site ->> 'detachment_name', '') !~ '\S' OR jsonb_typeof(v_site -> 'lines') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'save_paper_promotion_order: invalid site' USING ERRCODE = '22023';
    END IF;
    v_det := array_append(v_det, (v_site ->> 'detachment_id')::uuid);
    FOR v_line IN SELECT l FROM jsonb_array_elements(v_site -> 'lines') l LOOP
      PERFORM public.promotion_order_check_object(v_line, '{name_printed,position,shift,label_printed,amount_source}', '{supervisor_since,position_since}',
        '{employee_id}', '{print_no}', '{}');
      IF coalesce(v_line ->> 'print_no', '') !~ '^[1-9][0-9]{0,5}$' OR coalesce(v_line ->> 'name_printed', '') !~ '\S'
         OR v_line ->> 'amount_source' IS DISTINCT FROM 'not_on_paper' THEN
        RAISE EXCEPTION 'save_paper_promotion_order: invalid line' USING ERRCODE = '22023';
      END IF;
      v_lines := v_lines + 1;
      IF v_line ->> 'employee_id' IS NOT NULL THEN
        v_people := array_append(v_people, (v_line ->> 'employee_id')::uuid);
        v_at := array_append(v_at, (v_site ->> 'detachment_id')::uuid);
      END IF;
    END LOOP;
  END LOOP;
  IF cardinality(v_det) = 0 OR (SELECT count(*) <> count(DISTINCT d) FROM unnest(v_det) d) THEN
    RAISE EXCEPTION 'save_paper_promotion_order: no site, or one twice' USING ERRCODE = '22023';
  END IF;
  IF v_listed <> (v_lines > 0) THEN
    RAISE EXCEPTION 'save_paper_promotion_order: people_listed and the lines do not agree' USING ERRCODE = '22023';
  END IF;

  BEGIN
    PERFORM public.promotion_order_lock_request(p_request_key);
    v_saved := public.promotion_order_request_orders(p_actor, p_request_key);
    IF v_saved IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.promotion_orders o WHERE o.request_key = p_request_key AND o.kind <> 'paper') THEN
        RAISE EXCEPTION 'save_paper_promotion_order: this request key saved orders made in the app' USING ERRCODE = '22023';
      END IF;
      RETURN jsonb_build_object('result', 'saved', 'orders', v_saved, 'repeat', true);
    END IF;
    PERFORM public.promotion_order_lock_sites(v_det);

    -- every check before the first write
    FOR i IN 1 .. cardinality(v_det) LOOP
      IF NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = v_det[i]) THEN
        RETURN jsonb_build_object('result', 'not_found', 'detachment_id', v_det[i]);
      END IF;
    END LOOP;
    IF v_date > (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date THEN RETURN jsonb_build_object('result', 'date_too_late'); END IF;
    v_gone := public.promotion_order_lock_people(v_people, v_at);
    IF v_gone IS NOT NULL THEN RETURN jsonb_build_object('result', 'not_found', 'detachment_id', v_gone); END IF;
    PERFORM public.promotion_order_lock_files(p_files);
    FOREACH v_file IN ARRAY p_files LOOP
      SELECT f.state INTO v_state FROM public.promotion_order_files f WHERE f.id = v_file;
      IF NOT FOUND OR v_state = 'discarded' THEN RETURN jsonb_build_object('result', 'not_found', 'file_id', v_file); END IF;
      IF v_state = 'unreadable' THEN RETURN jsonb_build_object('result', 'unreadable', 'file_id', v_file); END IF;
      IF v_state = 'used' THEN
        RETURN jsonb_build_object('result', 'taken', 'file_id', v_file, 'orders', public.promotion_order_file_orders(v_file));
      END IF;
    END LOOP;

    INSERT INTO public.promotion_orders (kind, order_date, people_listed, paper_fully_signed, made_on, request_key, created_by, created_at)
    VALUES ('paper', v_date, v_listed, (p_paper ->> 'paper_fully_signed')::boolean, (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date, p_request_key, p_actor,
      clock_timestamp())
    RETURNING id INTO v_id;
    FOR v_site, v_site_no IN SELECT t.s, t.n::integer FROM jsonb_array_elements(p_paper -> 'sites') WITH ORDINALITY t(s, n) ORDER BY t.n LOOP
      INSERT INTO public.promotion_order_sites (order_id, site_no, detachment_id, detachment_name, location)
      VALUES (v_id, v_site_no, (v_site ->> 'detachment_id')::uuid, v_site ->> 'detachment_name', v_site ->> 'location')
      RETURNING id INTO v_site_id;
      INSERT INTO public.promotion_order_lines (site_id, print_no, employee_id, name_printed, position, shift, label_printed, supervisor_since, position_since,
        amount_source)
      SELECT v_site_id, x.print_no, x.employee_id, x.name_printed, x.position, x.shift, x.label_printed, x.supervisor_since, x.position_since, x.amount_source
        FROM jsonb_to_recordset(v_site -> 'lines') AS x(print_no integer, employee_id uuid, name_printed text, position text, shift text, label_printed text,
             supervisor_since date, position_since date, amount_source text);
    END LOOP;
    FOREACH v_file IN ARRAY p_files LOOP
      -- cannot answer false: every file was seen in the inbox, and its row is held
      PERFORM public.promotion_order_claim_file(p_actor, v_file, ARRAY[v_id], NULL);
    END LOOP;
    IF cardinality(p_files) > 0 THEN PERFORM public.promotion_order_recompute(v_id); END IF;

    RETURN jsonb_build_object('result', 'saved', 'orders', public.promotion_order_request_orders(p_actor, p_request_key));
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- Paper orders only: whether the paper carries every signature. NULL: not answered.
-- result: saved (+ state, version) | cancelled | stale | not_found | busy
CREATE OR REPLACE FUNCTION public.set_paper_fully_signed(p_actor uuid, p_order uuid, p_value boolean, p_expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_order public.promotion_orders%ROWTYPE;
  v_now   jsonb;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_order IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'set_paper_fully_signed: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM public.promotion_order_lock_orders(ARRAY[p_order]);
    SELECT * INTO v_order FROM public.promotion_orders o WHERE o.id = p_order;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
    IF v_order.kind <> 'paper' THEN
      RAISE EXCEPTION 'set_paper_fully_signed: not a paper order' USING ERRCODE = '22023';
    END IF;
    IF v_order.state = 'cancelled' THEN RETURN jsonb_build_object('result', 'cancelled'); END IF;
    IF v_order.version <> p_expected_version THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    IF v_order.paper_fully_signed IS DISTINCT FROM p_value THEN
      UPDATE public.promotion_orders o SET paper_fully_signed = p_value WHERE o.id = p_order;
      v_now := public.promotion_order_recompute(p_order);
    ELSE
      v_now := jsonb_build_object('state', v_order.state, 'version', v_order.version);
    END IF;
    RETURN jsonb_build_object('result', 'saved') || v_now;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 6. comments --------------------------------------------------------------------------------------------------------------------------------------------
COMMENT ON FUNCTION public.promotion_order_lock_files(uuid[]) IS 'Locks the file rows FOR UPDATE, ids sorted. After the order rows. Internal.';
COMMENT ON FUNCTION public.promotion_order_file_orders(uuid) IS 'The orders a file is linked to. Internal.';
COMMENT ON FUNCTION public.promotion_order_claim_file(uuid, uuid, uuid[], integer) IS
  'Takes a file out of the inbox and links it to its orders; false when it was not there. Internal.';
COMMENT ON FUNCTION public.save_promotion_signatures(uuid, uuid, jsonb, integer) IS 'Ticks and unticks the signature lines of an order made in the app.';
COMMENT ON FUNCTION public.add_promotion_file(uuid, uuid, text, text, text, bigint) IS 'Records one uploaded object as a file waiting for its order.';
COMMENT ON FUNCTION public.attach_promotion_file(uuid, uuid, uuid[], integer, boolean) IS 'Links one file to one or more orders, all or nothing.';
COMMENT ON FUNCTION public.mark_promotion_file_unreadable(uuid, uuid, uuid, text) IS
  'Records that a file cannot be read, for one of its orders or while it waits for one.';
COMMENT ON FUNCTION public.discard_promotion_file(uuid, uuid, text) IS 'Sets aside a file that is on no order, with a reason.';
COMMENT ON FUNCTION public.save_paper_promotion_order(uuid, uuid, jsonb, uuid[]) IS
  'Saves an order typed in from an existing paper, with its files, all or nothing. Writes no position history.';
COMMENT ON FUNCTION public.set_paper_fully_signed(uuid, uuid, boolean, integer) IS 'Records whether a paper order carries every signature.';

-- ---- 7. who may run -----------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.promotion_order_lock_files(uuid[]), public.promotion_order_file_orders(uuid),
  public.promotion_order_claim_file(uuid, uuid, uuid[], integer)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.save_promotion_signatures(uuid, uuid, jsonb, integer), public.add_promotion_file(uuid, uuid, text, text, text, bigint),
  public.attach_promotion_file(uuid, uuid, uuid[], integer, boolean), public.mark_promotion_file_unreadable(uuid, uuid, uuid, text),
  public.discard_promotion_file(uuid, uuid, text), public.save_paper_promotion_order(uuid, uuid, jsonb, uuid[]),
  public.set_paper_fully_signed(uuid, uuid, boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_promotion_signatures(uuid, uuid, jsonb, integer), public.add_promotion_file(uuid, uuid, text, text, text, bigint),
  public.attach_promotion_file(uuid, uuid, uuid[], integer, boolean), public.mark_promotion_file_unreadable(uuid, uuid, uuid, text),
  public.discard_promotion_file(uuid, uuid, text), public.save_paper_promotion_order(uuid, uuid, jsonb, uuid[]),
  public.set_paper_fully_signed(uuid, uuid, boolean, integer)
  TO service_role;
