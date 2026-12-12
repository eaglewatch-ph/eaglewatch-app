-- 20260709170000_close_stale_leave_returns_rpc.sql
--
-- close_stale_leave_returns(p_dry_run): for every guard whose stored
-- employees.status is 'on_duty' but who still has an OPEN overdue leave in
-- v_overdue_movements (leave lapsed, no closing movement), file the closing
-- Assignment-Order return the owner would file by hand: movement_type
-- 'assignment_order', review_status 'deployed', effective_date = latest
-- expected_return. One row per guard — the view's NOT-EXISTS recognises a
-- later deployed AO as closing ALL of that guard's open overdue leaves
-- (see 20260610160000_overdue_view_recognize_deployed_ao_returns.sql).
--
-- Why: the biweekly roster reseed (_reseed_employees_run) writes
-- employees.status directly and cannot touch the movement ledger, so guards
-- who returned from leave keep an open overdue movement and the supervisor
-- roster's safety net demotes them to "AWOL (Unverified)" — undercounting
-- On Duty (Eton Centris 2026-07-09: stored 153, displayed 150). Spec:
-- docs/superpowers/specs/2026-07-09-stale-leave-autoclose-design.md.
--
-- This is a sanctioned SQL-level guard_movement_reports write (normally all
-- writes go through submitMovement — CLAUDE.md invariant #10), following the
-- apply_awol_unverified system-actor precedent (20260606210400). The
-- guard_movement_audit row is captured by trg_guard_movement_audit
-- automatically (changed_by NULL = system write) — do NOT hand-write it.
--
-- Never touches employees.status (already correct). Never closes leaves whose
-- window still covers today (not in the view by definition). Guards in other
-- on-duty-counted states (borrowed / issued_assignment_order) are reported as
-- needs_review, never auto-closed. Idempotent: a second run finds 0 candidates.

CREATE OR REPLACE FUNCTION public.close_stale_leave_returns(p_dry_run boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_system_actor uuid := '00000000-0000-0000-0000-0000000005a5';
  v_closed  jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
  rec        record;
  v_emp      record;
  v_det_name text;
  v_leaves   text;
  v_new_id   uuid;
BEGIN
  FOR rec IN
    SELECT o.guard_id,
           max(o.expected_return)            AS latest_due_back,
           array_agg(DISTINCT o.movement_type) AS leave_types,
           count(*)                          AS open_count
    FROM public.v_overdue_movements o
    WHERE o.guard_id IS NOT NULL
    GROUP BY o.guard_id
    ORDER BY max(o.expected_return)
  LOOP
    -- Fresh snapshot under the row lock (TOCTOU guard — apply_awol_unverified pattern).
    SELECT id, full_name, status, detachment_id INTO v_emp
      FROM employees WHERE id = rec.guard_id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;

    -- Human-readable leave list: 'On Sick Leave, On Vacation Leave'
    SELECT string_agg(initcap(replace(t, '_', ' ')), ', ')
      INTO v_leaves FROM unnest(rec.leave_types) AS t;

    SELECT name INTO v_det_name FROM detachments WHERE id = v_emp.detachment_id;

    IF v_emp.status <> 'on_duty' THEN
      -- Other on-duty-counted states are anomalies too, but their lifecycles are
      -- owned elsewhere (Borrowed tab / arrival flow) — report, never auto-close.
      IF v_emp.status IN ('borrowed', 'issued_assignment_order') THEN
        v_skipped := v_skipped || jsonb_build_object(
          'guard_id', rec.guard_id, 'name', v_emp.full_name,
          'status', v_emp.status, 'detachment', v_det_name,
          'leave_types', to_jsonb(rec.leave_types), 'due_back', rec.latest_due_back);
      END IF;
      -- Anything else (genuinely out) is the view working as intended — not reported.
      CONTINUE;
    END IF;

    IF NOT p_dry_run THEN
      INSERT INTO guard_movement_reports (
        guard_id, movement_type, review_status, applied_to_status,
        effective_date, submitted_by, reviewer_id, reviewed_at,
        detachment_id, prior_status, prior_detachment_id, notes
      ) VALUES (
        rec.guard_id, 'assignment_order', 'deployed', true,
        rec.latest_due_back, v_system_actor, v_system_actor, now(),
        v_emp.detachment_id, v_emp.status, v_emp.detachment_id,
        'Auto-filed: closes overdue ' || v_leaves
          || ' (due back ' || rec.latest_due_back
          || ') - guard back on duty per roster import'
      ) RETURNING id INTO v_new_id;
    END IF;

    v_closed := v_closed || jsonb_build_object(
      'guard_id', rec.guard_id, 'name', v_emp.full_name,
      'detachment', v_det_name,
      'leave_types', to_jsonb(rec.leave_types),
      'open_leaves', rec.open_count,
      'due_back', rec.latest_due_back,
      'effective_date', rec.latest_due_back,
      'movement_id', v_new_id);
  END LOOP;

  RETURN jsonb_build_object(
    'dry_run', p_dry_run,
    'closed_count', jsonb_array_length(v_closed),
    'skipped_needs_review_count', jsonb_array_length(v_skipped),
    'closed', v_closed,
    'skipped_needs_review', v_skipped);
END $$;

-- Operator tool: service-role only (apply_awol_unverified pattern) — never
-- callable from the browser.
REVOKE ALL ON FUNCTION public.close_stale_leave_returns(boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_stale_leave_returns(boolean) TO service_role;
