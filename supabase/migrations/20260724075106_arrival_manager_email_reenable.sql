-- Re-enable email for the arrival manager-escalation rung ONLY (owner decision 2026-07-23,
-- executed 2026-07-24). The staged 4h throttle + per-run batching from PR #701 bound this
-- to <=1 batched email per admin per 4h. Officer/overdue rungs stay in-app only.
update notification_registry set channels = array['in_app','email']
where source = 'personal' and key = 'arrival_soundoff_manager_escalation';
