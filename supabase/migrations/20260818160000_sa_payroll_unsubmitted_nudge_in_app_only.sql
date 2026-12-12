-- 20260818160000_sa_payroll_unsubmitted_nudge_in_app_only.sql
--
-- Drop the email channel from the "Payroll DMC not submitted" reminder
-- (sa_payroll.unsubmitted_nudge, seeded by 20260818110000). Owner decision
-- 2026-08-17, before the first automatic run: the SA payroll backlog is 49
-- SA-periods past deadline, so the first weekly digest would have emailed
-- essentially every Security Assistant at once. In-app first; email can be
-- turned back on whenever, from Notification Settings.
--
-- WHY A MIGRATION FOR A TUNABLE: the channel list is owner-editable in the UI
-- (app/dashboard/admin/notifications/settings/EmailSwitch.tsx), so flipping the
-- live row is enough for production — but the seed above ships email ON, and a
-- database built from zero (e2e CI, a fresh environment) would start with the
-- email leg live again. This makes the seeded default match the decision.
--
-- Both senders read the same registry row, so this covers the weekly cron AND
-- the per-row Nudge button: sendUnsubmittedNudge gates its email leg on
-- `meta.channels.includes('email')` (lib/sa-payroll/unsubmitted-nudge.ts).
-- The in-app notification is unaffected.
--
-- Deliberately NOT `enabled = false`: that would silence the reminder entirely,
-- including the in-app card the owner does want.
--
-- Mirrors exactly what the UI switch does — remove the element, keep the rest —
-- rather than assigning a literal array, so a channel added in between is not
-- silently dropped.
update public.notification_registry
set channels = array_remove(channels, 'email')
where source = 'personal'
  and key = 'sa_payroll.unsubmitted_nudge'
  and 'email' = any(channels);
