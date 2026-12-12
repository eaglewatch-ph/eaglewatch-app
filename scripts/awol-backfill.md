# AWOL (Unverified) backfill runbook

One-time backfill of the current overdue-leave cohort to `awol_unverified`, with
notifications **suppressed** (a retroactive "you're AWOL" with weeks-stale dates
would alarm). The daily cron handles every future lapse; this runbook only seeds
the guards who were already overdue when the feature shipped.

> **⚠ This is an owner-gated GO-LIVE action, NOT auto-run during the build.** It
> flips real production guard statuses (the same guards the cron would flip, just
> immediately). Run it only **after** PR1–PR3 are merged + deployed, so the
> tracker display (orange chip + "from &lt;leave&gt;") is live for the flipped
> rows. Until then the 8 guards already surface in the **Overdue · AWOL
> Unverified** bucket via the derived `is_awol_unverified` overlay — nothing is
> lost by waiting.

**Prereqs:** PR1 migrations live (seed actor · `apply_awol_unverified` ·
`revert_awol_unverified` · view change) — already applied + verified. PR2 display
merged + deployed. Optionally enable `AWOL_UNVERIFIED_SWEEP_ENABLED=true` first so
the cron and the backfill agree.

## Cohort

Selection mirrors `selectFlipTargets` (one row per guard, MAX `created_at`, live
status === the exact overdue leave, not screened). At ship time = **8 guards**
(5 sick + 3 emergency leave). The 34 cross-status overdue rows (returned-not-
closed etc.) and the 6 legacy `awol_unverified` rows are **left untouched**.

## Steps

### 1. Back up `employees`
```sql
CREATE TABLE IF NOT EXISTS employees_backup_awol_20260606 AS
SELECT * FROM employees;
```
Keep ≥ 1 week. Used to audit/revert the flip.

### 2. Flip the cohort (notify = false)

Calls the same atomic `apply_awol_unverified` RPC the cron uses, once per selected
guard. Running it as SQL is inherently `notify=false` (no fan-out). Re-runnable:
the RPC's TOCTOU check skips a guard who is no longer on the exact leave.

> **No runaway cap.** Unlike the TS sweep (which aborts above 25), this raw SQL
> block flips whatever the selection returns. Before running, eyeball the count
> (step 0 below) — expect single digits. If the view is swollen (a reseed / bulk
> leave entry), STOP and investigate rather than mass-flipping.

```sql
-- Step 0: confirm the cohort size BEFORE flipping (expect ~8).
WITH ranked AS (
  SELECT o.guard_id, e.status AS emp_status, o.movement_type,
         row_number() OVER (PARTITION BY o.guard_id ORDER BY o.created_at DESC) AS rn
  FROM v_overdue_movements o JOIN employees e ON e.id = o.guard_id
)
SELECT count(*) FROM ranked WHERE rn = 1 AND emp_status = movement_type
  AND emp_status NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent',
        'awol_permanent','dismissed','backout','resigned','deceased');
```

```sql
DO $$
DECLARE r record; v_id uuid;
BEGIN
  FOR r IN
    WITH ranked AS (
      SELECT o.guard_id, o.id AS src, e.status AS emp_status, o.movement_type,
             row_number() OVER (PARTITION BY o.guard_id ORDER BY o.created_at DESC) AS rn
      FROM v_overdue_movements o JOIN employees e ON e.id = o.guard_id
    )
    SELECT guard_id, src FROM ranked
    WHERE rn = 1
      AND emp_status = movement_type
      AND emp_status NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent',
            'awol_permanent','dismissed','backout','resigned','deceased')
  LOOP
    v_id := public.apply_awol_unverified(r.guard_id, r.src);
    RAISE NOTICE 'flipped % -> %', r.guard_id, v_id;
  END LOOP;
END $$;
```

### 3. Verify
```sql
SELECT count(*) FROM employees WHERE status = 'awol_unverified';          -- = 6 legacy + N flipped
SELECT count(*) FROM guard_movement_reports WHERE movement_type='awol_unverified'; -- = N flipped
-- spot-check a flipped guard's tracker row + profile chip
```

### 4. Revert (if needed)
Per movement: `SELECT public.revert_awol_unverified('<movement_id>');` (restores
`prior_status`, deletes the movement). Or restore wholesale from
`employees_backup_awol_20260606`. Toggle `AWOL_UNVERIFIED_SWEEP_ENABLED=false`
first so the cron doesn't re-flip. If the prior store has since closed, the call
raises `revert_awol_unverified: the old store has closed` (P0001) and writes
nothing (`false` still means "not applicable"): reassign the guard to an open
store first, or restore from the backup table.

## Notes
- The 6 legacy `awol_unverified` rows (no movement, no `prior_status`) are NOT
  touched and show the base chip only (no "from").
- Going-live (the daily auto-flip) is a separate owner action: set
  `AWOL_UNVERIFIED_SWEEP_ENABLED=true` in Vercel + redeploy.

## Pre-go-live check (before enabling `notify=true` on the cron)
The backfill runs `notify=false`, so this doesn't gate it — but **before the daily
cron is enabled with notifications**, confirm a guard actually has a *deployed*
surface that renders the unified `notifications` row (the in-app guard channel was
modelled on the arrival-soundoff pattern but the guard-facing inbox render was not
re-verified in this build). If guards have no in-app inbox yet, the supervisor
notice + email-fallback + "phone them" are still the reliable channels; just don't
advertise "the guard gets an in-app alert" until that surface is confirmed.
