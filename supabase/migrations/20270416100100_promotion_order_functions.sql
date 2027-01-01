-- Promotion orders, part 2 of the database: who may work with orders, and the writes that make orders, find them again, cancel one and record that a change needs
-- no new order. The signatures, files and typed-in papers come in the file numbered after this one and use the same internal helpers.
--
-- The functions the app calls run for the service role only. Each takes the account it acts for and checks it first (42501). A malformed request is 22023. A
-- refusal is an answer {"result": "<word>"} with nothing written. A lock not given within 5 s, or a deadlock, is answered as busy. Nothing here raises 40001.
--
-- LOCK ORDER, everywhere: the request key (advisory) -> the sites by id (advisory, then the detachment rows FOR KEY SHARE) -> the named employee rows FOR KEY
-- SHARE -> order rows by id -> file rows by id -> the counters by year. Every function that adds or cancels an order takes the site locks first, so the newest order of a site cannot change under a save.
--
-- BACKOUT (after the files numbered after this one are backed out, before 20270416100000's):
--   DROP FUNCTION public.create_promotion_orders(uuid, uuid, jsonb), public.find_promotion_orders(uuid, uuid),
--     public.cancel_promotion_order(uuid, uuid, text, integer), public.waive_promotion_change(uuid, uuid, uuid, text, text),
--     public.promotion_order_recompute(uuid), public.promotion_order_newest(uuid), public.promotion_order_request_orders(uuid, uuid),
--     public.promotion_order_lock_request(uuid), public.promotion_order_lock_sites(uuid[]), public.promotion_order_lock_orders(uuid[]),
--     public.promotion_order_lock_people(uuid[], uuid[]), public.promotion_order_check_object(jsonb, text[], text[], text[], text[], text[]), public.can_edit_supervisor_orders_for(uuid),
--     public.can_view_supervisor_records_for(uuid);

-- ---- 1. who -------------------------------------------------------------------------------------------------------------------------------------------------
-- can_view_supervisor_records() (20270328110000) with p_actor in place of auth.uid(), in the shape of can_edit_admin_section_for (20270124140100): p_actor is
-- active and in the admin tier, and a super_admin / department_manager, else holds a classification with no all/read restriction on Clients, or one with no
-- such restriction on HR.
-- admin-tier-ok: can_view_supervisor_records_for — an explicit-actor mirror of can_view_supervisor_records; the admin tier is tested with has_admin_tier_role(p.roles) on p_actor's profile, the two role names are the rule's own (an active super_admin / department_manager always may view).
-- active-gate-ok: can_view_supervisor_records_for — an explicit-actor helper: the body requires profiles.status = 'active' on p_actor
CREATE OR REPLACE FUNCTION public.can_view_supervisor_records_for(p_actor uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT coalesce(
    p_actor IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = p_actor AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              CROSS JOIN (VALUES ('clients'), ('human-resources')) AS section(key)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = section.key AND r.restricted_action IN ('all', 'read'))
           )
         )
    ),
    false)
$fn$;

