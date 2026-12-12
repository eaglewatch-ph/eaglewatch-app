-- Expired security licence: duty block, migration C (the daily `expired_on_duty` notice stage). Plan: docs/superpowers/plans/2026-11-17-licence-duty-block.md
-- (rev 5.1), Task 7. Depends on migration A (licence_posting_verdict, licence_renewal_pending) and on 20261203100000_doc201_licence_notices.sql.
--
-- WHAT. A third stage 'expired_on_duty' of the licence-notice outbox: ONE notice per person, pool and PHT day to the supervisors of a posted person
-- (on_duty, borrowed, issued_assignment_order) whose licence is expired or has no date, or to HR when the person has no reachable supervisor
-- (the supervisor / HR audience only: no guard row, no lineup, never a manual Notify now). The weekly oversight 'expired' line-up skips those people
-- (the guard's own weekly expired notice still goes). A pending renewal suppresses both for 14 PHT days (licence_renewal_pending, O3).
-- Restated WHOLE from 20261203100000 (same SET / ACL / COMMENT): doc201_licence_notice_eligible, doc201_licence_notice_valid_members,
-- doc201_licence_notice_enqueue, doc201_licence_notice_deliver_in_app. New: doc201_licence_onduty_eligible. The member licence date becomes
-- nullable for the new stage; two registry rows (data only; lib/notifications/__fixtures__/registry-audience.json mirrors them).
-- ONE transaction. Section 0 raises, changing nothing, unless every restated function is exactly the body this migration was written against (or the
-- body this file writes: a re-run). A closing DO block re-checks the effect.
-- BACKOUT: DISABLE FIRST: UPDATE notification_registry SET enabled = false for the two doc201.licence_expired_on_duty* rows (the weekly line-up
-- then lists those people again). Keep the stage in the CHECKs and the nullable date (history).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_licence_notices$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('doc201_licence_notice_eligible', '99066e6863288f4e4880fa6474a942f3', 'fcc0e8afe70406fd3475232f786022d6'),
    ('doc201_licence_notice_valid_members', 'c5c4c0f3644138f9b174adfc17ee9ae3', '9bd5a186ed4cd9aeebf4cf0bcc5a1cdf'),
    ('doc201_licence_notice_enqueue', '7b3f4c340ae5490f40827a448e89170a', '2b045c774bc61101160c5cc81e913242'),
    ('doc201_licence_notice_deliver_in_app', '98edeaa6a8af571380de209a2b955462', 'cefacef1f15d325753c294c733089cdf')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'guard_licence_notices: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'guard_licence_notices: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_licence_notices$;

-- ---- 1. the third stage in the CHECKs; the member licence date is NULL for it (a person with no date on file) ----------------------------
ALTER TABLE public.doc201_licence_notice_outbox DROP CONSTRAINT IF EXISTS doc201_lcno_stage_chk;
ALTER TABLE public.doc201_licence_notice_outbox
  ADD CONSTRAINT doc201_lcno_stage_chk CHECK (stage IN ('expiring', 'expired', 'expired_on_duty'));
ALTER TABLE public.doc201_licence_notice_members DROP CONSTRAINT IF EXISTS doc201_lcnm_stage_chk;
ALTER TABLE public.doc201_licence_notice_members
  ADD CONSTRAINT doc201_lcnm_stage_chk CHECK (stage IN ('expiring', 'expired', 'expired_on_duty'));
ALTER TABLE public.doc201_licence_notice_members ALTER COLUMN licence_expiry_date DROP NOT NULL;
ALTER TABLE public.doc201_licence_notice_members DROP CONSTRAINT IF EXISTS doc201_lcnm_date_chk;
ALTER TABLE public.doc201_licence_notice_members
  ADD CONSTRAINT doc201_lcnm_date_chk CHECK (licence_expiry_date IS NOT NULL OR stage = 'expired_on_duty');

-- ---- 2. the on-duty population -------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_onduty_eligible(p_today date, p_employee_ids uuid[] DEFAULT NULL)
RETURNS TABLE (employee_id uuid, stage text, licence_expiry_date date, license_generation uuid, detachment_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.id, 'expired_on_duty'::text, e.license_expiry_date, e.license_generation, e.detachment_id
    FROM public.employees e
   WHERE p_today IS NOT NULL
     AND e.status IN ('on_duty', 'borrowed', 'issued_assignment_order')
     AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
     AND public.licence_posting_verdict(e.id, e.employee_type, e.is_placeholder, e.license_expiry_date, p_today) IN ('expired', 'missing')
$$;

COMMENT ON FUNCTION public.doc201_licence_onduty_eligible(date, uuid[]) IS 'People on a posted status (on_duty, borrowed, issued_assignment_order) whose licence_posting_verdict on the stored row is expired or missing on p_today (PHT): the population of the daily expired_on_duty notice. A renewal awaiting its check (14 PHT days) is not in it. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_onduty_eligible(date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_onduty_eligible(date, uuid[]) TO service_role;

-- ---- 3. eligible: the two pending arms are the 14-day helper (O3) ------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_eligible(p_today date, p_employee_ids uuid[] DEFAULT NULL)
RETURNS TABLE (employee_id uuid, stage text, licence_expiry_date date, license_generation uuid, detachment_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.id,
         CASE WHEN e.license_expiry_date < p_today THEN 'expired' ELSE 'expiring' END,
         e.license_expiry_date, e.license_generation, e.detachment_id
    FROM public.employees e
   WHERE p_today IS NOT NULL
     AND e.license_expiry_date IS NOT NULL
     AND e.license_expiry_date <= p_today + 30
     AND e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
     AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
     AND NOT public.licence_renewal_pending(e.id, p_today)
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) IS 'Guards a licence notice applies to on p_today (PHT): active, licence expired or expiring within 30 days (expires today = expiring), and no renewal in review (a pending security_license submission OR a record marker, for up to 14 PHT days: licence_renewal_pending). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) TO service_role;

-- ---- 4. valid_members: NULL-safe date match + the on-duty population ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_valid_members(p_outbox_id bigint, p_today date)
RETURNS TABLE (employee_id uuid, valid boolean, reason text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH o AS (
    SELECT * FROM public.doc201_licence_notice_outbox WHERE id = p_outbox_id
  ),
  d AS (SELECT COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date) AS today),
  m AS (
    SELECT x.* FROM public.doc201_licence_notice_members x WHERE x.outbox_id = p_outbox_id AND x.dropped_reason IS NULL
  ),
  el AS (
    SELECT e.* FROM public.doc201_licence_notice_eligible((SELECT today FROM d), (SELECT COALESCE(array_agg(m.employee_id), ARRAY[]::uuid[]) FROM m)) e
    UNION ALL
    SELECT od.* FROM public.doc201_licence_onduty_eligible((SELECT today FROM d), (SELECT COALESCE(array_agg(m.employee_id), ARRAY[]::uuid[]) FROM m)) od
  ),
  r AS (
    SELECT m.employee_id,
           (el.employee_id IS NOT NULL) AS elig,
           COALESCE(CASE o.recipient_role
             WHEN 'guard' THEN EXISTS (SELECT 1 FROM public.doc201_licence_guard_users(m.employee_id) gu WHERE gu.user_id = o.recipient_user_id)
             WHEN 'supervisor' THEN (SELECT pe.detachment_id IS NOT DISTINCT FROM o.detachment_id FROM public.employees pe WHERE pe.id = m.employee_id)
                                    AND EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(o.detachment_id) su WHERE su.user_id = o.recipient_user_id)
                                    AND NOT (o.recipient_user_id = ANY (public.doc201_licence_accounts(m.employee_id)))
             ELSE public.doc201_licence_pool_detachment(m.employee_id) IS NULL
                  AND (o.recipient_user_id IS NULL OR EXISTS (SELECT 1 FROM public.doc201_licence_hr_users() h WHERE h.user_id = o.recipient_user_id))
           END, false) AS routed
      FROM m
      CROSS JOIN o
      LEFT JOIN el ON el.employee_id = m.employee_id AND el.stage = m.stage AND el.licence_expiry_date IS NOT DISTINCT FROM m.licence_expiry_date
                  AND el.license_generation IS NOT DISTINCT FROM m.license_generation
  )
  SELECT r.employee_id,
         (r.elig AND r.routed),
         CASE WHEN NOT r.elig THEN 'ineligible' WHEN NOT r.routed THEN 'routing' END
    FROM r
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) IS 'Re-checks the participating members of an outbox row on the delivery day (NULL = the PHT date of the database clock): valid, or ineligible (renewal in review / licence not due / stage changed / no longer on duty with an expired or missing licence) or routing (transferred, supervisor changed, recipient not valid any more). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) TO service_role;

