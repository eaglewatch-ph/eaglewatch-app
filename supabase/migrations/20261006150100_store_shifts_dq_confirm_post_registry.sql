-- 20261006150100_store_shifts_dq_confirm_post_registry.sql
-- Registry row for the "Notify SA" button on the store-shifts Data-quality Fix
-- dialog (lib/store-shifts/dq-notify-sa.ts). DATA ONLY — no schema change.
--
-- An admin sees "no <shift> sound-offs in the last 45 days" on a store with an
-- authorized shift, and the dialog offers a pre-written question for the store's
-- Security Assistant. The button sends that question as an in-app personal
-- notification to the SA's login(s); the same text stays copyable for an SA who
-- has no login. At most once per store + shift per 7 days (stateless dedupe over
-- `notifications`).
--
-- Mirrors the sibling personal SA kinds (20260818110000_sa_payroll_unsubmitted_nudge_registry.sql):
-- subject_guard audience (the sender passes the SA's logins as the subject ids),
-- mandatory=false so an SA can opt out, route_via_registry=true.
-- In-app ONLY: email is left off until the owner enables it from Notification
-- Settings -> Email (the sender already honours channels + EMAIL_NOTIFICATIONS_ENABLED).
-- Topic 'Deployment' is an existing vocabulary value (the settings page groups by it).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal', 'store_shifts.dq_confirm_post',
   'Confirm a store post',
   'Asks a store''s Security Assistant to confirm that an authorized shift post is still active and what its hours are, when no sound-offs have been filed for it in the last 45 days. Sent by an admin with the Notify SA button on the Store Shifts data-quality Fix dialog; at most once per store and shift every 7 days.',
   'Deployment', 'medium', true, true,
   ARRAY['in_app']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb,
   true, '2026-10-06')
on conflict (source, key) do nothing;