CREATE OR REPLACE FUNCTION public.can_edit_supervisor_orders_for(p_actor uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT coalesce(public.can_edit_admin_section_for(p_actor, 'materials') AND public.can_view_supervisor_records_for(p_actor), false)
$fn$;

-- ---- 2. helpers shared with the file numbered after this one ------------------------------------------------------------------------------------------------
-- The shape of one object of a request. Every key is in one of the lists; a value is JSON null or of its list's kind. A date is written YYYY-MM-DD (so words
-- such as "today" are not taken), a uuid must read as one. p_rest: keys whose value the caller checks itself.
CREATE OR REPLACE FUNCTION public.promotion_order_check_object(p_value jsonb, p_texts text[], p_dates text[], p_uuids text[], p_numbers text[], p_rest text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  IF jsonb_typeof(p_value) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'promotion order request: an object is expected' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_value) k WHERE k <> ALL (p_texts || p_dates || p_uuids || p_numbers || p_rest)) THEN
    RAISE EXCEPTION 'promotion order request: unknown key' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(p_value) e
              WHERE jsonb_typeof(e.value) <> 'null'
                AND ((e.key = ANY (p_texts || p_dates || p_uuids) AND jsonb_typeof(e.value) <> 'string')
                  OR (e.key = ANY (p_numbers) AND jsonb_typeof(e.value) <> 'number')
                  OR (e.key = ANY (p_dates) AND (e.value #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'))) THEN
    RAISE EXCEPTION 'promotion order request: a value of the wrong kind' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM (e.value #>> '{}')::date FROM jsonb_each(p_value) e WHERE e.key = ANY (p_dates) AND jsonb_typeof(e.value) = 'string';
    PERFORM (e.value #>> '{}')::uuid FROM jsonb_each(p_value) e WHERE e.key = ANY (p_uuids) AND jsonb_typeof(e.value) = 'string';
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'promotion order request: not a date or not an id' USING ERRCODE = '22023';
  END;
END
$fn$;

-- One save at a time per request key: a repeat, or a look-up, waits for a first try that is still running.
CREATE OR REPLACE FUNCTION public.promotion_order_lock_request(p_request_key uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('promotion_order_request:' || p_request_key::text, 0));
END
$fn$;

-- The orders already saved under a request key, NULL when there are none. Call it in a statement after the request lock. Another account's key is refused.
CREATE OR REPLACE FUNCTION public.promotion_order_request_orders(p_actor uuid, p_request_key uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM public.promotion_orders o WHERE o.request_key = p_request_key AND o.created_by IS DISTINCT FROM p_actor) THEN
    RAISE EXCEPTION 'Not authorized: this request belongs to another account' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT jsonb_agg(jsonb_build_object('id', o.id, 'order_number', o.order_number, 'batch_no', o.batch_no) ORDER BY o.batch_no)
            FROM public.promotion_orders o WHERE o.request_key = p_request_key);
END
$fn$;

CREATE OR REPLACE FUNCTION public.promotion_order_lock_sites(p_sites uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_site uuid;
BEGIN
  FOR v_site IN SELECT DISTINCT s FROM unnest(p_sites) s WHERE s IS NOT NULL ORDER BY s LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('promotion_order_site:' || v_site::text, 0));
  END LOOP;
  -- holds off a merge or a delete of the site until this transaction ends
  PERFORM 1 FROM public.detachments d WHERE d.id = ANY (p_sites) ORDER BY d.id FOR KEY SHARE;
END
$fn$;

CREATE OR REPLACE FUNCTION public.promotion_order_lock_orders(p_orders uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  PERFORM 1 FROM public.promotion_orders o WHERE o.id = ANY (p_orders) ORDER BY o.id FOR UPDATE;
END
$fn$;

-- The employees a request names: their rows are held until the transaction ends, so none can be deleted under the save. p_sites[i] is the site p_people[i] is
-- listed under. Returns the site of the first one who is no longer there, NULL when all are.
-- A roster placeholder counts as not there: such a row can later stand for somebody else.
CREATE OR REPLACE FUNCTION public.promotion_order_lock_people(p_people uuid[], p_sites uuid[])
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  PERFORM 1 FROM public.employees e WHERE e.id = ANY (p_people) ORDER BY e.id FOR KEY SHARE;
  RETURN (SELECT x.site FROM unnest(p_people, p_sites) WITH ORDINALITY x(person, site, n)
           WHERE NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = x.person AND e.is_placeholder IS NOT TRUE)
           ORDER BY x.n LIMIT 1);
END
$fn$;

-- The newest order of a site, over both kinds; cancelled ones do not count.
CREATE OR REPLACE FUNCTION public.promotion_order_newest(p_detachment uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  RETURN (SELECT o.id FROM public.promotion_order_sites s JOIN public.promotion_orders o ON o.id = s.order_id
           WHERE s.detachment_id = p_detachment AND o.state <> 'cancelled'
           ORDER BY o.order_date DESC, o.created_at DESC, o.id DESC
           LIMIT 1);
END
$fn$;

-- The one place that decides "signed". Call it once after each change of an order's files, signatures or paper answer, with the order row locked: it sets the
-- state and counts the change in "version". A cancelled order is left alone. Returns {"state", "version"}, NULL for no such order.
CREATE OR REPLACE FUNCTION public.promotion_order_recompute(p_order uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_order  public.promotion_orders%ROWTYPE;
  v_signed boolean;
BEGIN
  SELECT * INTO v_order FROM public.promotion_orders o WHERE o.id = p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_order.state <> 'cancelled' THEN
    v_signed := EXISTS (SELECT 1 FROM public.promotion_order_file_links l JOIN public.promotion_order_files f ON f.id = l.file_id
                         WHERE l.order_id = p_order AND l.readable AND f.state = 'used')
      AND CASE WHEN v_order.kind = 'app'
               THEN EXISTS (SELECT 1 FROM public.promotion_order_signatures g WHERE g.order_id = p_order)
                    AND NOT EXISTS (SELECT 1 FROM public.promotion_order_signatures g WHERE g.order_id = p_order AND g.signed_on IS NULL)
               ELSE v_order.paper_fully_signed IS TRUE END;
    UPDATE public.promotion_orders o
       SET state = CASE WHEN v_signed THEN 'signed' ELSE 'waiting' END,
           signed_at = CASE WHEN v_signed THEN coalesce(o.signed_at, clock_timestamp()) END,
           version = o.version + 1
     WHERE o.id = p_order
    RETURNING * INTO v_order;
  END IF;
  RETURN jsonb_build_object('state', v_order.state, 'version', v_order.version);
END
$fn$;

-- ---- 3. find the orders of a request ------------------------------------------------------------------------------------------------------------------------
-- result: found (+ orders) | none | busy (the first try may still be running: do not read it as "nothing was saved")
CREATE OR REPLACE FUNCTION public.find_promotion_orders(p_actor uuid, p_request_key uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_orders jsonb;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_request_key IS NULL THEN
    RAISE EXCEPTION 'find_promotion_orders: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM public.promotion_order_lock_request(p_request_key);
    v_orders := public.promotion_order_request_orders(p_actor, p_request_key);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
  IF v_orders IS NULL THEN RETURN jsonb_build_object('result', 'none'); END IF;
  RETURN jsonb_build_object('result', 'found', 'orders', v_orders);
END
$fn$;

-- ---- 4. make orders -----------------------------------------------------------------------------------------------------------------------------------------
-- p_orders, 1 to 25, all or nothing:
--   [{"order_date", "header", "layout_version", "changes", "allowance_before", "allowance_after",
--     "sites": [{"detachment_id", "detachment_name", "location", "seen_order_id" (null: the user saw no order),
--                "lines": [{"print_no", "employee_id", "name_printed", "position", "shift", "label_printed", "supervisor_since", "position_since",
--                           "client_amount", "agency_amount", "amount_printed", "amount_source"}]}],
--     "signatures": [{"role_label", "name_printed", "title_printed"}]}]
-- The order in each array is the printed order (batch_no, site_no, slot_no).
-- result: saved (+ orders; + "repeat": true for a request already saved) | site_closed | date_too_early | date_too_late | changed | busy
CREATE OR REPLACE FUNCTION public.create_promotion_orders(p_actor uuid, p_request_key uuid, p_orders jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_order   jsonb;
  v_site    jsonb;
  v_line    jsonb;
  v_slot    jsonb;
  v_lines   integer;
  v_saved   jsonb;
  -- one entry per site of the batch, in printed order
  v_det     uuid[] := '{}';
  v_date    date[] := '{}';
  v_seen    uuid[] := '{}';
  -- one entry per line that names an employee record, with its site
  v_people  uuid[] := '{}';
  v_at      uuid[] := '{}';
  v_gone    uuid;
  v_today   date;
  v_year    integer;
  v_count   integer;
  v_last    integer;
  v_next    jsonb := '{}';
  v_batch   integer;
  v_site_no integer;
  v_id      uuid;
  v_site_id uuid;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;

  -- shape of the request (a programming error of the caller, not a user refusal)
  IF p_request_key IS NULL OR jsonb_typeof(p_orders) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'create_promotion_orders: invalid input' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_orders) NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'create_promotion_orders: 1 to 25 orders' USING ERRCODE = '22023';
  END IF;
  FOR v_order IN SELECT o FROM jsonb_array_elements(p_orders) o LOOP
    PERFORM public.promotion_order_check_object(v_order, '{}', '{order_date}', '{}', '{layout_version}',
      '{header,changes,allowance_before,allowance_after,sites,signatures}');
    IF v_order ->> 'order_date' IS NULL OR coalesce(v_order ->> 'layout_version', '') !~ '^[1-9][0-9]{0,5}$'
       OR jsonb_typeof(v_order -> 'header') IS DISTINCT FROM 'object' OR jsonb_typeof(v_order -> 'sites') IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_order -> 'signatures') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'create_promotion_orders: invalid order' USING ERRCODE = '22023';
    END IF;
    v_lines := 0;
    FOR v_site IN SELECT s FROM jsonb_array_elements(v_order -> 'sites') s LOOP
      PERFORM public.promotion_order_check_object(v_site, '{detachment_name,location}', '{}', '{detachment_id,seen_order_id}', '{}', '{lines}');
      IF v_site ->> 'detachment_id' IS NULL OR coalesce(v_site ->> 'detachment_name', '') !~ '\S' OR jsonb_typeof(v_site -> 'lines') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'create_promotion_orders: invalid site' USING ERRCODE = '22023';
      END IF;
      v_det := array_append(v_det, (v_site ->> 'detachment_id')::uuid);
      v_date := array_append(v_date, (v_order ->> 'order_date')::date);
      v_seen := array_append(v_seen, (v_site ->> 'seen_order_id')::uuid);
      FOR v_line IN SELECT l FROM jsonb_array_elements(v_site -> 'lines') l LOOP
        PERFORM public.promotion_order_check_object(v_line, '{name_printed,position,shift,label_printed,amount_printed,amount_source}',
          '{supervisor_since,position_since}', '{employee_id}', '{print_no,client_amount,agency_amount}', '{}');
        IF coalesce(v_line ->> 'print_no', '') !~ '^[1-9][0-9]{0,5}$' OR coalesce(v_line ->> 'name_printed', '') !~ '\S'
           OR coalesce(v_line ->> 'amount_source', '') NOT IN ('recorded', 'standard', 'none') THEN
          RAISE EXCEPTION 'create_promotion_orders: invalid line' USING ERRCODE = '22023';
        END IF;
        v_lines := v_lines + 1;
        IF v_line ->> 'employee_id' IS NOT NULL THEN
          v_people := array_append(v_people, (v_line ->> 'employee_id')::uuid);
          v_at := array_append(v_at, (v_site ->> 'detachment_id')::uuid);
        END IF;
      END LOOP;
    END LOOP;
    FOR v_slot IN SELECT g FROM jsonb_array_elements(v_order -> 'signatures') g LOOP
      PERFORM public.promotion_order_check_object(v_slot, '{role_label,name_printed,title_printed}', '{}', '{}', '{}', '{}');
      IF v_slot ->> 'role_label' IS NULL OR v_slot ->> 'name_printed' IS NULL THEN
        RAISE EXCEPTION 'create_promotion_orders: invalid signature line' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    -- "no line" also covers an order without a site
    IF v_lines = 0 OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_order -> 'signatures') g WHERE (g ->> 'name_printed') ~ '\S') THEN
      RAISE EXCEPTION 'create_promotion_orders: an order needs a line and a named signature line' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF (SELECT count(*) <> count(DISTINCT d) FROM unnest(v_det) d) THEN
    RAISE EXCEPTION 'create_promotion_orders: a site twice in one request' USING ERRCODE = '22023';
  END IF;

  BEGIN
    PERFORM public.promotion_order_lock_request(p_request_key);
    v_saved := public.promotion_order_request_orders(p_actor, p_request_key);
    IF v_saved IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.promotion_orders o WHERE o.request_key = p_request_key AND o.kind <> 'app') THEN
        RAISE EXCEPTION 'create_promotion_orders: this request key saved an order typed in from a paper' USING ERRCODE = '22023';
      END IF;
      RETURN jsonb_build_object('result', 'saved', 'orders', v_saved, 'repeat', true);
    END IF;
    PERFORM public.promotion_order_lock_sites(v_det);
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;

    -- every check of every order, before the first write
    FOR i IN 1 .. cardinality(v_det) LOOP
      IF NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = v_det[i] AND d.status IN ('operational', 'single_post')) THEN
        RETURN jsonb_build_object('result', 'site_closed', 'detachment_id', v_det[i]);
      END IF;
    END LOOP;
    v_gone := public.promotion_order_lock_people(v_people, v_at);
    IF v_gone IS NOT NULL THEN RETURN jsonb_build_object('result', 'changed', 'detachment_id', v_gone); END IF;
    -- before the dates: an order the user was not shown answers "changed", whatever its date
    FOR i IN 1 .. cardinality(v_det) LOOP
      IF public.promotion_order_newest(v_det[i]) IS DISTINCT FROM v_seen[i] THEN
        RETURN jsonb_build_object('result', 'changed', 'detachment_id', v_det[i]);
      END IF;
    END LOOP;
    FOR i IN 1 .. cardinality(v_det) LOOP
      IF v_date[i] > v_today + 31 THEN
        RETURN jsonb_build_object('result', 'date_too_late', 'detachment_id', v_det[i]);
      END IF;
      IF v_date[i] < (SELECT o.order_date FROM public.promotion_orders o WHERE o.id = public.promotion_order_newest(v_det[i])) THEN
        RETURN jsonb_build_object('result', 'date_too_early', 'detachment_id', v_det[i]);
      END IF;
    END LOOP;

    -- the orders the new rows will name (their foreign key locks them): taken here, before the counters, as the lock order says
    PERFORM 1 FROM public.promotion_orders o WHERE o.id = ANY (v_seen) ORDER BY o.id FOR KEY SHARE;

    -- a block of numbers per year, years ascending
    FOR v_year, v_count IN
      SELECT extract(year FROM (o ->> 'order_date')::date)::integer, count(*)::integer FROM jsonb_array_elements(p_orders) o GROUP BY 1 ORDER BY 1
    LOOP
      INSERT INTO public.promotion_order_counters AS c (year, last_no) VALUES (v_year, v_count)
      ON CONFLICT (year) DO UPDATE SET last_no = c.last_no + v_count
      RETURNING c.last_no - v_count INTO v_last;
      v_next := v_next || jsonb_build_object(v_year::text, v_last);
    END LOOP;

    FOR v_order, v_batch IN SELECT t.o, t.n::integer FROM jsonb_array_elements(p_orders) WITH ORDINALITY t(o, n) ORDER BY t.n LOOP
      v_year := extract(year FROM (v_order ->> 'order_date')::date)::integer;
      v_last := (v_next ->> v_year::text)::integer + 1;
      v_next := v_next || jsonb_build_object(v_year::text, v_last);
      INSERT INTO public.promotion_orders (kind, order_number, order_date, header, layout_version, changes, allowance_before, allowance_after, made_on,
        request_key, batch_no, created_by, created_at)
      VALUES ('app', 'PO-' || v_year::text || '-' || lpad(v_last::text, greatest(4, length(v_last::text)), '0'), (v_order ->> 'order_date')::date,
        v_order -> 'header', (v_order ->> 'layout_version')::integer, nullif(v_order -> 'changes', 'null'), nullif(v_order -> 'allowance_before', 'null'),
        nullif(v_order -> 'allowance_after', 'null'), v_today, p_request_key, v_batch, p_actor, clock_timestamp())
      RETURNING id INTO v_id;
      FOR v_site, v_site_no IN SELECT t.s, t.n::integer FROM jsonb_array_elements(v_order -> 'sites') WITH ORDINALITY t(s, n) ORDER BY t.n LOOP
        INSERT INTO public.promotion_order_sites (order_id, site_no, detachment_id, detachment_name, location, previous_order_id)
        VALUES (v_id, v_site_no, (v_site ->> 'detachment_id')::uuid, v_site ->> 'detachment_name', v_site ->> 'location', (v_site ->> 'seen_order_id')::uuid)
        RETURNING id INTO v_site_id;
        INSERT INTO public.promotion_order_lines (site_id, print_no, employee_id, name_printed, position, shift, label_printed, supervisor_since,
          position_since, client_amount, agency_amount, amount_printed, amount_source)
        SELECT v_site_id, x.print_no, x.employee_id, x.name_printed, x.position, x.shift, x.label_printed, x.supervisor_since,
               x.position_since, x.client_amount, x.agency_amount, x.amount_printed, x.amount_source
          FROM jsonb_to_recordset(v_site -> 'lines') AS x(print_no integer, employee_id uuid, name_printed text, position text, shift text,
               label_printed text, supervisor_since date, position_since date, client_amount numeric, agency_amount numeric, amount_printed text,
               amount_source text);
      END LOOP;
      INSERT INTO public.promotion_order_signatures (order_id, slot_no, role_label, name_printed, title_printed)
      SELECT v_id, t.n::integer, t.g ->> 'role_label', t.g ->> 'name_printed', t.g ->> 'title_printed'
        FROM jsonb_array_elements(v_order -> 'signatures') WITH ORDINALITY t(g, n);
    END LOOP;

    RETURN jsonb_build_object('result', 'saved', 'orders', public.promotion_order_request_orders(p_actor, p_request_key));
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 5. cancel an order -------------------------------------------------------------------------------------------------------------------------------------
-- Works for both kinds. The number stays used; files and signatures stay.
-- result: cancelled | already_cancelled | stale | reason_needed | not_found | busy (also: the order's sites changed while their locks were taken)
CREATE OR REPLACE FUNCTION public.cancel_promotion_order(p_actor uuid, p_order uuid, p_reason text, p_expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_sites   uuid[];
  v_state   text;
  v_version integer;
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_order IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'cancel_promotion_order: invalid input' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_sites := ARRAY(SELECT s.detachment_id FROM public.promotion_order_sites s WHERE s.order_id = p_order AND s.detachment_id IS NOT NULL ORDER BY 1);
    PERFORM public.promotion_order_lock_sites(v_sites);
    PERFORM public.promotion_order_lock_orders(ARRAY[p_order]);
    SELECT o.state, o.version INTO v_state, v_version FROM public.promotion_orders o WHERE o.id = p_order;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
    -- a merge in between gave the order another site, whose lock this transaction does not hold
    IF v_sites IS DISTINCT FROM ARRAY(SELECT s.detachment_id FROM public.promotion_order_sites s
                                       WHERE s.order_id = p_order AND s.detachment_id IS NOT NULL ORDER BY 1) THEN
      RETURN jsonb_build_object('result', 'busy');
    END IF;
    IF v_state = 'cancelled' THEN RETURN jsonb_build_object('result', 'already_cancelled'); END IF;
    IF v_version <> p_expected_version THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    IF coalesce(p_reason, '') !~ '\S' THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
    UPDATE public.promotion_orders o
       SET state = 'cancelled', cancelled_at = clock_timestamp(), cancelled_by = p_actor, cancel_reason = btrim(p_reason, E' \t\r\n'), version = o.version + 1
     WHERE o.id = p_order;
    RETURN jsonb_build_object('result', 'cancelled');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 6. no new order needed ---------------------------------------------------------------------------------------------------------------------------------
-- p_order must still be the newest order of the site. The same site, order and fingerprint again keeps the first row.
-- result: saved | changed | reason_needed | busy
CREATE OR REPLACE FUNCTION public.waive_promotion_change(p_actor uuid, p_detachment uuid, p_order uuid, p_fingerprint text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
BEGIN
  IF NOT public.can_edit_supervisor_orders_for(p_actor) THEN
    RAISE EXCEPTION 'Not authorized to work with promotion orders' USING ERRCODE = '42501';
  END IF;
  IF p_detachment IS NULL OR p_order IS NULL OR coalesce(p_fingerprint, '') !~ '\S' THEN
    RAISE EXCEPTION 'waive_promotion_change: invalid input' USING ERRCODE = '22023';
  END IF;
  IF coalesce(p_reason, '') !~ '\S' THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
  BEGIN
    PERFORM public.promotion_order_lock_sites(ARRAY[p_detachment]);
    IF public.promotion_order_newest(p_detachment) IS DISTINCT FROM p_order THEN RETURN jsonb_build_object('result', 'changed'); END IF;
    INSERT INTO public.promotion_order_waivers (detachment_id, order_id, fingerprint, reason, created_by)
    VALUES (p_detachment, p_order, p_fingerprint, btrim(p_reason, E' \t\r\n'), p_actor)
    ON CONFLICT ON CONSTRAINT promotion_order_waivers_once DO NOTHING;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;

-- ---- 7. comments --------------------------------------------------------------------------------------------------------------------------------------------
COMMENT ON FUNCTION public.can_view_supervisor_records_for(uuid) IS
  'can_view_supervisor_records() for an explicit actor: active, admin tier, and view of Clients or of HR. Internal: no role runs it.';
COMMENT ON FUNCTION public.can_edit_supervisor_orders_for(uuid) IS
  'May p_actor make and change promotion orders: edit of Materials and view of Clients or of HR. Internal: no role runs it.';
COMMENT ON FUNCTION public.promotion_order_check_object(jsonb, text[], text[], text[], text[], text[]) IS
  'Raises 22023 unless p_value is an object with known keys whose values are of the listed kinds. Internal.';
COMMENT ON FUNCTION public.promotion_order_lock_request(uuid) IS 'The transaction lock of one request key. First in the lock order. Internal.';
COMMENT ON FUNCTION public.promotion_order_request_orders(uuid, uuid) IS
  'The orders saved under a request key, NULL for none; 42501 when another account made them. Internal.';
COMMENT ON FUNCTION public.promotion_order_lock_sites(uuid[]) IS 'Takes the order locks of the sites, ids sorted, and holds the site rows. Internal.';
COMMENT ON FUNCTION public.promotion_order_lock_orders(uuid[]) IS 'Locks the order rows FOR UPDATE, ids sorted. After the site locks. Internal.';
COMMENT ON FUNCTION public.promotion_order_lock_people(uuid[], uuid[]) IS
  'Holds the named employee rows; returns the site of the first one no longer there, NULL when all are. A roster placeholder counts as not there. Internal.';
COMMENT ON FUNCTION public.promotion_order_newest(uuid) IS
  'The newest order of a site that is not cancelled, by order date, then time saved. Internal.';
COMMENT ON FUNCTION public.promotion_order_recompute(uuid) IS
  'Sets waiting or signed from the signatures (or the paper answer) and the readable files, and raises version by one. Internal.';
COMMENT ON FUNCTION public.find_promotion_orders(uuid, uuid) IS 'The orders a request saved; waits for a save of that request still running.';
COMMENT ON FUNCTION public.create_promotion_orders(uuid, uuid, jsonb) IS 'Saves 1 to 25 numbered orders as the user saw them, all or nothing.';
COMMENT ON FUNCTION public.cancel_promotion_order(uuid, uuid, text, integer) IS 'Cancels one order with a reason. Its number is not used again.';
COMMENT ON FUNCTION public.waive_promotion_change(uuid, uuid, uuid, text, text) IS
  'Records why a site needs no new order for one difference from its newest order.';

-- ---- 8. who may run -----------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.can_view_supervisor_records_for(uuid), public.can_edit_supervisor_orders_for(uuid),
  public.promotion_order_check_object(jsonb, text[], text[], text[], text[], text[]), public.promotion_order_lock_request(uuid),
  public.promotion_order_request_orders(uuid, uuid), public.promotion_order_lock_sites(uuid[]), public.promotion_order_lock_orders(uuid[]),
  public.promotion_order_lock_people(uuid[], uuid[]), public.promotion_order_newest(uuid), public.promotion_order_recompute(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.find_promotion_orders(uuid, uuid), public.create_promotion_orders(uuid, uuid, jsonb),
  public.cancel_promotion_order(uuid, uuid, text, integer), public.waive_promotion_change(uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_promotion_orders(uuid, uuid), public.create_promotion_orders(uuid, uuid, jsonb),
  public.cancel_promotion_order(uuid, uuid, text, integer), public.waive_promotion_change(uuid, uuid, uuid, text, text)
  TO service_role;
