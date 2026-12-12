-- Deployment statistics weekly digest (PR 5b; docs/brainstorms/2026-11-11-stats-weekly-digest-monthly-pdf-pr5-plan.md, Task 6).
--
-- Three tables, two notification_registry kinds, and the optional-kinds list function gaining both kinds (personal opt-out).
--   deployment_stat_digest_weeks        the FROZEN copy of one week's digest per scope (week_start = the Monday, scope = owner or a department):
--                                       subject, html, text and the figures it printed. Immutable once written: what was emailed never changes.
--                                       `attachment` is copied from the decision row when the scope row is frozen (NULL = not a first-Monday week);
--                                       a send attaches the stored bytes only when its frozen weeks row says 'attached'.
--   deployment_stat_digest_sends        one row per week x scope x recipient: the delivery claim, the frozen envelope (to/from) and the outcome.
--   deployment_stat_digest_attachments  ONE immutable monthly-PDF decision per first-Monday week, failure included.
-- Access: RLS on all three. weeks + attachments get exactly ONE policy each, a SELECT for authenticated gated on
-- (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) (the Past digests page reads through the cookie client; the shape of
-- 20261111100000). sends has NO policy (who got what stays service-role only). Every write is service_role.
--
-- DEPLOY (RLS hard stop: owner go). Code tolerates the missing tables and registry rows (the cron skips), so the order is free: merge -> dry run
-- in begin; ...; rollback; -> owner go -> apply_migration -> verify pg_policies (one SELECT policy each on weeks + attachments, none on sends),
-- has_table_privilege for authenticated / service_role, both registry rows, and the unique index admin_notifications_stats_weekly_digest_dedupe_idx
-- on admin_notifications (pg_indexes).
-- BACKOUT (hand-run, not a migration):
--   DROP TABLE public.deployment_stat_digest_sends, public.deployment_stat_digest_weeks, public.deployment_stat_digest_attachments;
--   DELETE FROM public.notification_registry WHERE source = 'admin' AND key IN ('deployment_stats.weekly_digest', 'deployment_stats.weekly_digest_department');
--   DROP INDEX IF EXISTS public.admin_notifications_stats_weekly_digest_dedupe_idx;

CREATE TABLE public.deployment_stat_digest_weeks (
  week_start          date        NOT NULL,
  scope               text        NOT NULL,     -- 'owner' | 'deployment' | 'discipline' | 'hr' | 'accounting' | 'operations' (P15/P16)
  built_at            timestamptz NOT NULL DEFAULT now(),
  sunday_computed_at  timestamptz NOT NULL,
  covered_through     date        NULL,
  provisional         boolean     NOT NULL,
  figures             jsonb       NOT NULL,     -- { this: DigestFigure[], prev: DigestFigure[] } (Task 7)
  subject             text        NOT NULL,
  html                text        NOT NULL,
  text_body           text        NOT NULL,
  attachment          text        NULL CHECK (attachment IN ('attached', 'failed')),
  CONSTRAINT deployment_stat_digest_weeks_monday_chk CHECK (extract(isodow FROM week_start) = 1),
  CONSTRAINT deployment_stat_digest_weeks_covered_chk CHECK (covered_through IS NULL OR covered_through BETWEEN week_start AND week_start + 6),
  CONSTRAINT deployment_stat_digest_weeks_scope_chk CHECK (scope IN ('owner', 'deployment', 'discipline', 'hr', 'accounting', 'operations')),
  PRIMARY KEY (week_start, scope)
);

