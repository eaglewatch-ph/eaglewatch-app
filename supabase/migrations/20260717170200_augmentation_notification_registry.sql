-- 20260717170200_augmentation_notification_registry.sql
-- PR5b Task 5b-5: notification_registry rows for the augmentation workflow.
--   augmentation_filed          → admin, deployment audience (starts route_via_registry=false;
--                                  flip to true only after resolveAudience is verified for it).
--   augmentation_reviewed       → personal/filer (delivered by a direct insert in notify.ts).
--   augmentation_closeout_summary → admin/accounting audience (mirrors idof.accounting_notice).
INSERT INTO public.notification_registry
  (source,key,label,description,topic,severity,action_required,enabled,channels,mandatory,audience,route_via_registry,added_on)
VALUES
  ('admin','augmentation_filed','Augmentation report filed',
   'A supervisor filed an augmentation report awaiting approval.','Deployment','medium',true,true,
   ARRAY['in_app','email'], false,
   '[{"c":"deployment","t":"class_admin"},{"c":"deployment","t":"class_manager"},{"t":"owner"}]'::jsonb,
   false, CURRENT_DATE),
  ('personal','augmentation_reviewed','Your augmentation report was reviewed',
   'The admin approved or rejected your augmentation report.','Deployment','low',false,true,
   ARRAY['in_app'], true, '[{"t":"filer"}]'::jsonb, true, CURRENT_DATE),
  ('admin','augmentation_closeout_summary','Augmentation completed — notify accounting',
   'A temporary augmentation was verified at closeout; accounting should update billing.','Deployment','medium',false,true,
   ARRAY['in_app','email'], false,
   '[{"c":"accounting","t":"class_admin"},{"c":"accounting","t":"class_manager"},{"t":"owner"}]'::jsonb,
   true, CURRENT_DATE)
ON CONFLICT (source,key) DO NOTHING;