-- ---- 5. enqueue ---------------------------------------------------------------------------------------------------------------------------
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
      SELECT gd.*, 'oversight'::text, COALESCE(gd.pool_det::text, 'hr') FROM gd
    ),
    hist AS (
      -- the on-duty stage's key OMITS the licence date (one notice per person, pool and PHT day even when the date is edited the same day)
      SELECT m.employee_id, m.audience, m.stage,
             CASE WHEN m.stage = 'expired_on_duty' THEN NULL ELSE m.licence_expiry_date END AS licence_expiry_date,
             CASE WHEN m.audience = 'guard' THEN 'guard' WHEN o.recipient_role = 'hr' THEN 'hr' ELSE o.detachment_id::text END AS pool_key,
             bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL) AS held,
             bool_or(m.dropped_reason IS NULL AND (m.delivered_day IS NOT NULL OR o.state IN ('failed', 'suppressed'))) AS consumed,
             max(m.delivered_day) AS last_day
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
      SELECT c.*, COALESCE(h.held, false) AS held, COALESCE(h.consumed, false) AS consumed, h.last_day,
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
    picked AS (
      SELECT k.employee_id, k.stage, k.licence_expiry_date, k.license_generation, k.audience, k.pool_det, k.lineup_due AS lineup
        FROM keyed k
       WHERE NOT k.held
         AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.employee_id = k.employee_id)
         AND (v_manual
              OR (k.stage = 'expiring' AND NOT k.consumed)
              OR (k.stage = 'expired' AND (k.lineup_due OR k.last_day IS NULL OR k.last_day <= p_today - 7))
              -- the on-duty stage is daily: nothing held (a pending row blocks above) and nothing delivered for the key today
              OR (k.stage = 'expired_on_duty' AND (k.last_day IS NULL OR k.last_day < p_today)))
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
           (SELECT COALESCE(array_agg(r.employee_id), ARRAY[]::uuid[]) FROM recent r)
      INTO v_rows, v_members, v_hr_unreach, v_recent;
  END IF;

  IF v_manual THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', r.item ->> 'employee_id',
             'status', CASE
               WHEN r.item ->> 'status' <> 'ok' THEN r.item ->> 'status'
               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.batch_key = v_key AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'queued'
               WHEN (r.item ->> 'employee_id')::uuid = ANY (v_recent) THEN 'recently_sent'
               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'already_queued'
               ELSE 'no_recipient' END) ORDER BY r.ord), '[]'::jsonb)
      INTO v_results
      FROM jsonb_array_elements(v_results) WITH ORDINALITY AS r(item, ord);
  END IF;

  RETURN jsonb_build_object('rows', v_rows, 'members', v_members, 'dropped_members', v_dropped, 'suppressed_rows', v_supp,
                            'hr_unreachable', v_hr_unreach, 'results', CASE WHEN v_manual THEN v_results ELSE '[]'::jsonb END);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) IS
  'Judges eligibility, cadence (by PHT date; the daily expired_on_duty stage is once per person, pool and PHT day) and routing and writes the outbox rows + members of one batch, under one advisory lock. Cron: no actor / ids / key. Manual (Notify now): actor + 1..50 guard ids + a manual:<uuid> key, scope-checked per guard (defence in depth), bypasses the 7-day cadence but never a holding row or the 24 h rule (both judged in the insert statement''s own snapshot, so a delivery committing mid-call cannot slip a second notice through); returns per-guard results. First re-checks the unsent rows (dropping members that no longer qualify). Raises 22023 stale_today when p_today is older than the newest batch_day. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) TO service_role;

