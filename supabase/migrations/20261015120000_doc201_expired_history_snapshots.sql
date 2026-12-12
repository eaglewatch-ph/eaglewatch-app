-- 20261015120000_doc201_expired_history_snapshots.sql
--
-- Freeze the Expiring Files Overview "Expired documents - monthly history" so a
-- closed month stops changing.
--
-- WHY. doc201_expired_history (20260824150000, scoped by 20260825090000) rebuilt
-- EVERY past month from TODAY's data, and so drifted: Jan 2026 read ~3,709 on
-- 2026-08-25 and 3,588 on 2026-10-15 with no change to what was true in January.
-- Three causes, all fixed here:
--   1. it filtered guards by TODAY's status, so a guard who left since vanished
--      from every past month;
--   2. it ignored when a guard was employed, so a guard hired later was counted in
--      months before they joined;
--   3. it dropped pending-renewal docs (pending_renewal_id IS NOT NULL) from every
--      month, closed ones included - a doc awaiting verification WAS expired then.
--
-- THE THREE MONTH KINDS (the history functions below pick per month):
--   frozen        a closed month with a marker row in doc201_expired_history_months:
--                 its counts are read from doc201_expired_history_snapshots and never
--                 recomputed. Written by doc201_freeze_expired_history() (nightly).
--   closed, not   a closed month nobody has frozen yet (the nightly job has not run
--   yet frozen    since it ended): computed by doc201_expired_counts_asof() at the
--                 month-end cutoff - membership from the employment episodes (so a
--                 rehire counts in the months of the earlier stint), pending docs counted.
--   current       the month containing p_today: EXACTLY the live logic at cutoff
--                 p_today (expiry_date < p_today, pending_renewal_id IS NULL, today's
--                 status, LESC security_license pending guard) so it still matches
--                 the live Expired card / doc201_expired_by_detachment on the same
--                 page. Pending docs are excluded here on purpose: the card does.
--
-- RECONSTRUCTION (unchanged in spirit from 20260824150000, generalised): the
-- records table is current-state only, so a doc expired at month M but renewed
-- since has left it. A record also counts as expired at cutoff C when ANY renewal
-- event (kind='renewed') for that guard+type proves it: old_expiry < C (the prior
-- doc had lapsed by C) AND the renewal's inferred issue date
-- (new_expiry - default_validity_months) >= C (the renewed doc did not exist yet).
-- The old code only looked at the LATEST renewal, so a doc renewed twice was
-- missed for the earlier lapse. Renewals before the event ledger began
-- (2026-07-20) are invisible: months before Jul 2026 remain floors/estimates.
--
-- The migration does NOT freeze anything itself: seeded test data must never get
-- frozen as empty months. Prod's first nightly run freezes Jan..the last closed month
-- (method 'catch-up'; later months are 'month-end' when frozen in the first 3 days).
--
-- Policy: both new tables are readable by the audience that reads
-- employee_document_records through its role branch (active admin-tier or
-- supervisor; the per-guard "own row" branch of edr_read has no meaning for
-- company-wide counts). No write policies: only the SECURITY DEFINER freeze writes.

-- ---------------------------------------------------------------------------
-- (a) month marker
-- ---------------------------------------------------------------------------
CREATE TABLE public.doc201_expired_history_months (
  month     date        PRIMARY KEY CHECK (month = date_trunc('month', month)::date),
  frozen_at timestamptz NOT NULL DEFAULT now(),
  method    text        NOT NULL CHECK (method IN ('month-end', 'catch-up'))
);

COMMENT ON TABLE public.doc201_expired_history_months IS
  'A month is frozen iff it has a row here; its counts live in doc201_expired_history_snapshots. method month-end = frozen within 3 days of the month closing, catch-up = frozen later (reconstructed). Written only by doc201_freeze_expired_history().';

-- ---------------------------------------------------------------------------
-- (b) frozen counts
-- ---------------------------------------------------------------------------
-- detachment_id has no FK on purpose: history must survive a detachment delete.
-- NULL = guard with no detachment. Only non-zero counts are stored (absence = 0).
CREATE TABLE public.doc201_expired_history_snapshots (
  month         date    NOT NULL REFERENCES public.doc201_expired_history_months(month) ON DELETE CASCADE,
  detachment_id uuid,
  doc_key       text    NOT NULL,
  expired_count integer NOT NULL CHECK (expired_count >= 0)
);

CREATE UNIQUE INDEX doc201_expired_history_snapshots_uq
  ON public.doc201_expired_history_snapshots
  (month, doc_key, coalesce(detachment_id, '00000000-0000-0000-0000-000000000000'::uuid));

