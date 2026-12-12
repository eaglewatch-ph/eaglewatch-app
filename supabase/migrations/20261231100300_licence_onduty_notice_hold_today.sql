-- The daily expired-on-duty notice is held only by a row of TODAY; an older day's retrying row no longer mutes it and is retired when the new notice goes out (issue 2538).
--
-- WHAT. doc201_licence_notice_enqueue, restated WHOLE from 20261231100000 (same signature, SET list, ACL, COMMENT updated) with two changes, both only for
-- stage expired_on_duty (the guard audience and the expiring / expired stages are byte-identical):
--   (1) hist.held counts an on-duty row only when its batch_day >= p_today or a worker is delivering it now (sending, live lease). A same-day pending row still holds (the empty-supervisor-read case of 2528), but an
--       email that failed yesterday (back in pending, request frozen, next try tomorrow 08:00 PHT) no longer blocks today's notice for the whole person: before,
--       one retrying recipient meant no day-2 notice for anyone, and a pool that changed on day 1 first heard on day 3.
--   (2) after the insert, still under the advisory lock and cron only: the older-day on-duty rows still PENDING, or 'sending' with an expired 15-minute lease (a live lease is a worker's and keeps holding the person: hist.held), whose
--       member was picked into THIS batch are retired. The member is dropped as 'superseded'; a row left with no member is suppressed 'superseded'. A frozen
--       email row that keeps another valid member stays: verify_claim refuses it with members_changed and the runner rebuilds the request for the members left.
--   (3) cron only, right after the advisory lock: every older-day on-duty row still pending or sending is row-locked (FOR UPDATE, blocking, ORDER BY id) before hist is read. Without it a claim could renew the
--       lease of a frozen older-day row between hist (lease expired, person free) and the retire loop (lease live), and both emails would go out (R2-B2). lock_timeout (10 s, function SET) bounds the wait.
--   (4) the other multi-row writers of outbox rows lock in id order too, so (3) cannot form a lock cycle (R3-B1, R3-F1): doc201_licence_notice_claim (its lease_expired cleanup was an unordered blocking UPDATE) and
--       doc201_licence_notice_release (an UPDATE joined to unnest(), unordered) are restated at the END of this file, bodies byte-identical to 20261203100000 except one ORDER BY id FOR UPDATE lock statement each.
--       The claim's select stays FOR UPDATE SKIP LOCKED; deliver_in_app, verify_claim, email_result lock one row by id. No other multi-row blocking writer of these rows exists.
--   The returned jsonb gains 'superseded_members'.
-- Also: 'superseded' joins the two reason CHECKs (doc201_lcnm_dropped_chk, doc201_lcno_reason_chk), same names. doc201_licence_notice_batch_outcome needs no change
-- (it filters dropped_reason IS NULL and only 'ineligible' reads as not_eligible, so a superseded member is simply not part of the batch's outcome).
-- ONE transaction. The guard raises, changing nothing, unless the function is exactly the body this migration was written against (or the body
-- this file writes: a re-run).
-- BACKOUT: restate the function from 20261231100000_licence_onduty_notice_dedupe.sql; the CHECKs may stay (a wider allow-list), or, once no row carries
-- 'superseded', be re-added without it.
SET LOCAL lock_timeout = '5s';

-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_onduty_hold_today$
DECLARE
  v_md5 text;
  v_n int;
BEGIN
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'doc201_licence_notice_enqueue';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'guard_onduty_hold_today: doc201_licence_notice_enqueue is missing or overloaded (nothing changed)';
  END IF;
  IF v_md5 NOT IN ('af8daa893fc29417ae9fd0e7b09d5d64', 'a033d124796ab7139938d35e9f90b0ba') THEN
    RAISE EXCEPTION 'guard_onduty_hold_today: doc201_licence_notice_enqueue is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'doc201_licence_notice_claim';
  IF v_n <> 1 OR v_md5 NOT IN ('abe32960fd44135c3274dbdb389876ea', '00f1b97696f84959c9817078d1e4f6bb') THEN
    RAISE EXCEPTION 'guard_onduty_hold_today: doc201_licence_notice_claim is missing, overloaded or not the body this migration was written against (md5 %): nothing was touched', v_md5;
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'doc201_licence_notice_release';
  IF v_n <> 1 OR v_md5 NOT IN ('1f4a8ea746989c48409583acd92f3984', 'a0a6ca0166b06b87a1f3f80e63a80519') THEN
    RAISE EXCEPTION 'guard_onduty_hold_today: doc201_licence_notice_release is missing, overloaded or not the body this migration was written against (md5 %): nothing was touched', v_md5;
  END IF;
END
$guard_onduty_hold_today$;

ALTER TABLE public.doc201_licence_notice_members DROP CONSTRAINT doc201_lcnm_dropped_chk;
ALTER TABLE public.doc201_licence_notice_members ADD CONSTRAINT doc201_lcnm_dropped_chk CHECK (dropped_reason IN ('ineligible', 'routing', 'superseded'));
ALTER TABLE public.doc201_licence_notice_outbox DROP CONSTRAINT doc201_lcno_reason_chk;
ALTER TABLE public.doc201_licence_notice_outbox ADD CONSTRAINT doc201_lcno_reason_chk CHECK (suppressed_reason IN ('ineligible', 'registry_off', 'email_suppressed', 'no_email', 'superseded'));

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
  v_super      int := 0;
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

  -- issue 2538 (cron only: a manual call never judges or creates on-duty rows): row-lock, BLOCKING, every older-day on-duty row that could still deliver BEFORE hist is read. The re-check below skips frozen
  -- (email_payload) rows and the retire loop skips what a claim holds, so without this a claim could renew the lease of a frozen older-day row (expired when hist read it) after hist judged the person free: today's row
  -- would be inserted and both emails would go out. Every other writer that can wait on an outbox row locks in id order too: claim's lease_expired cleanup and release (restated at the end of this file with an ORDER BY id FOR UPDATE first), and
  -- the main claim select is SKIP LOCKED; deliver_in_app, verify_claim and email_result lock ONE row by id and touch no second outbox row. So no two blocking lockers take rows in opposite orders. A renewal committed before we got the lock is seen by hist (a later statement, READ COMMITTED) as a live lease: the person stays held; a claim after it skips the locked row and finds it superseded.
  IF NOT v_manual THEN
    PERFORM 1 FROM public.doc201_licence_notice_outbox o
     WHERE o.stage = 'expired_on_duty' AND o.batch_day < p_today AND o.state IN ('pending', 'sending')
     ORDER BY o.id
       FOR UPDATE;
  END IF;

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
      -- pool answer flips between runs); held: for the on-duty stage only a row of TODAY (or a wrong-date caller's later one) or an older row a worker is delivering right now (sending, live 15-minute lease; every older-day row that could still deliver is row-locked above, so the lease read here cannot be renewed meanwhile) holds, an older day's retrying row must not mute today's notice (issue 2538); attempt_day: a failed / suppressed row whose member was not dropped is that day's attempt (on-duty pick only; a batch_day after p_today, from a wrong-date caller, is not today's)
      SELECT m.employee_id, m.audience, m.stage,
             CASE WHEN m.stage = 'expired_on_duty' THEN NULL ELSE m.licence_expiry_date END AS licence_expiry_date,
             CASE WHEN m.audience = 'guard' THEN 'guard' WHEN m.stage = 'expired_on_duty' THEN 'on_duty'
                  WHEN o.recipient_role = 'hr' THEN 'hr' ELSE o.detachment_id::text END AS pool_key,
             bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND (m.stage <> 'expired_on_duty' OR o.batch_day >= p_today
                  OR (o.state = 'sending' AND o.claimed_at >= now() - interval '15 minutes'))) AS held,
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

  -- issue 2538: an older day's still-pending on-duty row of a person who got a new on-duty notice in THIS batch is stale (its routing and wording are
  -- yesterday's): retire the person from it. Pending, or sending with an EXPIRED lease (claim would reclaim it and deliver it next to today's row; these rows are row-locked since the top of the function, so SKIP LOCKED below skips none of them and no claim renewed them since hist); a live lease is a worker's and holds the person above; a row left with no member is suppressed 'superseded', a row that keeps
  -- another member stays and verify_claim / the re-check drop or re-freeze it for the members that remain. Cron only (a manual call never creates on-duty rows).
  IF NOT v_manual THEN
    FOR v_row IN
      SELECT o.id FROM public.doc201_licence_notice_outbox o
       WHERE o.stage = 'expired_on_duty' AND o.batch_day < p_today
         AND (o.state = 'pending' OR (o.state = 'sending' AND (o.claimed_at IS NULL OR o.claimed_at < now() - interval '15 minutes')))
         AND EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m
                      WHERE m.outbox_id = o.id AND m.dropped_reason IS NULL
                        AND EXISTS (SELECT 1 FROM public.doc201_licence_notice_members nm JOIN public.doc201_licence_notice_outbox nob ON nob.id = nm.outbox_id
                                     WHERE nob.batch_key = v_key AND nm.stage = 'expired_on_duty' AND nm.employee_id = m.employee_id))
       ORDER BY o.id
         FOR UPDATE OF o SKIP LOCKED
    LOOP
      UPDATE public.doc201_licence_notice_members m
         SET dropped_reason = 'superseded'
       WHERE m.outbox_id = v_row.id AND m.dropped_reason IS NULL
         AND EXISTS (SELECT 1 FROM public.doc201_licence_notice_members nm JOIN public.doc201_licence_notice_outbox nob ON nob.id = nm.outbox_id
                      WHERE nob.batch_key = v_key AND nm.stage = 'expired_on_duty' AND nm.employee_id = m.employee_id);
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_super := v_super + v_n;
      IF NOT EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m WHERE m.outbox_id = v_row.id AND m.dropped_reason IS NULL) THEN
        UPDATE public.doc201_licence_notice_outbox
           SET state = 'suppressed', suppressed_reason = 'superseded', updated_at = now()
         WHERE id = v_row.id;
        v_supp := v_supp + 1;
      END IF;
    END LOOP;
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

  RETURN jsonb_build_object('rows', v_rows, 'members', v_members, 'dropped_members', v_dropped, 'suppressed_rows', v_supp, 'superseded_members', v_super,
                            'hr_unreachable', v_hr_unreach, 'results', CASE WHEN v_manual THEN v_results ELSE '[]'::jsonb END);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) IS
  'Judges eligibility, cadence (by PHT date; the daily expired_on_duty stage is once per person and PHT day, whichever pool, a failed or suppressed attempt counts as that day''s try, and only a row of today holds it: an older day''s retrying row is retired as superseded when the person gets the new notice) and routing and writes the outbox rows + members of one batch, under one advisory lock. Cron: no actor / ids / key. Manual (Notify now): actor + 1..50 guard ids + a manual:<uuid> key, scope-checked per guard (defence in depth), bypasses the 7-day cadence but never a holding row or the 24 h rule (both judged in the insert statement''s own snapshot, so a delivery committing mid-call cannot slip a second notice through); returns per-guard results. First re-checks the unsent rows (dropping members that no longer qualify). Raises 22023 stale_today when p_today is older than the newest batch_day. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) TO service_role;

