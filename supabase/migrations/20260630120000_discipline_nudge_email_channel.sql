-- 20260630120000_discipline_nudge_email_channel.sql
-- PR3a: the Discipline Cases stalled-case nudge now also emails recipients
-- (per-user channel_email + double feature-flag still gate actual delivery).
-- Idempotent UPDATE of the existing registry row (kind seeded in 20260629120000).

UPDATE public.notification_registry
   SET channels = ARRAY['in_app','email']::text[]
 WHERE source = 'personal' AND key = 'discipline.stalled_case_nudge';