-- ---- 6. deliver_in_app: high priority for the new stage (the kind is 'doc201.licence_' || stage [|| '_no_supervisor']) -----------------
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_deliver_in_app(
  p_id         bigint,
  p_token      uuid,
  p_title      text,
  p_body       text,
  p_href       text,
  p_member_ids uuid[],
  p_today      date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_n       public.doc201_licence_notice_outbox%ROWTYPE;
  v_today   date := COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_valid   uuid[];
  v_given   uuid[];
  v_det     uuid;
  v_nid     uuid;
  v_kind    text;
  v_prio    text;
  v_payload jsonb;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument'); END IF;
  SELECT * INTO v_n FROM public.doc201_licence_notice_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  IF v_n.channel <> 'in_app' THEN RETURN jsonb_build_object('status', 'wrong_channel'); END IF;
  IF v_n.state = 'sent' THEN
    -- the worker that sent it asking again gets the same id; a reclaimed row's OLD worker (another token) is a no-op
    IF v_n.claim_token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;
    RETURN jsonb_build_object('status', 'already_sent', 'notification_id', v_n.notification_id);
  END IF;
  IF v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token THEN
    RETURN jsonb_build_object('status', 'stale_claim');   -- reclaimed by another worker, suppressed, or never claimed: a no-op
  END IF;
  IF p_title IS NULL OR btrim(p_title) = '' OR char_length(p_title) > 200 OR char_length(COALESCE(p_body, '')) > 2000
     OR (p_href IS NOT NULL AND (p_href !~ '^/[^/]' OR char_length(p_href) > 300)) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'title_body_or_href');
  END IF;

  -- the eligibility re-check, in the statement right before the inbox insert (see the header for the stated bound)
  UPDATE public.doc201_licence_notice_members m
     SET dropped_reason = vm.reason
    FROM public.doc201_licence_notice_valid_members(p_id, v_today) vm
   WHERE m.outbox_id = p_id AND m.employee_id = vm.employee_id AND NOT vm.valid;
  SELECT array_agg(m.employee_id ORDER BY m.employee_id) INTO v_valid
    FROM public.doc201_licence_notice_members m WHERE m.outbox_id = p_id AND m.dropped_reason IS NULL;
  IF v_valid IS NULL THEN
    UPDATE public.doc201_licence_notice_outbox SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'suppressed', 'reason', 'ineligible');
  END IF;
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_given FROM unnest(COALESCE(p_member_ids, ARRAY[]::uuid[])) x;
  IF v_given IS DISTINCT FROM v_valid THEN
    RETURN jsonb_build_object('status', 'members_changed');
  END IF;

  v_prio := CASE WHEN v_n.stage IN ('expired', 'expired_on_duty') THEN 'high' ELSE 'medium' END;
  v_payload := jsonb_build_object('title', p_title, 'body', COALESCE(p_body, ''), 'href', p_href, 'notice_id', v_n.id, 'stage', v_n.stage,
                                  'employee_ids', to_jsonb(v_valid), 'source', CASE WHEN v_n.batch_key LIKE 'manual:%' THEN 'manual' ELSE 'cron' END);
  IF v_n.recipient_role = 'guard' THEN
    SELECT e.detachment_id INTO v_det FROM public.employees e WHERE e.id = v_n.employee_id;
    INSERT INTO public.notifications (recipient_id, kind, related_guard_id, related_detachment_id, payload)
    VALUES (v_n.recipient_user_id, 'doc201.licence_' || v_n.stage, v_n.employee_id, v_det, v_payload)
    RETURNING id INTO v_nid;
  ELSIF v_n.recipient_role = 'supervisor' THEN
    INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload)
    VALUES (v_n.recipient_user_id, 'doc201.licence_' || v_n.stage, v_prio, v_n.detachment_id, p_title, COALESCE(p_body, ''),
            v_payload || jsonb_build_object('detachment_id', v_n.detachment_id))
    RETURNING id INTO v_nid;
  ELSE
    v_kind := 'doc201.licence_' || v_n.stage || '_no_supervisor';
    INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, payload)
    VALUES (v_kind, v_prio, p_title, COALESCE(p_body, ''), 'employees', CASE WHEN cardinality(v_valid) = 1 THEN v_valid[1] END, v_payload)
    RETURNING id INTO v_nid;
  END IF;

  UPDATE public.doc201_licence_notice_outbox
     SET state = 'sent', sent_at = now(), notification_id = v_nid, last_error_code = NULL, updated_at = now()
   WHERE id = p_id;
  UPDATE public.doc201_licence_notice_members SET delivered_at = now(), delivered_day = v_today WHERE outbox_id = p_id AND dropped_reason IS NULL;
  RETURN jsonb_build_object('status', 'sent', 'notification_id', v_nid);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) IS
  'Delivers an in-app licence notice in ONE transaction: needs state sending + the claim token (else stale_claim), re-checks every member on the delivery day (NULL p_today = the database PHT date), refuses with members_changed when the survivors differ from the members the text was worded for (the dropped ones are stamped), inserts the inbox row (notifications / supervisor_notifications / one admin_notifications) and stamps sent, notification_id and the survivors'' delivered_at / delivered_day. Already sent: returns the same notification_id. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) TO service_role;

