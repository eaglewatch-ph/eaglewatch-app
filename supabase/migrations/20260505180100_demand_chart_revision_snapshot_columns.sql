-- New columns for the revised Demand Chart.
-- Old columns (req_reliever_4_1/6_1, status_sus_rtb, actual_mddbdo, top_streak_*)
-- are kept untouched so historical snapshots keep working; the new chart UI
-- ignores them. status_susp + status_rtb pre-exist and get rewritten with
-- new semantics (status_rtb now means under_investigation, not reserve).
ALTER TABLE public.demand_snapshots
  -- Manpower group: DS/NS splits
  ADD COLUMN IF NOT EXISTS regular_ds_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS regular_ns_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS augment_ds_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS augment_ns_count integer NOT NULL DEFAULT 0,
  -- Relievers group: per-ratio derived counts
  ADD COLUMN IF NOT EXISTS required_relievers_count numeric,
  ADD COLUMN IF NOT EXISTS theoretical_mddbdo       numeric,
  -- Pending Out group: new status buckets
  ADD COLUMN IF NOT EXISTS status_ptry_mtry integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status_awol      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status_other     integer NOT NULL DEFAULT 0,
  -- Tags group: 3 first-class tag counts
  ADD COLUMN IF NOT EXISTS tag_pending_resignation integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tag_transfer_request    integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tag_incomplete          integer NOT NULL DEFAULT 0,
  -- Expired 201 Files: per-variant counts so the column tooltip can show
  -- the breakdown (NBI / Police / Brgy / Combined).
  ADD COLUMN IF NOT EXISTS tag_expired_201_nbi      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tag_expired_201_police   integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tag_expired_201_brgy     integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tag_expired_201_combined integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.demand_snapshots.required_relievers_count IS
  'req_reg_gds / K, where K = numerator parsed from detachments.reliever_ratio (e.g. 4 from "4:1"). NULL if ratio is missing.';
COMMENT ON COLUMN public.demand_snapshots.theoretical_mddbdo IS
  'R / (A + W/K), where R=req_reg_gds, A=actual_reliever (day-off cushion), W=gd_weekly_reduction, K=ratio numerator. Days a regular guard works between rest days based on rosters; replaces the streak-based actual_mddbdo in the new chart UI.';
COMMENT ON COLUMN public.demand_snapshots.status_other IS
  'Catch-all for statuses not bucketed elsewhere: new_guard, reserve, floating, quarantine, on_lockdown, no_transportation, on_educational_leave.';
COMMENT ON COLUMN public.demand_snapshots.status_rtb IS
  'Under-investigation guards. Renamed semantically 2026-05-05; previously this column counted reserve.';