CREATE TABLE public.deployment_stat_digest_sends (
  week_start      date        NOT NULL,
  scope           text        NOT NULL,
  recipient_id    uuid        NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  to_email        text        NOT NULL,         -- the delivery ENVELOPE, frozen at the first claim (Codex R2 #1): every retry of this
  from_email      text        NOT NULL,         -- week x scope x recipient sends exactly this to/from, so the Idempotency-Key always
                                                -- carries the same request even if the profile email or RESEND_FROM_EMAIL changed
  claim_token     uuid        NULL,             -- NULL = released (a failed/paused attempt); the row and its envelope are kept
  claimed_at      timestamptz NULL,
  sent_at         timestamptz NULL,
  skipped_reason  text        NULL CHECK (skipped_reason IN ('inactive', 'opted_out', 'no_address', 'channel_off')),
  CONSTRAINT deployment_stat_digest_sends_state_chk CHECK (NOT (sent_at IS NOT NULL AND skipped_reason IS NOT NULL)),
  PRIMARY KEY (week_start, scope, recipient_id),
  FOREIGN KEY (week_start, scope) REFERENCES public.deployment_stat_digest_weeks (week_start, scope) ON DELETE RESTRICT
);

CREATE TABLE public.deployment_stat_digest_attachments (   -- P17 (written by Task 11): ONE immutable attachment DECISION per first-Monday week, failure included (Codex R1 #3)
  week_start      date        PRIMARY KEY CHECK (extract(isodow FROM week_start) = 1),
  month           text        NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status          text        NOT NULL CHECK (status IN ('attached', 'failed')),
  failure_reason  text        NULL CHECK (failure_reason IN ('render', 'too_large')),
  filename        text        NULL,
  pdf             bytea       NULL CHECK (pdf IS NULL OR octet_length(pdf) BETWEEN 1 AND 3145728),
  sha256          text        NULL,
  built_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deployment_stat_digest_attachments_shape_chk CHECK (
    (status = 'attached' AND pdf IS NOT NULL AND filename IS NOT NULL AND sha256 IS NOT NULL AND failure_reason IS NULL)
    OR (status = 'failed' AND pdf IS NULL AND filename IS NULL AND sha256 IS NULL AND failure_reason IS NOT NULL))
);

COMMENT ON TABLE public.deployment_stat_digest_weeks IS
  'Frozen weekly deployment-statistics digest, one row per Monday week and scope (owner or department). Immutable: written once by the Monday cron (service_role), read by admin-tier sessions on the Past digests page.';
COMMENT ON TABLE public.deployment_stat_digest_sends IS
  'Delivery record of the weekly digest: one row per week x scope x recipient with the frozen to/from envelope, the claim and the outcome. service_role only, no policy: who got what is never readable by a session.';
COMMENT ON TABLE public.deployment_stat_digest_attachments IS
  'One immutable monthly-PDF attachment decision per first-Monday week (attached with the stored bytes, or failed with a reason). Written by the Monday cron (service_role), read by admin-tier sessions for the Download link.';

ALTER TABLE public.deployment_stat_digest_weeks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deployment_stat_digest_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deployment_stat_digest_attachments ENABLE ROW LEVEL SECURITY;

CREATE POLICY deployment_stat_digest_weeks_read
  ON public.deployment_stat_digest_weeks FOR SELECT
  TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

CREATE POLICY deployment_stat_digest_attachments_read
  ON public.deployment_stat_digest_attachments FOR SELECT
  TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

-- Grants (h27, h29, h32): closed first, then the minimum. No DELETE anywhere (the rows are records), no UPDATE on weeks / attachments (immutable).
-- table-grant-ok: deployment_stat_digest_weeks — authenticated SELECT only (behind the one admin-tier policy); service_role SELECT + INSERT, never UPDATE/DELETE (what was emailed never changes); anon nothing.
REVOKE ALL ON public.deployment_stat_digest_weeks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.deployment_stat_digest_weeks TO authenticated;
GRANT SELECT, INSERT ON public.deployment_stat_digest_weeks TO service_role;

-- table-grant-ok: deployment_stat_digest_sends — no session role holds any privilege and there is no policy (who got what is service-role only); service_role SELECT, INSERT and UPDATE of the claim/outcome columns only (the frozen to_email / from_email never change), no DELETE.
REVOKE ALL ON public.deployment_stat_digest_sends FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE (claim_token, claimed_at, sent_at, skipped_reason) ON public.deployment_stat_digest_sends TO service_role;

-- table-grant-ok: deployment_stat_digest_attachments — authenticated SELECT only (behind the one admin-tier policy); service_role SELECT + INSERT, never UPDATE/DELETE (one immutable decision per week); anon nothing.
REVOKE ALL ON public.deployment_stat_digest_attachments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.deployment_stat_digest_attachments TO authenticated;
GRANT SELECT, INSERT ON public.deployment_stat_digest_attachments TO service_role;

-- Registry seed: both kinds. The owner kind goes to the owner; the department kind is read by the department-manager send (Task 10).
-- DATA ONLY; lib/notifications/__fixtures__/registry-audience.json mirrors it.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'deployment_stats.weekly_digest', 'Deployment statistics (weekly)',
   'Monday 08:00 (PHT): last week''s deployment numbers (workforce, IDOF, movements, exits, relievers) against the week before, with how far the roster import has covered them. Once per week per recipient.',
   'Deployment', 'low', false, true, ARRAY['email']::text[], false, '[{"t":"owner"}]'::jsonb, true, '2026-11-12'),
  ('admin', 'deployment_stats.weekly_digest_department', 'Deployment statistics (weekly, per department)',
   'Monday 08:00 (PHT): last week''s deployment numbers plus your department''s KPIs month to date, for department managers of Deployment, Discipline, HR, Accounting and Operations. Once per week per department.',
   'Deployment', 'low', false, true, ARRAY['email']::text[], false, '[{"t":"department_manager_global"}]'::jsonb, true, '2026-11-12')
ON CONFLICT (source, key) DO NOTHING;

-- The optional (user-switchable) kinds: the FULL current list (20261109150000) plus the two weekly-digest kinds, so a super admin / department
-- manager can opt out of their own copy in Settings and v_notification_center hides the in-app copy. The parity test reads the latest
-- migration's ARRAY[...] and compares it to OPTIONAL_NOTIFICATIONS (lib/guard-requests/types.ts). BACKOUT: re-create it from 20261109150000.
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
    'sa_payroll.day_flagged',
    'doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue',
    'deployment_stats.weekly_digest', 'deployment_stats.weekly_digest_department'
  ]::text[]