-- ---- 7. registry (DATA ONLY; mandatory, route_via_registry false: the recipients are decided in SQL above) --------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('supervisor', 'doc201.licence_expired_on_duty', 'People on duty with an expired security licence',
   'Daily note to the detachment''s supervisors of the people on duty whose security licence has expired or has no date on file, until the licence is renewed or the person comes off duty.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], true, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-17'),
  ('admin', 'doc201.licence_expired_on_duty_no_supervisor', 'People on duty with an expired security licence',
   'Daily note to HR of the people on duty with no reachable supervisor whose security licence has expired or has no date on file.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], true,
   '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"},{"t":"owner"}]'::jsonb, false, '2026-11-17')
ON CONFLICT (source, key) DO NOTHING;

-- ---- 8. postcondition: raise (rolling everything back) if the effect is not what this file meant ---------------------------------------
DO $post_licence_notices$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('doc201_licence_notice_eligible', 'fcc0e8afe70406fd3475232f786022d6'),
    ('doc201_licence_notice_valid_members', '9bd5a186ed4cd9aeebf4cf0bcc5a1cdf'),
    ('doc201_licence_notice_enqueue', '2b045c774bc61101160c5cc81e913242'),
    ('doc201_licence_notice_deliver_in_app', 'cefacef1f15d325753c294c733089cdf')
  ) AS t(fname, new_md5)
  LOOP
    IF (SELECT max(md5(p.prosrc)) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname) IS DISTINCT FROM r.new_md5 THEN
      RAISE EXCEPTION 'post_licence_notices: % does not carry the new body', r.fname;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doc201_lcno_stage_chk' AND conrelid = 'public.doc201_licence_notice_outbox'::regclass
                  AND pg_get_constraintdef(oid) LIKE '%expired_on_duty%')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doc201_lcnm_stage_chk' AND conrelid = 'public.doc201_licence_notice_members'::regclass
                     AND pg_get_constraintdef(oid) LIKE '%expired_on_duty%') THEN
    RAISE EXCEPTION 'post_licence_notices: the stage CHECKs do not list expired_on_duty';
  END IF;
  IF (SELECT count(*) FROM public.notification_registry WHERE key IN ('doc201.licence_expired_on_duty', 'doc201.licence_expired_on_duty_no_supervisor')) <> 2 THEN
    RAISE EXCEPTION 'post_licence_notices: the two registry rows are missing';
  END IF;
  IF has_function_privilege('authenticated', 'public.doc201_licence_onduty_eligible(date, uuid[])', 'EXECUTE')
     OR has_function_privilege('anon', 'public.doc201_licence_onduty_eligible(date, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'post_licence_notices: doc201_licence_onduty_eligible is executable by a session role';
  END IF;
END
$post_licence_notices$;
