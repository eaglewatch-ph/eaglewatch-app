-- Guard-personal refresher notice: add the EMAIL channel (fallback for guards with no app
-- login). 20260701140000 registered the kind as in_app-only; the recert sweep now also emails
-- login-less guards who have an address on file (lib/training/recert-sweep.ts), gated by this
-- registry channel + the double email flag inside sendEmail. Idempotent on replay.
update public.notification_registry
   set channels = ARRAY['in_app','email']::text[]
 where source = 'personal' and key = 'training.refresher_due_personal';
