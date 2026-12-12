-- 20260607120000_split_arrival_escalation_kinds.sql
--
-- Split the single `arrival_soundoff_escalation` notification kind into two —
-- officer (tier-1, broad admin pool) and manager (tier-2, deployment-classified
-- admins only) — so the notification-settings registry can enable/route each tier
-- independently. A single registry row could not represent two distinct fan-outs,
-- which is why that row was previously routing-locked in the settings UI.
--
-- Behavior-preserving: both new rows keep audience=[{"t":"retain"}] (the dispatcher
-- defers to the legacy hardcoded recipient resolution in
-- lib/deployment-soundoff/notifications.ts), so the live recipient fan-out is
-- unchanged. Only the registry rows + the in-app / email rendering keys change.
-- Replay-safe (DELETE + INSERT ... ON CONFLICT DO NOTHING + idempotent UPDATE).

-- 1) Registry: drop the merged row, add the two split rows.
DELETE FROM public.notification_registry
 WHERE source = 'personal' AND key = 'arrival_soundoff_escalation';

INSERT INTO public.notification_registry
  (source, key, label, topic, severity, action_required, enabled, channels, mandatory, audience, added_on) VALUES
('personal','arrival_soundoff_officer_escalation','Arrival escalation — deployment officers','Arrival / Sound-off','high',true,true,'{in_app}',true,
  '[{"t":"retain"}]','2026-06-07'),
('personal','arrival_soundoff_manager_escalation','Arrival escalation — deployment manager','Arrival / Sound-off','high',true,true,'{in_app}',true,
  '[{"t":"retain"}]','2026-06-07')
ON CONFLICT (source, key) DO NOTHING;

-- 2) Backfill historical inbox rows. The retired kind was fired by BOTH tiers and
-- carries no tier marker; the officer rung (tier-1, ~120m after deadline) fires far
-- more often than the manager rung (tier-2, ~24h), so attribute existing rows to the
-- officer kind. Without this, the retired kind would fall through render-personal's
-- default case and display a blank body.
UPDATE public.notifications
   SET kind = 'arrival_soundoff_officer_escalation'
 WHERE kind = 'arrival_soundoff_escalation';
