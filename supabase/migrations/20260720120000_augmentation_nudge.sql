-- 20260720120000_augmentation_nudge.sql
-- PR5c Task 5c-2: stale-pending nudge + closeout-due digest.
--
-- 1. last_nudged_at on augmentation_reports — rate-limit cursor for the
--    stale-pending nudge (2-day threshold, 2-day rate-limit window; see
--    lib/augmentation/nudge.ts).
-- 2. Two notification_registry rows, mirroring the exact column shape of
--    idof.accounting_notice (source admin, Deployment topic, digest-style
--    action_required=false / mandatory=false, in_app+email channels,
--    route_via_registry=true so they route immediately instead of falling
--    back to ALL admins):
--      augmentation_stale_pending — a pending report has sat un-reviewed too
--        long. Semantically this is the SAME "needs admin review" concern as
--        augmentation_filed (PR5b), just escalated after the fact, so the
--        audience mirrors augmentation_filed's Deployment-class audience
--        (not accounting — this isn't a billing notice).
--      augmentation_closeout_due — digest of reports awaiting closeout
--        (verify actual vs. planned days). This IS the same "accounting
--        needs to know" concern as augmentation_closeout_summary /
--        idof.accounting_notice, so the audience mirrors those (accounting
--        class + owner).

ALTER TABLE public.augmentation_reports
  ADD COLUMN IF NOT EXISTS last_nudged_at timestamptz;

INSERT INTO public.notification_registry
  (source,key,label,description,topic,severity,action_required,enabled,channels,mandatory,audience,route_via_registry,added_on)
VALUES
  ('admin','augmentation_stale_pending','Augmentation report stalled — needs review',
   'A pending augmentation report has sat un-reviewed past the nudge threshold.','Deployment','medium',false,true,
   ARRAY['in_app','email'], false,
   '[{"c":"deployment","t":"class_admin"},{"c":"deployment","t":"class_manager"},{"t":"owner"}]'::jsonb,
   true, CURRENT_DATE),
  ('admin','augmentation_closeout_due','Augmentation reports awaiting closeout',
   'Digest of approved augmentation reports past their end date that still need closeout verification.','Deployment','medium',false,true,
   ARRAY['in_app','email'], false,
   '[{"c":"accounting","t":"class_admin"},{"c":"accounting","t":"class_manager"},{"t":"owner"}]'::jsonb,
   true, CURRENT_DATE)
ON CONFLICT (source,key) DO NOTHING;
