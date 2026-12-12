-- Bug ③ Option-2, stage 1 of 3: backfill employee_employment_episodes so that
-- for EVERY terminal employee still carrying employees.detachment_id, the
-- pinned "latest closed episode" lookup resolves to that same detachment.
-- After this, episodes are a complete last-detachment source and
-- employees.detachment_id can be safely nulled (stage 3, applied manually).
--
-- Verified counts 2026-06-10: 8,643 terminal-with-det employees;
-- 7,931 already consistent; 549 episode-det differs (owner: "match history
-- to today" — overwrite, snapshot old value); 155 latest closed episode has
-- NULL det (set it); 8 have no episodes at all (insert a closed one).
-- CI-safe: on an empty DB every statement is a no-op and the assertion passes.

-- 1. Backup tables — service_role only, never exposed via PostgREST.
CREATE TABLE IF NOT EXISTS public._backup_terminal_det_cleanup_employees (
  employee_id   uuid PRIMARY KEY,
  detachment_id uuid NOT NULL,
  status        text NOT NULL,
  snapshot_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public._backup_terminal_det_cleanup_episodes (
  episode_id        uuid PRIMARY KEY,
  employee_id       uuid NOT NULL,
  old_detachment_id uuid,           -- NULL for the 155
  new_detachment_id uuid NOT NULL,
  snapshot_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public._backup_terminal_det_cleanup_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public._backup_terminal_det_cleanup_episodes  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public._backup_terminal_det_cleanup_employees FROM anon, authenticated;
REVOKE ALL ON public._backup_terminal_det_cleanup_episodes  FROM anon, authenticated;
GRANT ALL ON public._backup_terminal_det_cleanup_employees TO service_role;
GRANT ALL ON public._backup_terminal_det_cleanup_episodes  TO service_role;

-- 2. Indexes supporting the pinned latest-closed-episode lookup (per-employee
--    LATERAL probe) and the reverse by-detachment lookup (roster RPC).
CREATE INDEX IF NOT EXISTS episodes_latest_closed_per_employee
  ON public.employee_employment_episodes
     (employee_id, end_date DESC NULLS LAST, start_date DESC NULLS LAST, created_at DESC)
  WHERE exit_reason IS NOT NULL;
CREATE INDEX IF NOT EXISTS episodes_closed_by_detachment
  ON public.employee_employment_episodes (detachment_id)
  WHERE exit_reason IS NOT NULL AND detachment_id IS NOT NULL;

-- 3. Snapshot every terminal employee that still carries a detachment_id.
INSERT INTO public._backup_terminal_det_cleanup_employees (employee_id, detachment_id, status)
SELECT id, detachment_id, status
FROM public.employees
WHERE status IN ('dismissed','backout','resigned','awol_permanent','deceased')
  AND detachment_id IS NOT NULL
ON CONFLICT (employee_id) DO NOTHING;

-- 4. Fix the 549 + 155: pick the target episode per employee (the latest
--    closed WITH a det if one exists — that's what the read primitive sees —
--    else the latest closed overall), snapshot its old det, set the new det.
WITH terminal AS (
  SELECT id, detachment_id
  FROM public.employees
  WHERE status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND detachment_id IS NOT NULL
),
primitive AS (
  SELECT DISTINCT ON (ep.employee_id) ep.employee_id, ep.detachment_id
  FROM public.employee_employment_episodes ep
  JOIN terminal t ON t.id = ep.employee_id
  WHERE ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
  ORDER BY ep.employee_id, ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
),
needs_fix AS (
  SELECT t.id, t.detachment_id
  FROM terminal t
  LEFT JOIN primitive p ON p.employee_id = t.id
  WHERE p.detachment_id IS DISTINCT FROM t.detachment_id
),
target_episode AS (
  SELECT DISTINCT ON (ep.employee_id)
         ep.id AS episode_id, ep.employee_id,
         ep.detachment_id AS old_det, nf.detachment_id AS new_det
  FROM public.employee_employment_episodes ep
  JOIN needs_fix nf ON nf.id = ep.employee_id
  WHERE ep.exit_reason IS NOT NULL
  ORDER BY ep.employee_id,
           (ep.detachment_id IS NOT NULL) DESC,
           ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
),
snap AS (
  INSERT INTO public._backup_terminal_det_cleanup_episodes
    (episode_id, employee_id, old_detachment_id, new_detachment_id)
  SELECT episode_id, employee_id, old_det, new_det FROM target_episode
  ON CONFLICT (episode_id) DO NOTHING
  RETURNING episode_id
)
UPDATE public.employee_employment_episodes ep
SET detachment_id = te.new_det
FROM target_episode te
WHERE ep.id = te.episode_id;

-- 5. Fix the 8 with no episode rows: insert a CLOSED episode (must be closed —
--    episodes_one_open_per_employee is UNIQUE(employee_id) WHERE exit_reason IS NULL).
--    end_date respects the episodes_dates_sane CHECK.
INSERT INTO public.employee_employment_episodes
  (employee_id, guard_code, start_date, end_date, exit_reason, detachment_id, "position", source, notes)
SELECT e.id, e.guard_code, e.start_date,
       CASE WHEN e.end_date IS NOT NULL AND (e.start_date IS NULL OR e.end_date >= e.start_date)
            THEN e.end_date ELSE NULL END,
       e.status, e.detachment_id, e."position", 'manual',
       'Backfilled by 20260610170000_terminal_det_backfill (Bug 3 Option-2): no episode rows existed; detachment preserved from employees.detachment_id before null-out.'
FROM public.employees e
WHERE e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
  AND e.detachment_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes ep WHERE ep.employee_id = e.id);

-- 6. Self-verify: after backfill, the pinned lookup must resolve to
--    employees.detachment_id for EVERY terminal-with-det employee.
--    (0 rows on an empty CI DB → passes.)
DO $$
DECLARE v_mismatch int;
BEGIN
  SELECT count(*) INTO v_mismatch
  FROM public.employees e
  WHERE e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND e.detachment_id IS NOT NULL
    AND e.detachment_id IS DISTINCT FROM (
      SELECT ep.detachment_id
      FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = e.id
        AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
      ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
      LIMIT 1);
  IF v_mismatch > 0 THEN
    RAISE EXCEPTION 'terminal_det_backfill: % terminal employees still mismatch the latest-closed-episode detachment', v_mismatch;
  END IF;
END $$;
