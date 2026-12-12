-- Notification registry repair (2026-08-18)
--
-- Three independent fixes, all data-only against notification_registry:
--
--   1. AUDIENCE VOCABULARY REPAIR. Three classification strings used in
--      registry audiences are not in ADMIN_CLASSIFICATIONS
--      (lib/admin-rbac/sections.ts): 'human-resources' (a misspelling of
--      'hr'), 'training', and 'clients'. resolveAudience() matches
--      profiles.admin_classifications @> array[c], so these legs can never
--      resolve to a person. For the four admin:training.* kinds that is the
--      WHOLE audience -- admin:training.guard_stuck wrote 312 in-app rows in
--      30 days and has never emailed anyone.
--
--   2. DIGEST EMAIL OFF. Owner decision: every digest drops the 'email'
--      channel and keeps 'in_app', to be re-enabled one at a time from
--      /dashboard/admin/notifications/settings. Deliberately NOT
--      enabled:false -- the digests keep running, so their dedup state
--      (document sweep reminded_thresholds, website-leads cursor) keeps
--      advancing and no backlog can accumulate to flood on re-enable
--      (the 2026-07-21 incident).
--
--   3. RE-SEED admin:dar.empty_pool_blocked. Registry hygiene dropped this
--      row as "declared but dead", but the call site is live
--      (app/dashboard/admin/manhour/dar/[detachment_id]/[date]/page.tsx) and
--      has fired. With no row it falls to getNotificationMeta's safe default
--      and is invisible in Settings. Re-seeded in_app-only, matching the
--      effective behaviour it has today.

-- ── 1. Audience vocabulary repair ───────────────────────────────────────────

-- The four training kinds: 'training' + 'human-resources' both collapse to the
-- one real department, 'hr'. Admin + manager legs so it survives either
-- assignment style. Scope stays departmental -- no owner leg is added, because
-- the original intent was clearly a department-only audience.
UPDATE notification_registry
SET audience = '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
    updated_at = now()
WHERE source = 'admin'
  AND key IN ('training.exam_failed_final', 'training.guard_stuck',
              'training.invite_sent', 'training.onboarding_completed');

-- ao_training_gap_digest keeps owner + department_manager_global + deployment,
-- and its dead 'training' leg becomes 'hr'.
UPDATE notification_registry
SET audience = '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"hr"}]'::jsonb,
    updated_at = now()
WHERE source = 'admin' AND key = 'movement.ao_training_gap_digest';

-- The three McDo import kinds already carry deployment admin + manager legs,
-- so their 'clients' legs are redundant as well as dead -- drop them.
UPDATE notification_registry
SET audience = '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
    updated_at = now()
WHERE source = 'admin'
  AND key IN ('mcdo_import.column_dropped', 'mcdo_import.layout_suspect',
              'mcdo_import.reminder_due');

-- idof.paper_trail_nudge has no deployment leg to fall back on, so its dead
-- 'clients' legs are repointed to deployment rather than dropped.
UPDATE notification_registry
SET audience = '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
    updated_at = now()
WHERE source = 'admin' AND key = 'idof.paper_trail_nudge';

-- ── 2. Digest email channel off (in_app retained) ───────────────────────────

UPDATE notification_registry
SET channels = ARRAY['in_app']::text[],
    updated_at = now()
WHERE (source, key) IN (
  -- daily
  ('admin',      'document.expiry_digest'),
  ('supervisor', 'document.expiry_digest'),
  ('admin',      'deployment.onduty_missing_guard_code_digest'),
  ('admin',      'sa_payroll.period_digest'),
  ('admin',      'guard.fatigue_alert'),
  -- hourly / rolling
  ('admin',      'post_inspections.shift_digest'),
  ('supervisor', 'post_inspections.shift_digest'),
  ('admin',      'ddo.overdue_digest'),
  -- weekly
  ('admin',      'document.medical_digest'),
  ('supervisor', 'document.clinic_month'),
  ('admin',      'detachment.data_completeness_digest'),
  ('admin',      'manhour.idof_hours_drift_digest'),
  ('admin',      'movement.ao_training_gap_digest'),
  ('admin',      'cron.health_digest'),
  ('supervisor', 'guard.fatigue_digest'),
  -- twice weekly
  ('admin',      'website.leads_digest')
)
AND 'email' = ANY(channels);

-- ── 3. Re-seed the live-but-unregistered DAR kind ───────────────────────────

INSERT INTO notification_registry (
  source, key, label, description, topic, severity, action_required,
  enabled, channels, mandatory, audience, route_via_registry, added_on
) VALUES (
  'admin', 'dar.empty_pool_blocked',
  'Empty post pool blocked a DAR',
  'IDOF authorizes coverage for the date but no posts are configured, so the DAR cannot be recorded.',
  'DAR & Coverage', 'high', true,
  true, ARRAY['in_app']::text[], true,
  '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"}]'::jsonb,
  false, '2026-08-18'
)
ON CONFLICT (source, key) DO NOTHING;

-- ── 4. Close the hole that allowed the bad values ───────────────────────────
--
-- notification_audience_is_valid already required class_admin/class_manager to
-- carry a string `c`, but never checked that the string names a real
-- department -- which is exactly how 'human-resources', 'training' and
-- 'clients' got in and silently routed to nobody. Tighten it to the
-- ADMIN_CLASSIFICATIONS vocabulary (lib/admin-rbac/sections.ts). Every other
-- branch of the function is preserved verbatim.
--
-- Ordering matters: this runs AFTER the repair above, or the existing bad rows
-- would fail the constraint revalidation.
--
-- NOTE: this list is the SQL mirror of ADMIN_CLASSIFICATIONS. Adding a
-- department in TypeScript means adding it here too, or the Settings audience
-- editor will 23514 on save.
CREATE OR REPLACE FUNCTION public.notification_audience_is_valid(audience jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select case
    when audience is null then true
    when jsonb_typeof(audience) <> 'array' then false
    else coalesce(
      (
        select bool_and(coalesce(
          jsonb_typeof(elem) = 'object'
          and jsonb_typeof(elem -> 't') = 'string'
          and (
            (elem ->> 't') <> 'specific_users'
            or jsonb_typeof(elem -> 'ids') = 'array'
          )
          and (
            (elem ->> 't') not in ('class_admin', 'class_manager')
            or (
              jsonb_typeof(elem -> 'c') = 'string'
              and (elem ->> 'c') in (
                'deployment', 'discipline', 'manhour', 'accounting',
                'materials', 'operations', 'medical', 'sa', 'supervisor',
                'website-leads', 'hr'
              )
            )
          )
        , false))
        from jsonb_array_elements(audience) as elem
      ),
      true
    )
  end
$function$;

-- Force revalidation of every existing row against the tightened rule, so a
-- bad value already in the table cannot survive this migration unnoticed.
ALTER TABLE notification_registry
  DROP CONSTRAINT IF EXISTS notification_registry_audience_valid;
ALTER TABLE notification_registry
  ADD CONSTRAINT notification_registry_audience_valid
  CHECK (notification_audience_is_valid(audience));
