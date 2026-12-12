-- Weekly admin digest: "Assignment Orders filed over a training gap this
-- week" (spec: training-assignment-gate, follow-up #7). Source data is
-- guard_movement_reports.training_warning (stamped by submitMovement on
-- assignment_order rows — see lib/movements/training-warning.ts). This
-- migration only seeds the notification_registry row; the cron itself is
-- lib/cron-health/registry.ts:aoTrainingGapDigest +
-- app/api/cron/ao-training-gap-digest/route.ts.
--
-- Audience mirrors the document-expiry digest's admin row (owner +
-- department_manager_global + class_admin) but adds BOTH the deployment
-- classification (who files ordinarily) AND training (who owns the
-- underlying curriculum gate) — this digest sits at the intersection of the
-- two departments.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','movement.ao_training_gap_digest',
   'Assignment Orders filed over a training gap',
   'Weekly rollup of Assignment Orders filed this week for a guard with an incomplete or overdue enforced-training requirement, grouped by detachment.',
   'Deployment','medium',true,true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"c":"deployment","t":"class_admin"},{"c":"training","t":"class_admin"}]'::jsonb,
   false, '2026-08-06')
on conflict (source, key) do nothing;