-- (4) claim and release restated from 20261203100000 (same signature, SET list, COMMENT, ACL): one ORDER BY id FOR UPDATE lock statement added before their multi-row UPDATE.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_claim(p_limit int, p_batch_key text DEFAULT NULL)
RETURNS TABLE (id bigint, stage text, recipient_role text, recipient_user_id uuid, employee_id uuid, detachment_id uuid,
               channel text, batch_key text, attempts int, claim_token uuid, lineup boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'doc201_licence_notice_claim: limit must be 1..500' USING ERRCODE = '22023';
  END IF;

  -- a lease that expired on the last allowed attempt is not reclaimed forever: it fails with a constant code
  -- the rows are locked first, in id order (blocking): this cleanup used to be an unordered multi-row UPDATE, which could form a lock cycle with the on-duty enqueue's ordered row locks
  PERFORM 1 FROM public.doc201_licence_notice_outbox t
   WHERE t.state = 'sending' AND t.claimed_at < now() - interval '15 minutes' AND t.attempts >= 3
   ORDER BY t.id
     FOR UPDATE;
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'failed', last_error_code = 'lease_expired', updated_at = now()
   WHERE n.state = 'sending' AND n.claimed_at < now() - interval '15 minutes' AND n.attempts >= 3;

  RETURN QUERY
  WITH cand AS (
    SELECT t.id
      FROM public.doc201_licence_notice_outbox t
     WHERE ((t.state = 'pending' AND t.next_attempt_at <= now())
         OR (t.state = 'sending' AND t.claimed_at < now() - interval '15 minutes'))
       AND (p_batch_key IS NULL OR t.batch_key = p_batch_key)
     ORDER BY t.next_attempt_at, t.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = n.attempts + 1, updated_at = now()
    FROM cand
   WHERE n.id = cand.id
  RETURNING n.id, n.stage, n.recipient_role, n.recipient_user_id, n.employee_id, n.detachment_id, n.channel, n.batch_key, n.attempts, n.claim_token, n.lineup;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_claim(int, text) IS
  'Claims up to p_limit due outbox rows (pending and due, or sending with an expired 15-minute lease), optionally only one batch: FOR UPDATE SKIP LOCKED, fresh claim_token, attempts + 1. Overlapping workers get disjoint rows; an expired lease on the third attempt fails with lease_expired. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_claim(int, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_claim(int, text) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_licence_notice_release(p_ids bigint[], p_tokens uuid[])
RETURNS int
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
DECLARE
  v_n int;
BEGIN
  IF p_ids IS NULL OR p_tokens IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) <> cardinality(p_tokens) OR cardinality(p_ids) > 500 THEN
    RETURN 0;
  END IF;
  -- the rows are locked first, in id order (blocking): the UPDATE below joins unnest() and used to lock in no order, which could form a lock cycle with the on-duty enqueue's ordered row locks
  PERFORM 1 FROM public.doc201_licence_notice_outbox n
   WHERE n.id = ANY (p_ids) AND n.state = 'sending'
   ORDER BY n.id
     FOR UPDATE;
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'pending', claim_token = NULL, claimed_at = NULL, attempts = GREATEST(n.attempts - 1, 0), updated_at = now()
    FROM unnest(p_ids, p_tokens) AS c(id, token)
   WHERE n.id = c.id AND n.state = 'sending' AND n.claim_token = c.token;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) IS
  'Gives claimed but unstarted rows back after a time budget: each id needs state sending + its claim token; it returns to pending, the claim''s attempt is refunded, the lease is cleared. Returns how many were released. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) TO service_role;
