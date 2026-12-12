-- 20261104150100_sa_payroll_day_flags.sql
-- A2 day reviews, PR 2 (spec docs/superpowers/specs/2026-11-03-sa-payroll-day-reviews-design.md section 2.2 and 6.5).
--
-- An admin flags ONE day of a pending half-month SA payroll with a note (1-500 chars); the DMC's own SA (primary or linked login)
-- sees the open flag on their grid; the admin clears it. A flag never blocks Approve. Additive only: one new table, one function
-- replacement, one registry row. No existing table or policy is touched.
--
-- WRITES. No INSERT/UPDATE/DELETE policy and no such grant for any session role: every flag/clear goes through the server action
-- (app/dashboard/reports/admin/sa-payroll/[id]/day-flag-actions.ts), which checks "admin tier + reports-admin edit + never your own
-- DMC" in app code and writes with the service role (same decision as 20260930170000_sa_payroll_dmc_column_guard.sql; spec 2.3).
--
-- READS. Admin tier, or the SA the DMC belongs to. The own-SA predicate is the one of 20261002090000_sa_payroll_own_or_admin_rls.sql
-- (employees.user_id = auth.uid() OR auth.uid() = ANY (employees.linked_user_ids)), joined through sa_payroll_dmcs. The EXISTS reads
-- sa_payroll_dmcs and employees under the CALLER's RLS; both admit the owning SA (the pgTAP file proves it under real RLS). is_active_user()
-- is the outer gate, as in the B2 policies.
--
-- NOTIFICATION. The SA notice kind sa_payroll.day_flagged is OPTIONAL: the optional-kinds list function is replaced here with the same
-- list plus the new kind (parity test: lib/notifications/__tests__/optional-kinds-parity.test.ts), and the personal registry row is
-- seeded. The registry fails open, so applying this before or after the code is harmless; before is the intended order.
--
-- No top-level DROP anywhere (the MCP apply path refuses it); the policy is created inside a DO block so a re-run is idempotent.

-- BEGIN DAY FLAGS TABLE
CREATE TABLE IF NOT EXISTS public.sa_payroll_day_flags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dmc_id      uuid NOT NULL REFERENCES public.sa_payroll_dmcs(id) ON DELETE CASCADE,
  work_date   date NOT NULL,
  note        text NOT NULL,
  flagged_by  uuid NOT NULL,
  flagged_at  timestamptz NOT NULL DEFAULT now(),
  cleared_by  uuid,
  cleared_at  timestamptz,
  CONSTRAINT sa_payroll_day_flags_note_len CHECK (char_length(note) BETWEEN 1 AND 500 AND note ~ '\S'),
  CONSTRAINT sa_payroll_day_flags_cleared_pair CHECK ((cleared_by IS NULL) = (cleared_at IS NULL))
);

-- One OPEN flag per (dmc, day); a cleared day can be flagged again.
CREATE UNIQUE INDEX IF NOT EXISTS sa_payroll_day_flags_one_open ON public.sa_payroll_day_flags (dmc_id, work_date) WHERE cleared_at IS NULL;
-- The FK cascade and the "all flags of this DMC" read need dmc_id as the leading column for cleared rows too.
CREATE INDEX IF NOT EXISTS sa_payroll_day_flags_dmc_idx ON public.sa_payroll_day_flags (dmc_id, work_date);

ALTER TABLE public.sa_payroll_day_flags ENABLE ROW LEVEL SECURITY;

DO $pol$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'sa_payroll_day_flags'
      AND policyname = 'sa_payroll_day_flags: read own SA or admin tier'
  ) THEN
    CREATE POLICY "sa_payroll_day_flags: read own SA or admin tier" ON public.sa_payroll_day_flags
      FOR SELECT TO authenticated
      USING (
        (SELECT public.is_active_user())
        AND (
          (SELECT public.is_admin_tier())
          OR EXISTS (
            SELECT 1 FROM public.sa_payroll_dmcs d
            JOIN public.employees e ON e.id = d.sa_id
            WHERE d.id = sa_payroll_day_flags.dmc_id
              AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
          )
        )
      );
  END IF;
END
$pol$;

-- Supabase default privileges hand a new public table ALL (TRUNCATE, REFERENCES, TRIGGER too) to every API role, service_role included;
-- close it for all of them, then grant the minimum.
REVOKE ALL ON public.sa_payroll_day_flags FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sa_payroll_day_flags TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_day_flags TO service_role;
-- END DAY FLAGS TABLE

