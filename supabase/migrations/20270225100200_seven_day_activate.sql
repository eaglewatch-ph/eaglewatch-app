-- pipeline: apply-after-deploy
-- 7th-Day Duty activation (PR B, the LAST file). It switches the feature on: from the stamp of this file, a 7th-day streak day on or after the floor is justified and approved
-- on the 7th-Day Duty tab, and the old Non-Compliance menu (record_deviation_action) refuses those days. Applied by the pipeline only after the code that shows the tab and the
-- Non-Compliance status links is live on Production, so a day never loses its justification path with nothing to replace it. The PR body names this file as the owner's go.
--
-- WHAT: public.seven_day_activate() (20270221100400) stamps seven_day_control once. Floor = the earliest start_date among the payroll periods that cover today (PHT), that is the
--   queue starts at the current payroll period. Already activated: it returns the stored floor and changes nothing, so a re-run is harmless.
-- OFF PRODUCTION: a no-op with a NOTICE, never a raise (docs/agent-guide/schema.md: a prod-keyed step must not stop a replay or the shared e2e-ci catch-up). Production is told apart the
--   way 20270105110600 does it, by the salted md5 of one production employee id (the fingerprint is that file's c_fp_id; no id is written here). A replay, a fresh local stack and the shared
--   e2e-ci stack (which may hold leftover test payroll periods, none covering today) all NOTICE-skip: nothing is activated and the pgTAP "never activated" fixtures keep their state. The
--   e2e run switches the feature on for itself (e2e/fixtures/seven-day-seed.ts). ON Production, periods that exist but none covers today still make the function RAISE (P0002)
--   on purpose: that must stop this file rather than leave it applied without an activation. The owner then gives a new go once the calendar is fixed.
-- RECOVERY: pausing (seven_day_control.paused) stops reconcile only; the closure of the old path stays (it reads activated_at, which is durable).

-- replay-ok: returns early (notice) unless the production fingerprint exists; the activation call below is the only statement after it
do $b$
declare
  c_fp_prod constant text := 'c864bdb9442717ae2244eb013e33365d';
begin
  if not exists (select 1 from public.employees e where md5(e.id::text || ':ew-item8-id') = c_fp_prod) then
    raise notice 'seven_day_activate: the production fingerprint is not in this database, not the production database, skipping';
    return;
  end if;
  perform public.seven_day_activate();
end
$b$;
