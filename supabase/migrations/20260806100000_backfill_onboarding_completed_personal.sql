-- One-time backfill: the guard-personal onboarding-completed notice
-- (training.onboarding_completed_personal, seeded 20260806090000) only fires for
-- completions from now on — guards who already finished would never hear
-- "certificate available — ask HR". This inserts their in-app copy retroactively.
--
-- ⚠️ APPLY AFTER THE PR DEPLOYS, NOT BEFORE (see memory: repairs after deploy).
-- The rows carry payload.backfill=true, which the renderer branch shipped in this
-- same PR turns into record-toned copy ("Your training record shows…"). Applied
-- before deploy, prod's renderer has no case for the kind and shows a raw fallback.
--
-- Deliberately IN-APP ONLY — no email leg. A one-shot blast of ~200 emails is the
-- exact shape that hit Resend's rate limit on Aug 5; login-less guards are simply
-- not backfilled (they'll hear it from HR like before).
--
-- Safeguards:
--   * per-user opt-out honoured (prefs->>kind = 'false' skipped)
--   * idempotent — NOT EXISTS on (recipient, kind, guard); safe to re-run
--   * uids validated against auth.users so one stale linked id can't fail the batch
--   * terminal-status employees excluded (no congratulations to dismissed guards)
--   * default + active curriculum only, matching the live producer
--   * replay-safe: from-zero CI has no enrollments → inserts 0 rows, no assertions
insert into public.notifications
  (recipient_id, kind, related_guard_id, related_detachment_id, payload)
select distinct
  u.uid,
  'training.onboarding_completed_personal',
  e.id,
  e.detachment_id,
  jsonb_build_object(
    'employee_id', e.id,
    'curriculum_name', tc.name,
    'completed_at', te.completed_at,
    'backfill', true
  )
from public.training_enrollments te
join public.training_curricula tc
  on tc.id = te.curriculum_id and tc.is_default and tc.active
join public.employees e
  on e.id = te.employee_id
cross join lateral unnest(array[e.user_id] || coalesce(e.linked_user_ids, '{}'::uuid[])) as u(uid)
where te.status = 'complete'
  and te.completed_at is not null
  and u.uid is not null
  and e.status not in ('dismissed','backout','resigned','awol_permanent','deceased')
  and exists (select 1 from auth.users au where au.id = u.uid)
  and not exists (
    select 1 from public.user_notification_preferences p
    where p.user_id = u.uid
      and (p.prefs->>'training.onboarding_completed_personal') = 'false'
  )
  and not exists (
    select 1 from public.notifications n
    where n.recipient_id = u.uid
      and n.kind = 'training.onboarding_completed_personal'
      and n.related_guard_id = e.id
  );
