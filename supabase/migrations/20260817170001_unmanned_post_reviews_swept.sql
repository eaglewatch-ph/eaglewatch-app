-- Deployment Statistics defect fix #2 — record that `unmanned_post_reviews` is
-- no longer lazily written.
--
-- 20260817110000_compute_deployment_stats.sql calls these rows "LAZY (they
-- exist only where a review was filed)". That was true, and it is why the
-- table simply stopped at 2026-07-28: rows were created only as a side effect
-- of an admin loading Manpower Deviation. From 2026-07-29 the
-- `unmanned-materialize` Vercel cron (00:15 PHT, lib/unmanned/sweep.ts) files
-- them on a schedule over the whole McDonald's + Planet Sports scope, ahead of
-- the 00:45 PHT deployment-stats rollup that reads them.
--
-- Comment only — no schema or data change, so this replays as a no-op.

COMMENT ON TABLE public.unmanned_post_reviews IS
  'Post-level unmanned review queue: one row per (detachment, work_date, shift) where IDOF-authorized headcount exceeded DTR-present headcount. Filed nightly by the `unmanned-materialize` cron (00:15 PHT, trailing 14 days, never today) and topped up for today by the Manpower Deviation page loader; both go through lib/unmanned/load-gaps.ts so they compute gaps identically. ⚠️ Rows dated before 2026-07-29 predate the cron: they were written only when someone loaded the page, and that read truncated DTR at PostgREST''s 1000-row ceiling — so the early era is both missing days and inflated on the days it has. Not comparable with 2026-07-29 onward.';
