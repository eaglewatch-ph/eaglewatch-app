-- Restore ('supervisor','dar.late_submission') so a late DAR actually reaches
-- an admin, and route it via the registry so the admin legs resolve.
--
-- HISTORY. The row was seeded 2026-06-04
-- (20260604182000_notification_registry_seed.sql:69-70) with the audience
-- restored below. On 2026-07-21 it was deleted alongside five other
-- "declared-but-dead rows (0 call sites, confirmed live)"
-- (20260721160001:59-66) — correct at the time. PR #1032 then built the sender
-- (lib/dar/submit-actions.ts) without restoring the row.
--
-- THE BUG THAT LEAVES. With no registry row, getNotificationMeta falls back to
-- its safe default (route_via_registry:false, audience:[]), resolveDispatch
-- returns 'legacy', and notifySupervisors resolves ONLY that detachment's own
-- primary supervisors plus its active coverers. At a two-supervisor site that
-- means the supervisor who filed late notifies themselves and one colleague;
-- no admin is told at all. Phase 0's two supervisor_notifications rows at a
-- two-supervisor site are the measured proof.
--
-- Two further consequences of the missing row, both fixed by restoring it:
--   * v_notification_center LEFT JOINs the registry for topic / severity /
--     action_required, so today a late-DAR row shows up in the admin inbox
--     classified as 'System / Other' rather than 'DAR & Coverage'.
--   * the kind has no Settings entry, so nobody can retarget or mute it.
--
-- WHY route_via_registry := true, and the parity check behind it. The hard rule
-- is "rewrite audience to exact legacy parity first, verify, THEN flip." Legacy
-- resolves primary supervisors + active coverers through collectSupervisorUserIds;
-- the {"t":"detachment_supervisor"} target resolves the SAME fold in
-- resolve-audience.ts (service-role rather than session-RLS, so a superset, never
-- a subset). Verified read-only against production across all six is_dar_enabled
-- detachments before applying: primary-supervisor counts identical on both paths,
-- no coverage window active on either the UTC or the PHT reading of "today", and
-- the three admin/manager class legs add 5 active recipients. So the flip is
-- legacy parity plus the admins the 2026-06-04 seed always intended.
--
-- Channels stay {in_app} exactly as seeded — the recipients see it in the admin
-- inbox and the layout bell, both of which read v_notification_center. Turning
-- email on is an owner decision, and is now a one-click change in Settings
-- rather than a migration.
--
-- 🚨 lib/notifications/registry.ts memoizes registry rows for 30 seconds. After
-- this lands, a running instance keeps serving the "no row" default until that
-- TTL expires — wait it out (or call invalidateRegistryMemo) before concluding
-- the change did not take.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('supervisor','dar.late_submission','DAR submitted late',
   'Fires when a supervisor submits a Daily Attendance Report after the detachment''s deadline. Goes to the site''s own supervisors and to deployment/manhour admins so a pattern of late filing is visible outside the site.',
   'DAR & Coverage','medium',false,true,array['in_app'],true,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-05-29')
on conflict (source, key) do update set
  label              = excluded.label,
  description        = excluded.description,
  topic              = excluded.topic,
  severity           = excluded.severity,
  action_required    = excluded.action_required,
  enabled            = excluded.enabled,
  channels           = excluded.channels,
  mandatory          = excluded.mandatory,
  audience           = excluded.audience,
  route_via_registry = excluded.route_via_registry,
  added_on           = excluded.added_on,
  disabled_at        = null,
  updated_at         = now();