$$;
COMMENT ON FUNCTION public.optional_notification_kinds() IS
  'The OPTIONAL (user-switchable) notification kinds. Must equal OPTIONAL_NOTIFICATIONS in lib/guard-requests/types.ts (parity test: lib/notifications/__tests__/optional-kinds-parity.test.ts). A change ships as a new migration.';
REVOKE EXECUTE ON FUNCTION public.optional_notification_kinds() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.optional_notification_kinds() TO authenticated, service_role;

-- One in-app notice per digest week. publishInAppOnce (lib/deployment-stats/weekly-digest-send.ts) is SELECT-then-INSERT, so two overlapping cron
-- requests could both publish; this partial unique index turns the second INSERT into a 23505 that notifyAdmins swallows (the app then re-reads
-- and reports 'already'). Same shape as 20260520030600_admin_notifications_empty_pool_unique.sql; other kinds stay unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS admin_notifications_stats_weekly_digest_dedupe_idx
  ON public.admin_notifications ((payload->>'week_start'))
  WHERE type = 'deployment_stats.weekly_digest';

-- Postcondition (house pattern: 20261111100000). Problems accumulate and raise once.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  t        text;
  n        int;
  pol      record;
BEGIN
  FOREACH t IN ARRAY ARRAY['deployment_stat_digest_weeks', 'deployment_stat_digest_sends', 'deployment_stat_digest_attachments'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN
      problems := problems || format('RLS is off on %s', t);
    END IF;
    SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = t;
    IF n <> (CASE WHEN t = 'deployment_stat_digest_sends' THEN 0 ELSE 1 END) THEN
      problems := problems || format('%s has %s policies', t, n);
    END IF;
    FOR pol IN SELECT * FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      IF pol.cmd <> 'SELECT' OR pol.roles IS DISTINCT FROM '{authenticated}'::name[]
         OR coalesce(pol.qual, '') NOT LIKE '%is_active_user%' OR coalesce(pol.qual, '') NOT LIKE '%is_admin_tier%' THEN
        problems := problems || format('%s policy %s is not a SELECT for authenticated gated on is_active_user and is_admin_tier', t, pol.policyname);
      END IF;
    END LOOP;
    -- anon and PUBLIC (grantee 0) hold nothing; authenticated holds SELECT only (and not even that on sends).
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
               WHERE c.oid = format('public.%I', t)::regclass
                 AND (x.grantee IN ('anon'::regrole::oid, 0)
                      OR (x.grantee = 'authenticated'::regrole::oid AND (x.privilege_type <> 'SELECT' OR t = 'deployment_stat_digest_sends')))) THEN
      problems := problems || format('a session role holds a privilege beyond its allowance on %s', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute a, aclexplode(a.attacl) x
               WHERE a.attrelid = format('public.%I', t)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
                 AND x.grantee IN ('authenticated'::regrole::oid, 'anon'::regrole::oid, 0)) THEN
      problems := problems || format('column-level privileges for a session role on %s', t);
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM public.notification_registry
    WHERE source = 'admin' AND key IN ('deployment_stats.weekly_digest', 'deployment_stats.weekly_digest_department');
  IF n <> 2 THEN problems := problems || format('%s of 2 registry rows exist', n); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'admin_notifications'
                   AND indexname = 'admin_notifications_stats_weekly_digest_dedupe_idx'
                   AND indexdef LIKE '%UNIQUE%' AND indexdef LIKE '%week_start%' AND indexdef LIKE '%deployment_stats.weekly_digest%') THEN
    problems := problems || ARRAY['the in-app weekly digest unique index is missing or has the wrong shape'];
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'stats weekly digest migration: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