-- BEGIN DAY REVIEWS GRANTS
-- PR 1 (20261104150000) revoked the session roles but not service_role, so prod's service_role kept the default
-- TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on sa_payroll_day_reviews (seen on prod 2026-11-05). Bring it to the four verbs.
REVOKE ALL ON public.sa_payroll_day_reviews FROM service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_day_reviews TO service_role;
-- END DAY REVIEWS GRANTS

-- BEGIN OPTIONAL KINDS
CREATE OR REPLACE FUNCTION public.optional_notification_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'vote_cast_disagree', 'request_cancelled', 'request_materialized', 'movement_discipline_case_filed',
    'movement_acknowledged', 'movement_approved_back_to_duty', 'movement_back_to_duty', 'dar.coverage_granted',
    'arrival_soundoff_reminder', 'training.exam_failed_final', 'training.invite_sent', 'training.onboarding_completed',
    'training.refresher_due', 'training.refresher_due_personal', 'training.guard_stuck_personal',
    'training.onboarding_completed_personal', 'training.retro_warning', 'website.lead_assigned',
    'critical_incident.assigned', 'critical_incident.owner_digest', 'idof.accounting_notice',
    'sa_payroll.open_duty_nudge', 'sa_payroll.unsubmitted_nudge', 'sa_payroll.correction_decided', 'sa_payroll.period_digest',
    'sa_payroll.day_flagged'
  ]::text[]
$$;
COMMENT ON FUNCTION public.optional_notification_kinds() IS
  'The OPTIONAL (user-switchable) notification kinds. Must equal OPTIONAL_NOTIFICATIONS in lib/guard-requests/types.ts (parity test: lib/notifications/__tests__/optional-kinds-parity.test.ts). A change ships as a new migration.';
REVOKE EXECUTE ON FUNCTION public.optional_notification_kinds() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.optional_notification_kinds() TO authenticated, service_role;
-- END OPTIONAL KINDS

-- Registry row (personal, in-app only, mutable by the SA). DATA ONLY; the fixture lib/notifications/__fixtures__/registry-audience.json mirrors it.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal', 'sa_payroll.day_flagged', 'Payroll day flagged',
   'Tells a Security Assistant that an admin flagged one day of their half-month payroll, with the admin''s note. Sent when an admin flags the day on the SA payroll day page.',
   'Manpower & Manhour', 'medium', false, true,
   array['in_app']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb,
   true, '2026-11-04')
on conflict (source, key) do nothing;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sa_payroll_day_flags'::regclass) THEN
    problems := problems || 'RLS is off on sa_payroll_day_flags'::text;
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_day_flags') <> 1 THEN
    problems := problems || 'expected exactly one policy on sa_payroll_day_flags'::text;
  END IF;
  -- anon and PUBLIC hold nothing; authenticated holds SELECT and nothing else; service_role the four verbs and nothing else
  -- (aclexplode of the ACL itself, so PG17 MAINTAIN is seen too)
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
             WHERE c.oid = 'public.sa_payroll_day_flags'::regclass
               AND (x.grantee IN ('anon'::regrole::oid, 0) OR (x.grantee = 'authenticated'::regrole::oid AND x.privilege_type <> 'SELECT')
                    OR (x.grantee = 'service_role'::regrole::oid AND x.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')))) THEN
    problems := problems || 'a role holds a privilege beyond its allowance (authenticated SELECT; service_role SELECT/INSERT/UPDATE/DELETE; anon/PUBLIC none) on sa_payroll_day_flags'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
             WHERE c.oid = 'public.sa_payroll_day_reviews'::regclass
               AND x.grantee = 'service_role'::regrole::oid AND x.privilege_type NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
    problems := problems || 'service_role holds a privilege beyond SELECT/INSERT/UPDATE/DELETE on sa_payroll_day_reviews'::text;
  END IF;
  IF NOT ('sa_payroll.day_flagged' = ANY (public.optional_notification_kinds())) THEN
    problems := problems || 'the optional-kinds list lacks sa_payroll.day_flagged'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'personal' AND key = 'sa_payroll.day_flagged') THEN
    problems := problems || 'the registry row for sa_payroll.day_flagged is missing'::text;
  END IF;
  IF array_length(problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION '20261104150100: % problem(s): %', array_length(problems, 1), array_to_string(problems, '; ');
  END IF;
END
$post$;
