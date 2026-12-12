-- FINAL step of the streak lockdown: revoke direct authenticated access to the
-- streak matview + its security_invoker view, now that every legit read goes
-- through the is_active_user()-gated definer RPCs (get_consecutive_streaks /
-- get_current_duty_streaks, migration 20260604_152500) and the app code has
-- been rerouted to them.
--
-- ⚠️ APPLY ONLY AFTER the app deploys with the rerouted readers
-- (DutyPatternPanel, lib/deviations/load-for-guard, lib/dashboard/anomalies/
-- rules/fatigue, and non_compliance_load). Applied earlier, the still-deployed
-- direct readers lose access. After this, an offboarded account with a valid
-- JWT can no longer read streak data via PostgREST or via either object.
--
-- anon already lacked SELECT on both. service_role keeps access. The definer
-- RPCs run as the owner (postgres), so they (and the security_invoker view they
-- read) keep working.
revoke all on table public.v_dtr_consecutive_streaks from anon, authenticated;
revoke all on table public.v_dtr_duty_streak_current  from anon, authenticated;
