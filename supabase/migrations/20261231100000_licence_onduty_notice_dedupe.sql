-- The daily expired-on-duty notice is once per person and PHT day whichever pool, and a failed / suppressed attempt counts as that day's try (issue 2528 items 1, 2).
--
-- WHAT. doc201_licence_notice_enqueue, restated WHOLE from 20261229110000 (same signature, SET list, ACL, COMMENT updated) with TWO changes, both only for
-- stage expired_on_duty (the guard audience and the expiring / expired stages are byte-identical):
--   (1) the on-duty dedupe key ignores the pool. The key used the pool (detachment id or 'hr'), so when doc201_licence_pool_detachment answered a supervisor
--       detachment on one run and NULL (HR) on a second run the same day (an empty supervisor read), both the supervisor and HR got the notice. The on-duty
--       oversight key is now a constant on both sides of the keyed join (hist.pool_key and cand.pool_key), so a holding or delivered row of EITHER pool
--       blocks the person and the join still yields at most one hist row per candidate. Routing (pool_det) is untouched.
--   (2) a same-day on-duty row that ended failed or suppressed with its member NOT dropped counts as the day's attempt. Only delivered_day counted, so every
--       further run that day queued another row. hist now carries attempt_day (the outbox row's batch_day) and the on-duty pick needs it < p_today too.
--       A member the re-check dropped (dropped_reason set, e.g. renewed) never blocks; the next PHT day the person is picked again as before.
-- The advisory lock still serialises enqueues; both new reads come from the same hist statement snapshot as held / last_day, so nothing new races delivery.
-- ONE transaction. The guard raises, changing nothing, unless the function is exactly the body this migration was written against (or the body
-- this file writes: a re-run).
-- BACKOUT: restate the function from 20261229110000_doc201_licence_notice_enqueue_held_verdict.sql.
SET LOCAL lock_timeout = '5s';

-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_onduty_dedupe$
DECLARE
  v_md5 text;
  v_n int;
BEGIN
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'doc201_licence_notice_enqueue';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'guard_onduty_dedupe: doc201_licence_notice_enqueue is missing or overloaded (nothing changed)';
  END IF;
  IF v_md5 NOT IN ('d231b83f16e35bf22f024297367cf210', 'af8daa893fc29417ae9fd0e7b09d5d64') THEN
    RAISE EXCEPTION 'guard_onduty_dedupe: doc201_licence_notice_enqueue is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
END
$guard_onduty_dedupe$;

CREATE OR REPLACE FUNCTION public.doc201_licence_notice_enqueue(
  p_today        date,
  p_channels     jsonb,
  p_actor        uuid DEFAULT NULL,
  p_employee_ids uuid[] DEFAULT NULL,
  p_batch_key    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '120s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_manual     boolean := (p_actor IS NOT NULL OR p_employee_ids IS NOT NULL OR p_batch_key IS NOT NULL);
  v_db_today   date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_key        text;
  v_max        date;
  v_chan       jsonb;
  v_scope      uuid[] := NULL;
  v_results    jsonb := '[]'::jsonb;
  v_dropped    int := 0;
  v_supp       int := 0;
  v_n          int;
  v_rows       int := 0;
  v_members    int := 0;
  v_hr_n       int;
  v_hr_unreach int := 0;
  v_recent     uuid[] := ARRAY[]::uuid[];
  v_held       uuid[] := ARRAY[]::uuid[];
  v_row        record;
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_licence_notice_enqueue: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_channels IS NULL OR jsonb_typeof(p_channels) <> 'object' THEN
    RAISE EXCEPTION 'doc201_licence_notice_enqueue: p_channels must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_manual THEN
    IF p_actor IS NULL OR p_employee_ids IS NULL OR cardinality(p_employee_ids) NOT BETWEEN 1 AND 50
       OR p_batch_key IS NULL OR p_batch_key !~ '^manual:[0-9a-f-]{36}$' THEN
      RAISE EXCEPTION 'doc201_licence_notice_enqueue: a manual call needs an actor, 1..50 guard ids and a manual:<uuid> batch key' USING ERRCODE = '22023';
    END IF;
    v_key := p_batch_key;
  ELSE
    v_key := 'cron:' || p_today::text || ':' || gen_random_uuid()::text;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('doc201_licence_notice', 0));

  -- a late worker carrying yesterday's date must not re-judge today's rows; a far-future batch_day (a bad caller) is ignored
  SELECT max(o.batch_day) INTO v_max FROM public.doc201_licence_notice_outbox o WHERE o.batch_day <= v_db_today + 1;
  IF v_max IS NOT NULL AND p_today < v_max THEN
    RAISE EXCEPTION 'doc201_licence_notice_enqueue: stale_today' USING ERRCODE = '22023';
  END IF;

  -- (a) re-check every member of the unsent rows (frozen email rows are left to verify_claim); rows left with no member are suppressed
  FOR v_row IN
    SELECT o.id FROM public.doc201_licence_notice_outbox o
     WHERE o.state IN ('pending', 'sending') AND o.email_payload IS NULL
     ORDER BY o.id
       FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.doc201_licence_notice_members m
       SET dropped_reason = vm.reason
      FROM public.doc201_licence_notice_valid_members(v_row.id, p_today) vm
     WHERE m.outbox_id = v_row.id AND m.employee_id = vm.employee_id AND NOT vm.valid;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_dropped := v_dropped + v_n;
    IF NOT EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m WHERE m.outbox_id = v_row.id AND m.dropped_reason IS NULL) THEN
      UPDATE public.doc201_licence_notice_outbox
         SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now()
       WHERE id = v_row.id;
      v_supp := v_supp + 1;
    END IF;
  END LOOP;

  -- the channel switches as (role, stage, channel) triples
  SELECT COALESCE(jsonb_agg(DISTINCT jsonb_build_object('role', r.role, 'stage', s.stage, 'channel', c.channel)), '[]'::jsonb)
    INTO v_chan
    FROM (VALUES ('guard'), ('supervisor'), ('hr')) r(role)
    CROSS JOIN (VALUES ('expiring'), ('expired'), ('expired_on_duty')) s(stage)
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(p_channels #> ARRAY[r.role, s.stage]) = 'array' THEN p_channels #> ARRAY[r.role, s.stage] ELSE '[]'::jsonb END) c(channel)
   WHERE c.channel IN ('in_app', 'email');

  -- manual: the per-guard verdict before anything is inserted (the 24 h rule is NOT judged here: the insert statement judges it, in the SAME
  -- snapshot as the held-row check, because a delivery committing between two statements must not slip a second notice through)
  IF v_manual THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', s.id, 'status', s.status) ORDER BY s.ord), '[]'::jsonb),
           COALESCE(array_agg(s.id) FILTER (WHERE s.status = 'ok'), ARRAY[]::uuid[])
      INTO v_results, v_scope
      FROM (
        SELECT i.id, i.ord,
               CASE
                 WHEN e.id IS NULL
                   OR NOT (public.doc201_admin_can_view_section(p_actor, 'deployment')
                           OR (e.detachment_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(e.detachment_id) su WHERE su.user_id = p_actor)))
                   THEN 'out_of_scope'
                 WHEN el.employee_id IS NULL THEN 'not_eligible'
                 WHEN NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(v_chan) x(role text, stage text, channel text)
                                   WHERE x.stage = el.stage AND x.role IN ('guard', CASE WHEN public.doc201_licence_pool_detachment(e.id) IS NULL THEN 'hr' ELSE 'supervisor' END))
                   THEN 'disabled'
                 ELSE 'ok'
               END AS status
          FROM (SELECT u.id, min(u.ord) AS ord FROM unnest(p_employee_ids) WITH ORDINALITY AS u(id, ord) GROUP BY u.id) i
          LEFT JOIN public.employees e ON e.id = i.id
          LEFT JOIN public.doc201_licence_notice_eligible(p_today, p_employee_ids) el ON el.employee_id = i.id
      ) s;
  END IF;

  SELECT count(*) INTO v_hr_n FROM public.doc201_licence_hr_users();

  IF NOT v_manual OR cardinality(v_scope) > 0 THEN
    WITH
    chan AS (
      SELECT DISTINCT x.role, x.stage, x.channel FROM jsonb_to_recordset(v_chan) x(role text, stage text, channel text)
    ),
    g AS (
      SELECT el.employee_id, el.stage, el.licence_expiry_date, el.license_generation,
             public.doc201_licence_pool_detachment(el.employee_id) AS pool_det
        FROM public.doc201_licence_notice_eligible(p_today, v_scope) el
    ),
    -- the on-duty population (stage expired_on_duty): oversight only, cron only (a manual Notify now never creates it), and only while the
    -- (role, stage) switch for the pool's recipients is on: with it off the weekly expired line-up keeps listing the person (no lost notice)
    gd AS (
      SELECT od.employee_id, od.stage, od.licence_expiry_date, od.license_generation,
             public.doc201_licence_pool_detachment(od.employee_id) AS pool_det
        FROM public.doc201_licence_onduty_eligible(p_today, NULL) od
       WHERE NOT v_manual
         AND EXISTS (SELECT 1 FROM chan c
                      WHERE c.stage = od.stage
                        AND c.role = CASE WHEN public.doc201_licence_pool_detachment(od.employee_id) IS NULL THEN 'hr' ELSE 'supervisor' END)
    ),
    cand AS (
      SELECT g.*, 'guard'::text AS audience, 'guard'::text AS pool_key FROM g
      UNION ALL
      -- the weekly oversight expired notice skips a person the daily on-duty notice covers (the guard's own expired notice still goes)
      SELECT g.*, 'oversight'::text, COALESCE(g.pool_det::text, 'hr') FROM g
       WHERE NOT (g.stage = 'expired' AND g.employee_id IN (SELECT gd.employee_id FROM gd))
      UNION ALL
      -- the on-duty key ignores the pool (constant), matching hist below: routing still follows pool_det
      SELECT gd.*, 'oversight'::text, 'on_duty'::text FROM gd
    ),
    hist AS (
      -- the on-duty stage's key OMITS the licence date and the pool (one notice per person and PHT day even when the date is edited the same day or the
      -- pool answer flips between runs); attempt_day: a failed / suppressed row whose member was not dropped is that day's attempt (on-duty pick only; a batch_day after p_today, from a wrong-date caller, is not today's)
      SELECT m.employee_id, m.audience, m.stage,
             CASE WHEN m.stage = 'expired_on_duty' THEN NULL ELSE m.licence_expiry_date END AS licence_expiry_date,
             CASE WHEN m.audience = 'guard' THEN 'guard' WHEN m.stage = 'expired_on_duty' THEN 'on_duty'
                  WHEN o.recipient_role = 'hr' THEN 'hr' ELSE o.detachment_id::text END AS pool_key,
             bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL) AS held,
             bool_or(m.dropped_reason IS NULL AND (m.delivered_day IS NOT NULL OR o.state IN ('failed', 'suppressed'))) AS consumed,
             max(m.delivered_day) AS last_day,
             max(o.batch_day) FILTER (WHERE m.dropped_reason IS NULL AND o.state IN ('failed', 'suppressed') AND o.batch_day <= p_today) AS attempt_day
        FROM public.doc201_licence_notice_members m
        JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
       WHERE m.employee_id IN (SELECT g.employee_id FROM g UNION SELECT gd.employee_id FROM gd)
       GROUP BY 1, 2, 3, 4, 5
    ),
    pstate AS (
      SELECT COALESCE(o.detachment_id::text, 'hr') AS pool_key,
             COALESCE(bool_or(m.delivered_day > p_today - 7), false) AS recent,
             COALESCE(bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL), false) AS unsent
        FROM public.doc201_licence_notice_outbox o
        JOIN public.doc201_licence_notice_members m ON m.outbox_id = o.id
       WHERE o.lineup
       GROUP BY 1
    ),
    keyed AS (
      SELECT c.*, COALESCE(h.held, false) AS held, COALESCE(h.consumed, false) AS consumed, h.last_day, h.attempt_day,
             (NOT v_manual AND c.audience = 'oversight' AND c.stage = 'expired'
              AND NOT COALESCE(ps.recent, false) AND NOT COALESCE(ps.unsent, false)) AS lineup_due
        FROM cand c
        LEFT JOIN hist h ON h.employee_id = c.employee_id AND h.audience = c.audience AND h.stage = c.stage
                        AND h.licence_expiry_date IS NOT DISTINCT FROM (CASE WHEN c.stage = 'expired_on_duty' THEN NULL ELSE c.licence_expiry_date END)
                        AND h.pool_key = c.pool_key
        LEFT JOIN pstate ps ON ps.pool_key = c.pool_key
    ),
    recent AS (
      -- the 24 h rule of a manual call, per guard (any audience): evaluated in this statement's snapshot, next to `held`
      SELECT DISTINCT m.employee_id FROM public.doc201_licence_notice_members m
       WHERE v_manual AND m.delivered_at > now() - interval '24 hours' AND m.employee_id IN (SELECT g.employee_id FROM g)
    ),
    held AS (
      -- guards held by an unsent row, captured in THIS statement's snapshot next to `recent`: a delivery committing after the insert must not turn
      -- the verdict into no_recipient (the verdict below reads this array, never the outbox again)
      -- (by the guards the manual scope check admitted, as the old verdict did, not by g: a renewal committing between the two statements can drop a guard from g)
      SELECT DISTINCT m.employee_id FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
       WHERE v_manual AND o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND m.employee_id = ANY (v_scope)
    ),
    picked AS (
      SELECT k.employee_id, k.stage, k.licence_expiry_date, k.license_generation, k.audience, k.pool_det, k.lineup_due AS lineup
        FROM keyed k
       WHERE NOT k.held
         AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.employee_id = k.employee_id)
         AND (v_manual
              OR (k.stage = 'expiring' AND NOT k.consumed)
              OR (k.stage = 'expired' AND (k.lineup_due OR k.last_day IS NULL OR k.last_day <= p_today - 7))
              -- the on-duty stage is daily: nothing held (a pending row blocks above), nothing delivered for the key today and no failed / suppressed
              -- attempt today
              OR (k.stage = 'expired_on_duty' AND (k.last_day IS NULL OR k.last_day < p_today) AND (k.attempt_day IS NULL OR k.attempt_day < p_today)))
    ),
    pm AS (
      SELECT p.* FROM picked p WHERE NOT (p.audience = 'oversight' AND p.pool_det IS NULL AND v_hr_n = 0)
    ),
    r_guard AS (
      SELECT pm.stage, 'guard'::text AS role, gu.user_id, pm.employee_id AS emp, NULL::uuid AS det, c.channel, false AS lineup
        FROM pm
        CROSS JOIN LATERAL public.doc201_licence_guard_users(pm.employee_id) gu
        JOIN chan c ON c.role = 'guard' AND c.stage = pm.stage
       WHERE pm.audience = 'guard'
    ),
    r_sup AS (
      SELECT x.stage, 'supervisor'::text, su.user_id, NULL::uuid, x.pool_det, c.channel, x.lineup
        FROM (SELECT pm.stage, pm.pool_det, bool_or(pm.lineup) AS lineup FROM pm WHERE pm.audience = 'oversight' AND pm.pool_det IS NOT NULL GROUP BY 1, 2) x
        CROSS JOIN LATERAL public.doc201_licence_supervisor_users(x.pool_det) su
        JOIN chan c ON c.role = 'supervisor' AND c.stage = x.stage
       WHERE EXISTS (SELECT 1 FROM pm
                      WHERE pm.audience = 'oversight' AND pm.pool_det = x.pool_det AND pm.stage = x.stage
                        AND NOT (su.user_id = ANY (public.doc201_licence_accounts(pm.employee_id))))
    ),
    hr_pool AS (
      SELECT pm.stage, bool_or(pm.lineup) AS lineup FROM pm WHERE pm.audience = 'oversight' AND pm.pool_det IS NULL GROUP BY 1
    ),
    r_hr AS (
      SELECT x.stage, 'hr'::text, NULL::uuid, NULL::uuid, NULL::uuid, 'in_app'::text, x.lineup
        FROM hr_pool x JOIN chan c ON c.role = 'hr' AND c.stage = x.stage AND c.channel = 'in_app'
      UNION ALL
      SELECT x.stage, 'hr'::text, hu.user_id, NULL::uuid, NULL::uuid, 'email'::text, x.lineup
        FROM hr_pool x
        CROSS JOIN LATERAL public.doc201_licence_hr_users() hu
        JOIN chan c ON c.role = 'hr' AND c.stage = x.stage AND c.channel = 'email'
    ),
    rows_all AS (
      SELECT * FROM r_guard UNION ALL SELECT * FROM r_sup UNION ALL SELECT * FROM r_hr
    ),
    ins_o AS (
      INSERT INTO public.doc201_licence_notice_outbox AS n
        (stage, recipient_role, recipient_user_id, employee_id, detachment_id, channel, batch_key, batch_day, lineup, created_by)
      SELECT DISTINCT r.stage, r.role, r.user_id, r.emp, r.det, r.channel, v_key, p_today, r.lineup, p_actor FROM rows_all r
      RETURNING n.id, n.stage, n.recipient_role, n.recipient_user_id, n.employee_id, n.detachment_id
    ),
    ins_m AS (
      INSERT INTO public.doc201_licence_notice_members (outbox_id, employee_id, stage, licence_expiry_date, license_generation, audience)
      SELECT o.id, pm.employee_id, pm.stage, pm.licence_expiry_date, pm.license_generation, pm.audience
        FROM ins_o o
        JOIN pm ON pm.stage = o.stage
               AND ((o.recipient_role = 'guard' AND pm.audience = 'guard' AND pm.employee_id = o.employee_id)
                 OR (o.recipient_role = 'supervisor' AND pm.audience = 'oversight' AND pm.pool_det = o.detachment_id
                     AND NOT (o.recipient_user_id = ANY (public.doc201_licence_accounts(pm.employee_id))))
                 OR (o.recipient_role = 'hr' AND pm.audience = 'oversight' AND pm.pool_det IS NULL))
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM ins_o),
           (SELECT count(*) FROM ins_m),
           (SELECT count(DISTINCT p.employee_id) FROM picked p
             WHERE p.audience = 'oversight' AND p.pool_det IS NULL AND v_hr_n = 0
               AND EXISTS (SELECT 1 FROM chan c WHERE c.role = 'hr' AND c.stage = p.stage)),
           (SELECT COALESCE(array_agg(r.employee_id), ARRAY[]::uuid[]) FROM recent r),
           (SELECT COALESCE(array_agg(h.employee_id), ARRAY[]::uuid[]) FROM held h)
      INTO v_rows, v_members, v_hr_unreach, v_recent, v_held;
  END IF;

  IF v_manual THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', r.item ->> 'employee_id',
             'status', CASE
               WHEN r.item ->> 'status' <> 'ok' THEN r.item ->> 'status'
               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.batch_key = v_key AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'queued'
               WHEN (r.item ->> 'employee_id')::uuid = ANY (v_recent) THEN 'recently_sent'
               WHEN (r.item ->> 'employee_id')::uuid = ANY (v_held) THEN 'already_queued'
               ELSE 'no_recipient' END) ORDER BY r.ord), '[]'::jsonb)
      INTO v_results
      FROM jsonb_array_elements(v_results) WITH ORDINALITY AS r(item, ord);
  END IF;

  RETURN jsonb_build_object('rows', v_rows, 'members', v_members, 'dropped_members', v_dropped, 'suppressed_rows', v_supp,
                            'hr_unreachable', v_hr_unreach, 'results', CASE WHEN v_manual THEN v_results ELSE '[]'::jsonb END);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) IS
  'Judges eligibility, cadence (by PHT date; the daily expired_on_duty stage is once per person and PHT day, whichever pool, and a failed or suppressed attempt counts as that day''s try) and routing and writes the outbox rows + members of one batch, under one advisory lock. Cron: no actor / ids / key. Manual (Notify now): actor + 1..50 guard ids + a manual:<uuid> key, scope-checked per guard (defence in depth), bypasses the 7-day cadence but never a holding row or the 24 h rule (both judged in the insert statement''s own snapshot, so a delivery committing mid-call cannot slip a second notice through); returns per-guard results. First re-checks the unsent rows (dropping members that no longer qualify). Raises 22023 stale_today when p_today is older than the newest batch_day. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) TO service_role;
