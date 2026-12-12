-- nav_badge_signals: require an ACTIVE profile as well as the admin tier on the SELECT policy.
--
-- WHY. 20261010110000 gated the feed on is_admin() only, and is_admin() (an alias of is_admin_tier()) reads roles
-- without looking at profiles.status. An admin whose profile was deactivated could therefore keep reading the
-- feed (directly or as Realtime events) on an unexpired token, while /api/nav/count already refuses them. Every
-- recent admin-read policy gates on both helpers (20261111100000_stats_tables_admin_tier_read.sql); this one now
-- does too. 20261010110000 is already applied to prod and is not edited: this migration replaces the policy.
--
-- Same policy name, same role (authenticated), same cmd (SELECT). is_active_user() (20260604140001) and
-- is_admin_tier() (20261012200000) are both executable by authenticated, so the policy evaluates for sessions
-- and for Realtime subscribers. Grants are unchanged (SELECT only for authenticated).
--
-- ROLLBACK. Hand-run: drop policy nav_badge_signals_admin_select on public.nav_badge_signals; then recreate it
-- `for select to authenticated using ((select public.is_admin()))`.

drop policy if exists nav_badge_signals_admin_select on public.nav_badge_signals;
create policy nav_badge_signals_admin_select on public.nav_badge_signals
  for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));
