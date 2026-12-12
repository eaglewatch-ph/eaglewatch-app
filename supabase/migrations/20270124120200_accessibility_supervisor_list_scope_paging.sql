-- F6 supervisor address list: the list now honours the detachment the supervisor picked in the portal (#3204) and pages in SQL (#3205).
-- Adds a SIX-argument accessibility_address_supervisor_list with NO defaults, so the live three-argument version (still called by the code deployed before this
-- ships) can never become ambiguous in PostgREST; the next migration (apply-after-deploy) drops the three-argument one once the new code is live.
--   * p_detachments: NULL = no narrowing (today's behaviour); otherwise only guards whose CURRENT employees.detachment_id is in the array (an empty array = no rows, count 0).
--     It narrows waiting, recent and count alike and only NARROWS: the scope verdict (_aac_check_scope / _aac_employee_can_check) still decides every row.
--     With a detachment pick, a recent row matches only while the guard is still in scope (unfiltered, out-of-scope history stays, redacted).
--   * p_limit / p_offset: as accessibility_address_hr_list (the API returns at most 1,000 rows per call): the ordered list is cut BEFORE the per-row work and
--     every row carries total_count = the size of the whole (narrowed) view and scope_fingerprint = an order-independent hash of WHICH reports it holds and
--     whether each is in scope now (so a report that leaves while another joins, or a scope change, between two pages, total unchanged, is still seen by the reader). p_limit NULL = all; an offset past the end returns no rows. The count view ignores paging.
--     A final report_id tiebreak keeps pages stable.

-- SUPERVISOR LIST. p_view: waiting (the newest waiting check of each guard the checker can check now) | recent (checks THIS checker decided that still have an
-- OPEN case, any age, or were decided in the last 15 days; address columns only while the guard is still in scope, else NULL and in_scope false) | count
-- (ONE row: waiting_count, the Home card). The checker is the actor (an active non-admin supervisor, full _aac_check_scope per guard) or, when the actor is an
-- active admin, the EMPLOYEE p_preview_employee (_aac_employee_can_check; rows are read-only, can_act false). While live_since is NULL every view answers
-- one 'not_live' row and no address leaves. code: ok | not_allowed | not_live | bad_view.
-- Columns: report_id = the check's id (its report); case_* = the newest case of THAT check; case_open = the guard has an open case now (confirm / flag are
-- refused then); restore_* = the address a flag would put back (chain_before); restore_never_checked = no supervisor ever confirmed it; is_overdue = the
-- 7-day rule; can_act = the actor may decide this row now (never in preview, never out of scope; on `waiting` not while a case is open; on `recent` only a flagged check whose case is still open (withdraw) or a confirmed check that is still the guard's newest with no case open (flag again)).
CREATE OR REPLACE FUNCTION public.accessibility_address_supervisor_list(p_actor uuid, p_view text, p_preview_employee uuid, p_detachments uuid[], p_limit integer, p_offset integer)
RETURNS TABLE (
  code text, live_since timestamptz, waiting_count integer, total_count integer, scope_fingerprint bigint,
  report_id uuid, employee_id uuid, guard_code text, guard_name text, detachment_id uuid, detachment_name text,
  seq bigint, submitted_at timestamptz, check_status text, decision_version integer, decided_at timestamptz, how_checked text, flag_reason text,
  case_id uuid, case_status text, restore_outcome text, case_open boolean, is_overdue boolean, in_scope boolean, can_act boolean,
  before_street text, before_barangay text, before_city text, sent_street text, sent_barangay text, sent_city text,
  current_street text, current_barangay text, current_city text, restore_street text, restore_barangay text, restore_city text, restore_never_checked boolean,
  shared_count integer, detachment_address_1 text, detachment_address_2 text, detachment_city text,
  clearance_kind text, clearance text, clearance_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
#variable_conflict use_column
DECLARE
  v_live    timestamptz;
  v_checker uuid;
  v_preview boolean := false;
  v_now     timestamptz := now();
BEGIN
  IF p_view IS NULL OR p_view NOT IN ('waiting', 'recent', 'count') THEN
    code := 'bad_view'; RETURN NEXT; RETURN;
  END IF;
  IF public._aac_actor_is_admin(p_actor) THEN
    IF p_preview_employee IS NULL THEN
      code := 'not_allowed'; RETURN NEXT; RETURN;
    END IF;
    v_preview := true;
    v_checker := p_preview_employee;
  ELSIF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor AND p.status = 'active' AND 'supervisor' = ANY (COALESCE(p.roles, '{}'::text[]))) THEN
    v_checker := public._aac_actor_employee(p_actor);
  ELSE
    code := 'not_allowed'; RETURN NEXT; RETURN;
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s LIMIT 1;
  IF v_live IS NULL THEN
    code := 'not_live'; RETURN NEXT; RETURN;
  END IF;

  IF p_view = 'count' THEN
    code := 'ok'; live_since := v_live;
    SELECT count(*)::integer INTO waiting_count
      FROM public._aac_waiting_ids(p_actor, v_checker, v_preview) w
      JOIN public.accessibility_address_checks c ON c.report_id = w.report_id
      JOIN public.employees g ON g.id = c.employee_id
     WHERE p_detachments IS NULL OR g.detachment_id = ANY (p_detachments);
    RETURN NEXT; RETURN;
  END IF;

  RETURN QUERY
  WITH sel AS (
    SELECT w.report_id FROM public._aac_waiting_ids(p_actor, v_checker, v_preview) w WHERE p_view = 'waiting'
    UNION
    SELECT c.report_id FROM public.accessibility_address_checks c
     WHERE p_view = 'recent' AND v_checker IS NOT NULL AND c.decided_by_employee = v_checker AND c.status IN ('confirmed', 'flagged', 'hr_ruled')
       AND (c.decided_at >= v_now - interval '15 days'
            OR EXISTS (SELECT 1 FROM public.accessibility_address_cases k WHERE k.check_id = c.report_id AND k.status = 'open'))
  ),
  paged AS (
    SELECT s.report_id, sv.in_scope, (count(*) OVER ())::integer AS total,
           -- WHICH reports are in the list AND whether each is in scope now: a recent decision stays listed after its guard leaves scope (only the redaction flips)
           (sum(hashtext(s.report_id::text || ':' || sv.in_scope::text)::bigint) OVER ())::bigint AS fp
      FROM sel s
      JOIN public.accessibility_address_checks c ON c.report_id = s.report_id
      JOIN public.employees g ON g.id = c.employee_id
      -- the waiting view already passed the scope verdict inside _aac_waiting_ids (same predicate), so only a recent row needs the per-row lookup
      CROSS JOIN LATERAL (SELECT CASE WHEN p_view = 'waiting' THEN true
                                      WHEN v_preview THEN public._aac_employee_can_check(v_checker, c.employee_id)
                                      ELSE public._aac_check_scope(p_actor, c.employee_id) = 'ok' END AS in_scope) sv
     WHERE p_detachments IS NULL
        OR (g.detachment_id = ANY (p_detachments)
            -- a recent row matches a detachment pick only while the guard is still in scope, so the filter cannot reveal where a guard went
            AND (p_view = 'waiting'
                 OR CASE WHEN v_preview THEN public._aac_employee_can_check(v_checker, c.employee_id)
                         ELSE public._aac_check_scope(p_actor, c.employee_id) = 'ok' END))
     ORDER BY (CASE WHEN p_view = 'waiting' THEN c.submitted_at END) ASC NULLS LAST, c.decided_at DESC NULLS LAST, c.seq, c.report_id
     LIMIT (CASE WHEN p_limit IS NULL THEN NULL ELSE GREATEST(p_limit, 0) END) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT 'ok'::text, v_live, NULL::integer, sel.total, sel.fp,
         c.report_id, c.employee_id, e.guard_code, public._aac_name(c.employee_id, NULL), 
         CASE WHEN sel.in_scope THEN e.detachment_id END, CASE WHEN sel.in_scope THEN d.name END,
         c.seq, c.submitted_at, c.status, c.decision_version, c.decided_at, c.how_checked, c.flag_reason,
         kc.id, kc.status, kc.restore_outcome,
         EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open'),
         public._aac_overdue(c.submitted_at, v_live, v_now) AND c.status = 'waiting', sel.in_scope,
         (NOT v_preview) AND sel.in_scope
           AND CASE WHEN p_view = 'waiting' THEN NOT EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open')
                    -- recent: the writers' own rules. A flag can be withdrawn while this check's case is open; a confirmation can be flagged again while it is the
                    -- guard's newest check and no case is open
                    ELSE (c.status = 'flagged' AND kc.status = 'open')
                      OR (c.status = 'confirmed'
                          AND NOT EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open')
                          AND NOT EXISTS (SELECT 1 FROM public.accessibility_address_checks n WHERE n.employee_id = c.employee_id AND n.seq > c.seq AND n.status <> 'case_open'))
               END,
         CASE WHEN sel.in_scope THEN c.before_street END, CASE WHEN sel.in_scope THEN c.before_barangay END, CASE WHEN sel.in_scope THEN c.before_city END,
         CASE WHEN sel.in_scope THEN c.sent_street END, CASE WHEN sel.in_scope THEN c.sent_barangay END, CASE WHEN sel.in_scope THEN c.sent_city END,
         CASE WHEN sel.in_scope THEN e.street END, CASE WHEN sel.in_scope THEN e.barangay END, CASE WHEN sel.in_scope THEN e.city END,
         CASE WHEN sel.in_scope THEN c.chain_before_street END, CASE WHEN sel.in_scope THEN c.chain_before_barangay END, CASE WHEN sel.in_scope THEN c.chain_before_city END,
         NOT c.chain_before_confirmed,
         CASE WHEN sel.in_scope THEN public._aac_shared_count(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city) END,
         CASE WHEN sel.in_scope THEN d.address_1 END, CASE WHEN sel.in_scope THEN d.address_2 END, CASE WHEN sel.in_scope THEN d.city END,
         cl.kind, cl.result, cl.checked_at
    FROM paged sel
    JOIN public.accessibility_address_checks c ON c.report_id = sel.report_id
    JOIN public.employees e ON e.id = c.employee_id
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    LEFT JOIN LATERAL (SELECT k.id, k.status, k.restore_outcome FROM public.accessibility_address_cases k WHERE k.check_id = c.report_id
                        ORDER BY k.opened_at DESC, k.id LIMIT 1) kc ON true
    LEFT JOIN LATERAL (SELECT * FROM public._aac_clearance(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city)) cl ON sel.in_scope
   ORDER BY (CASE WHEN p_view = 'waiting' THEN c.submitted_at END) ASC NULLS LAST, c.decided_at DESC NULLS LAST, c.seq, c.report_id;
END
$fn$;

COMMENT ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid, uuid[], integer, integer) IS
  'F6: the supervisor''s address list (waiting | recent | count), address and current scope in ONE statement; admin preview by employee id is read-only; optionally narrowed to the guards currently in p_detachments (NULL = no narrowing) and paged in SQL (p_limit / p_offset, total_count and scope_fingerprint on every row). One non-ok row for not_allowed / not_live / bad_view. Never returns the private note. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid, uuid[], integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid, uuid[], integer, integer) TO service_role;