COMMENT ON TABLE public.doc201_expired_history_snapshots IS
  'Frozen month-end expired-document counts per (month, detachment, doc type). Only non-zero counts are stored. No FK on detachment_id so history survives a detachment delete.';

-- ---------------------------------------------------------------------------
-- (c) RLS + grants: read-only for the edr_read role-branch audience
-- ---------------------------------------------------------------------------
ALTER TABLE public.doc201_expired_history_months    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.doc201_expired_history_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY doc201_expired_history_months_read ON public.doc201_expired_history_months
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      (SELECT public.is_admin_tier())
      OR (SELECT EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['supervisor'::text]))
    )
  );

CREATE POLICY doc201_expired_history_snapshots_read ON public.doc201_expired_history_snapshots
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      (SELECT public.is_admin_tier())
      OR (SELECT EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['supervisor'::text]))
    )
  );

REVOKE ALL ON public.doc201_expired_history_months    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.doc201_expired_history_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.doc201_expired_history_months    TO authenticated;
GRANT SELECT ON public.doc201_expired_history_snapshots TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_expired_history_months    TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_expired_history_snapshots TO service_role;

-- ---------------------------------------------------------------------------
-- (d) as-of reconstruction
-- ---------------------------------------------------------------------------
-- Output column is det_id, not detachment_id: a RETURNS TABLE output parameter
-- named detachment_id would be in scope in the body and make every inner
-- e.detachment_id ambiguous (same reason as 20260825090000).
--
-- WHO COUNTS at cutoff C (C = first day of the next month; "employed at month-end" =
-- employed on D = C - 1). Membership comes from employee_employment_episodes, the same
-- as-of rule as get_experience_snapshot / get_experience_stock_series (20260824180000),
-- evaluated at D: a statistic goes by the movement's EFFECTIVE date, not the instant it
-- was encoded (owner ruling 2026-09-04, 20260904110000), and a rehired guard has one
-- episode per stint so they count in the months of every stint.
--   open episode (exit_reason IS NULL)  start_date NULL or <= D
--   closed episode                      start_date <= D AND end_date >= D, so a guard whose
--                                       last day is D still counts at month-end (the stock
--                                       series convention); exit effective D-1 does not.
--   closed, start_date NULL             the bulk import never knew the start (like an open
--                                       NULL-start episode, taken as employed from the
--                                       beginning): counts while end_date >= D with a REAL
--                                       exit date. NULL start + NULL end (legacy_array
--                                       prior-code markers) and undated exits do not match.
--   backout episodes never count (the person never started).
-- Boundary: the stock series compares at as_of = D inclusive; here that is
-- start_date < C and end_date >= C - 1, spelled out in the CTE below.
-- The employees_status_audit as-of check (new_status of the latest audit row before C;
-- else old_status of the earliest row at/after C; else today's status) survives ONLY as
-- the fallback for guards the episodes cannot answer for:
--   (1) no episode row at all (employees.start_date must be before C), and
--   (2) an UNDATED exit - a closed episode whose exit date is unknown: the bulk-import
--       placeholder end_date (is_undated_exit) or no end_date at all (legacy / manual
--       exits). The episode cannot say when they left, so one started on/before D defers
--       to the audit status. (Both are what the stock series treats as "not a member".)
-- SECURITY INVOKER: the audit table is admin-only, so a caller that cannot read it falls
-- back to today's status in the fallback (the nightly freeze runs as definer and always
-- sees it).
CREATE OR REPLACE FUNCTION public.doc201_expired_counts_asof(
  p_cutoff date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(det_id uuid, doc_key text, expired_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH c AS (
    SELECT (p_cutoff::timestamp AT TIME ZONE 'Asia/Manila') AS ts,
           (p_cutoff - 1) AS last_day
  ),
  episode_members AS (
    SELECT ep.employee_id AS id
    FROM public.employee_employment_episodes ep
    CROSS JOIN c
    WHERE ep.exit_reason IS DISTINCT FROM 'backout'
      AND (
        (ep.exit_reason IS NULL
           AND (ep.start_date IS NULL OR ep.start_date <= c.last_day))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NOT NULL AND ep.start_date <= c.last_day
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
        OR (ep.exit_reason IS NOT NULL
              AND ep.start_date IS NULL
              AND ep.end_date IS NOT NULL AND ep.end_date >= c.last_day
              AND NOT public.is_undated_exit(ep.end_date, ep.source))
      )
  ),
  fallback_candidates AS (
    SELECT e.id
    FROM public.employees e
    CROSS JOIN c
    WHERE (NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes x WHERE x.employee_id = e.id)
           AND (e.start_date IS NULL OR e.start_date < p_cutoff))
       OR EXISTS (SELECT 1 FROM public.employee_employment_episodes u
                   WHERE u.employee_id = e.id
                     AND u.exit_reason IS DISTINCT FROM 'backout'
                     AND u.exit_reason IS NOT NULL
                     AND (u.end_date IS NULL OR public.is_undated_exit(u.end_date, u.source))
                     AND (u.start_date IS NULL OR u.start_date <= c.last_day))
  ),
  fallback_members AS (
    SELECT e.id
    FROM public.employees e
    JOIN fallback_candidates fc ON fc.id = e.id
    CROSS JOIN c
    WHERE COALESCE(
            (SELECT a.new_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at < c.ts
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1),
            (SELECT a.old_status
               FROM public.employees_status_audit a
              WHERE a.employee_id = e.id AND a.changed_at >= c.ts
              ORDER BY a.changed_at ASC, a.id ASC
              LIMIT 1),
            e.status
          ) NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
  ),
  scope AS (
    SELECT e.id, e.detachment_id, e.license_expiry_date
    FROM public.employees e
    WHERE (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND e.id IN (SELECT id FROM episode_members UNION SELECT id FROM fallback_members)
  ),
  doc_counts AS (
    SELECT s.detachment_id AS det, dt.key AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    JOIN public.employee_document_records r ON r.employee_id = s.id
    JOIN public.document_types dt ON dt.id = r.document_type_id
    WHERE r.expiry_date IS NOT NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND (
        r.expiry_date < p_cutoff
        OR EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = r.employee_id
            AND ev.document_type_id = r.document_type_id
            AND ev.kind = 'renewed'
            AND ev.old_expiry < p_cutoff
            AND ev.new_expiry IS NOT NULL
            AND (ev.new_expiry - make_interval(months => dt.default_validity_months))::date >= p_cutoff
        )
      )
    GROUP BY s.detachment_id, dt.key
  ),
  lesc_counts AS (
    SELECT s.detachment_id AS det, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM scope s
    WHERE s.license_expiry_date IS NOT NULL
      AND s.license_expiry_date < p_cutoff
    GROUP BY s.detachment_id
  )
  SELECT u.det AS det_id, u.doc_key, u.n AS expired_count
  FROM (SELECT * FROM doc_counts UNION ALL SELECT * FROM lesc_counts) u
$$;

COMMENT ON FUNCTION public.doc201_expired_counts_asof(date, uuid) IS
  'Documents expired at the start of p_cutoff (Asia/Manila), per current detachment and doc key. Guards counted = employed on p_cutoff - 1 per employee_employment_episodes (rehires count in each stint; effective dates, not encode time); employees_status_audit only for guards with no episode or an undated exit (bulk-import placeholder or no end date). Pending-renewal docs counted, any renewal event proves an expired-then-renewed doc. Used for closed months not yet frozen and by the nightly freeze.';

REVOKE ALL ON FUNCTION public.doc201_expired_counts_asof(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_expired_counts_asof(date, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- (e) the freeze
-- ---------------------------------------------------------------------------
-- Idempotent and append-only: a month that has a marker is never touched again.
-- The advisory lock stops two runs interleaving (the nightly job vs a manual run).
CREATE OR REPLACE FUNCTION public.doc201_freeze_expired_history(
  p_today date DEFAULT ((now() AT TIME ZONE 'Asia/Manila')::date)
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month   date;
  v_next    date;
  v_method  text;
  v_added   integer;
  v_frozen  integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));

  FOR v_month IN
    SELECT gs::date
    FROM generate_series(
           '2026-01-01'::timestamp,
           date_trunc('month', p_today::timestamp) - interval '1 month',
           interval '1 month') gs
    WHERE NOT EXISTS (
      SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = gs::date
    )
    ORDER BY 1
  LOOP
    v_next := (v_month + interval '1 month')::date;
    v_method := CASE WHEN p_today < v_next + 3 THEN 'month-end' ELSE 'catch-up' END;

    INSERT INTO public.doc201_expired_history_months (month, method)
    VALUES (v_month, v_method)
    ON CONFLICT (month) DO NOTHING;
    GET DIAGNOSTICS v_added = ROW_COUNT;
    CONTINUE WHEN v_added = 0;

    INSERT INTO public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count)
    SELECT v_month, a.det_id, a.doc_key, a.expired_count::integer
    FROM public.doc201_expired_counts_asof(v_next) a
    WHERE a.expired_count > 0;

    v_frozen := v_frozen + 1;
  END LOOP;

  RETURN v_frozen;
END
$$;

COMMENT ON FUNCTION public.doc201_freeze_expired_history(date) IS
  'Freezes every closed month from 2026-01 up to the month before p_today that has no marker row: writes the marker and the non-zero as-of counts. Idempotent, never rewrites a frozen month, returns the number of months frozen. Scheduled nightly as doc201-freeze-expired-history.';

REVOKE ALL ON FUNCTION public.doc201_freeze_expired_history(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_freeze_expired_history(date) TO service_role;

-- ---------------------------------------------------------------------------
-- (f) nightly schedule: 00:20 PHT = 16:20 UTC
-- ---------------------------------------------------------------------------
-- cron.schedule upserts by jobname; unschedule first like the sibling jobs so a
-- re-apply is idempotent. No-op where pg_cron is not installed (local / CI).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'doc201-freeze-expired-history') THEN
      PERFORM cron.unschedule('doc201-freeze-expired-history');
    END IF;
    PERFORM cron.schedule(
      'doc201-freeze-expired-history',
      '20 16 * * *',
      $cmd$ select public.doc201_freeze_expired_history() $cmd$
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- (g) the two history functions: same signatures, columns, ordering and grants
-- ---------------------------------------------------------------------------
-- Body = per month: frozen -> snapshots; closed + unfrozen -> as-of; current ->
-- today's live logic at cutoff p_today (see the header for why each).

CREATE OR REPLACE FUNCTION public.doc201_expired_history(
  p_start date,
  p_today date,
  p_detachment_id uuid DEFAULT NULL
)
RETURNS TABLE(month text, doc_key text, expired_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH months AS (
    SELECT gs::date AS m_start,
           (gs + interval '1 month')::date AS next_start,
           (gs::date = date_trunc('month', p_today::timestamp)::date) AS is_current
    FROM generate_series(
           date_trunc('month', p_start::timestamp),
           date_trunc('month', p_today::timestamp),
           interval '1 month') gs
  ),
  kinds AS (
    SELECT m.*,
           (NOT m.is_current
            AND EXISTS (SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = m.m_start)) AS is_frozen
    FROM months m
  ),
  frozen_counts AS (
    SELECT k.m_start, s.doc_key, SUM(s.expired_count)::bigint AS n
    FROM kinds k
    JOIN public.doc201_expired_history_snapshots s ON s.month = k.m_start
    WHERE k.is_frozen
      AND (p_detachment_id IS NULL OR s.detachment_id = p_detachment_id)
    GROUP BY k.m_start, s.doc_key
  ),
  open_months AS (
    SELECT k.m_start, k.next_start FROM kinds k WHERE NOT k.is_current AND NOT k.is_frozen
  ),
  asof_counts AS (
    SELECT om.m_start, a.doc_key, SUM(a.expired_count)::bigint AS n
    FROM open_months om
    CROSS JOIN LATERAL public.doc201_expired_counts_asof(om.next_start, p_detachment_id) a
    GROUP BY om.m_start, a.doc_key
  ),
  current_month AS (
    SELECT k.m_start FROM kinds k WHERE k.is_current
  ),
  current_docs AS (
    SELECT cm.m_start, dt.key AS doc_key, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
    GROUP BY cm.m_start, dt.key
  ),
  current_lesc AS (
    SELECT cm.m_start, 'lesc'::text AS doc_key, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (p_detachment_id IS NULL OR e.detachment_id = p_detachment_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY cm.m_start
  )
  SELECT to_char(u.m_start, 'YYYY-MM') AS month, u.doc_key, u.n AS expired_count
  FROM (
    SELECT * FROM frozen_counts
    UNION ALL SELECT * FROM asof_counts
    UNION ALL SELECT * FROM current_docs
    UNION ALL SELECT * FROM current_lesc
  ) u
  ORDER BY 1, 2
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_history(date, date, uuid) TO authenticated, service_role;

-- By-detachment totals for the doc201-backlog-rising rule. Same three month kinds.
-- Detachment-less guards are dropped (the rule flags a SITE), as before.
CREATE OR REPLACE FUNCTION public.doc201_expired_history_by_detachment(
  p_start date,
  p_today date
)
RETURNS TABLE(det_id uuid, month text, expired_count bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH months AS (
    SELECT gs::date AS m_start,
           (gs + interval '1 month')::date AS next_start,
           (gs::date = date_trunc('month', p_today::timestamp)::date) AS is_current
    FROM generate_series(
           date_trunc('month', p_start::timestamp),
           date_trunc('month', p_today::timestamp),
           interval '1 month') gs
  ),
  kinds AS (
    SELECT m.*,
           (NOT m.is_current
            AND EXISTS (SELECT 1 FROM public.doc201_expired_history_months fm WHERE fm.month = m.m_start)) AS is_frozen
    FROM months m
  ),
  frozen_counts AS (
    SELECT k.m_start, s.detachment_id AS det, SUM(s.expired_count)::bigint AS n
    FROM kinds k
    JOIN public.doc201_expired_history_snapshots s ON s.month = k.m_start
    WHERE k.is_frozen
      AND s.detachment_id IS NOT NULL
    GROUP BY k.m_start, s.detachment_id
  ),
  open_months AS (
    SELECT k.m_start, k.next_start FROM kinds k WHERE NOT k.is_current AND NOT k.is_frozen
  ),
  asof_counts AS (
    SELECT om.m_start, a.det_id AS det, SUM(a.expired_count)::bigint AS n
    FROM open_months om
    CROSS JOIN LATERAL public.doc201_expired_counts_asof(om.next_start, NULL) a
    WHERE a.det_id IS NOT NULL
    GROUP BY om.m_start, a.det_id
  ),
  current_month AS (
    SELECT k.m_start FROM kinds k WHERE k.is_current
  ),
  current_docs AS (
    SELECT cm.m_start, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND e.detachment_id IS NOT NULL
    GROUP BY cm.m_start, e.detachment_id
  ),
  current_lesc AS (
    SELECT cm.m_start, e.detachment_id AS det, COUNT(*)::bigint AS n
    FROM current_month cm
    CROSS JOIN public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.detachment_id IS NOT NULL
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
    GROUP BY cm.m_start, e.detachment_id
  )
  SELECT u.det AS det_id,
         to_char(u.m_start, 'YYYY-MM') AS month,
         SUM(u.n)::bigint AS expired_count
  FROM (
    SELECT * FROM frozen_counts
    UNION ALL SELECT * FROM asof_counts
    UNION ALL SELECT * FROM current_docs
    UNION ALL SELECT * FROM current_lesc
  ) u
  GROUP BY u.det, u.m_start
  ORDER BY 1, 2
$$;

GRANT EXECUTE ON FUNCTION public.doc201_expired_history_by_detachment(date, date) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Postcondition: the new objects are locked down as designed.
-- ---------------------------------------------------------------------------
-- replay-ok: catalog assertions only (has_*_privilege on objects this migration just
--            created, and the cron.job row it just scheduled). Nothing reads a data
--            table, so the block holds on an empty database.
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  t text;
BEGIN
  IF has_function_privilege('anon', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_freeze_expired_history(date)', 'EXECUTE') THEN
    problems := problems || 'freeze function is executable by anon/authenticated';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.doc201_freeze_expired_history(date)', 'EXECUTE') THEN
    problems := problems || 'freeze function is not executable by service_role';
  END IF;
  IF has_function_privilege('anon', 'public.doc201_expired_counts_asof(date, uuid)', 'EXECUTE') THEN
    problems := problems || 'as-of function is executable by anon';
  END IF;
  FOREACH t IN ARRAY ARRAY['doc201_expired_history_months', 'doc201_expired_history_snapshots'] LOOP
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('anon', 'public.' || t, 'SELECT') THEN
      problems := problems || format('%s is reachable by anon', t);
    END IF;
    IF has_table_privilege('authenticated', 'public.' || t, 'INSERT')
       OR has_table_privilege('authenticated', 'public.' || t, 'UPDATE')
       OR has_table_privilege('authenticated', 'public.' || t, 'DELETE')
       OR has_table_privilege('authenticated', 'public.' || t, 'TRUNCATE') THEN
      problems := problems || format('%s is writable by authenticated', t);
    END IF;
    IF NOT has_table_privilege('authenticated', 'public.' || t, 'SELECT') THEN
      problems := problems || format('%s is not readable by authenticated (RLS-gated)', t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF NOT EXISTS (SELECT 1 FROM cron.job
                   WHERE jobname = 'doc201-freeze-expired-history' AND schedule = '20 16 * * *') THEN
      problems := problems || 'doc201-freeze-expired-history cron job missing or mis-scheduled';
    END IF;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20261015120000: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
