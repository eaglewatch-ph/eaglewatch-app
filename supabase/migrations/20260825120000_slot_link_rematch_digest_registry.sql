-- Admin notification kind for the daily slot-link re-match digest.
-- Fired by notifyAdmins() inside app/api/cron/slot-link-rematch-digest/route.ts
-- ONLY when an unlinked manpower row that had no confident match becomes a
-- strong one-click (the guard's record gets registered, their phone recorded).
-- The cursor lives in app_settings, seeded below. route_via_registry:true —
-- audience resolves from the registry JSON (owner + global department managers
-- + operations admins, matching the unlinked-manpower-names anomaly's
-- classification). channels include email so the cron's email-channel gate
-- passes (the actual send is still gated by EMAIL_NOTIFICATIONS_ENABLED inside
-- notifyAdmins). Precedent: deployment.onduty_missing_guard_code_digest.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','master_lists.slot_link_rematch_digest','Unlinked manpower names: new confirmed matches',
   'Fires when a typed manpower slot that previously had no confident employee match becomes a strong one-click link — usually because the guard''s record was just registered or their phone number was recorded. The matches are linked from the stores masterlist review panel.',
   'Master Lists','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"operations"}]'::jsonb,
   true,'2026-08-25')
on conflict (source, key) do nothing;

-- Digest cursor: sorted set of currently-strong worklist row ids. Empty = never
-- run yet (first run treats every current strong row as newly matched).
insert into public.app_settings (key, value)
  values ('master_lists.slot_link_rematch.last_fingerprint','')
on conflict (key) do nothing;
