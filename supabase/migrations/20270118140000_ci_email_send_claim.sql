-- Critical Incident: ONE email send at a time per incident (#2915).
--
-- Review (single + bulk) and every resend path used to check eligibility once and then send, so a resend could race a
-- review send, two resends could race each other, and a bulk resend could send a row that was reopened and re-reviewed after
-- the batch read it. Review and resend use different provider idempotency keys, so both emails went out.
--
-- This adds a shared per-incident send claim:
--   * sa_critical_incidents.email_send_claim / email_send_claimed_at: the holder's token and the DATABASE time it took the claim.
--     A claim older than 10 minutes (the lease) can be taken over: that is how a request that died mid-send stops blocking the row.
--     10 minutes = the same choice as DOC201_COMMIT_LEASE_MINUTES; server actions run under the page's 60 s maxDuration (300 s at
--     most anywhere in app/), and the sender itself stops attempting provider calls 2 minutes before the lease ends (lib/email.ts).
--   * sa_critical_incidents.review_id: the review GENERATION, a fresh uuid written by every successful review. reviewed_at cannot
--     serve (a bulk review stamps one batch-wide timestamp; legacy rows have NULL). Legacy rows keep NULL and match NULL.
--   * ci_claim_email_send(id, expected status, expected review_id [, check_last_emailed, expected last_emailed_at]) -> (outcome, token):
--     outcome is won | in_flight | changed | gone | denied. Only `won` carries a token. The claim stamps now() itself, so a takeover starts a
--     fresh lease. The status match is null-safe (a legacy row may have NULL status). "Resend to the same recipients" passes the
--     last_emailed_at it read the recipient snapshot at: a send that finished since replaces the snapshot, so that claim is `changed`.
--   * ci_release_email_send(id, token) -> boolean: clears the claim only while the token still matches.
--   * can_edit_reports_sa_section(): the database mirror of requireSectionEdit('reports-sa') / canEditSection (the server actions' gate).
--   * trg_ci_guard_email_send_claim: a user session needs the admin tier AND that edit right to set or change the three columns
--     (INSERT or UPDATE) (a read-only reports-sa admin is refused with 42501, on the RPCs too). It also refuses a status change
--     OUT of email_sent (a reopen) while a live claim (younger than the lease) is held and the same write does not clear it
--     (55006): reopen and a send in flight are mutually exclusive at the database write. A review rollback clears the claim in
--     the same UPDATE, so it passes; a crashed send stops blocking a reopen once the lease is over.
--   * a CHECK keeps the claim pair together.
--
-- NO POLICY CHANGE (docs/rls/policies.snapshot.json stays as is). Both functions are SECURITY INVOKER, so RLS and the guard apply to
-- the caller; each opens with an is_admin_tier() + can_edit_reports_sa_section() refusal. An admin-tier user whose profiles.roles lacks the literal 'admin' that the
-- UPDATE policy still checks matches nothing on the UPDATE: that is reported as `denied`, never as `in_flight`.
--
-- ROLLOUT. Additive and inert for old code (old writes never touch the three columns, reads ignore them). Apply BEFORE the merge of the
-- code that calls the functions. Idempotent end to end (ADD COLUMN IF NOT EXISTS, constraint guarded by pg_constraint, trigger DROP +
-- CREATE in a DO with lock_timeout, CREATE OR REPLACE), so the post-merge auto-apply may run it again. A review rollback leaves the
-- NEW review_id in place (safe either way: do not "restore" the old one). The reopen patch leaves review_id alone.
-- Rollback: code only; the schema stays. (DROP TRIGGER trg_ci_guard_email_send_claim ON public.sa_critical_incidents;
-- DROP FUNCTION public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz), public.ci_release_email_send(uuid, uuid),
-- public.ci_guard_email_send_claim(), public.can_edit_reports_sa_section(); ALTER TABLE public.sa_critical_incidents DROP COLUMN ... for the three columns.)

-- BEGIN CI EMAIL SEND CLAIM
DO $cols$ BEGIN
  -- lock_timeout is set INSIDE the DO (a top-level SET LOCAL is a no-op when the file is applied statement by statement).
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  ALTER TABLE public.sa_critical_incidents
    ADD COLUMN IF NOT EXISTS email_send_claim uuid,
    ADD COLUMN IF NOT EXISTS email_send_claimed_at timestamptz,
    ADD COLUMN IF NOT EXISTS review_id uuid;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.sa_critical_incidents'::regclass
       AND conname = 'sa_critical_incidents_email_send_claim_pair_chk'
  ) THEN
    ALTER TABLE public.sa_critical_incidents
      ADD CONSTRAINT sa_critical_incidents_email_send_claim_pair_chk
      CHECK ((email_send_claim IS NULL) = (email_send_claimed_at IS NULL));
  END IF;
END $cols$;

COMMENT ON COLUMN public.sa_critical_incidents.email_send_claim IS
  'Token of the request currently sending an email for this incident (review or resend); NULL = none. Set only by ci_claim_email_send, cleared by ci_release_email_send or the post-send snapshot. A claim older than 10 minutes can be taken over. #2915.';
COMMENT ON COLUMN public.sa_critical_incidents.email_send_claimed_at IS
  'Database time email_send_claim was taken (now() inside ci_claim_email_send); NULL exactly when email_send_claim is NULL.';
COMMENT ON COLUMN public.sa_critical_incidents.review_id IS
  'Review generation: a fresh uuid written by every successful review (single + bulk). A send only goes out for the generation its caller checked. NULL on legacy rows.';

-- Mirror of canEditSection(access, 'reports-sa') for the caller (auth.uid()): an active super_admin / department_manager, else a
-- classification with no all/write restriction on reports-sa (an unclassified admin cannot write): same rule as
-- can_edit_deployment_section() (20270115100300) for another section. SECURITY DEFINER because the caller may not read the matrix
-- rows it needs; it answers one yes/no about the caller only.
CREATE OR REPLACE FUNCTION public.can_edit_reports_sa_section()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'reports-sa' AND r.restricted_action IN ('all', 'write'))
         )
       )
  )
$fn$;
COMMENT ON FUNCTION public.can_edit_reports_sa_section() IS
  'Mirror of canEditSection(access, ''reports-sa'') for the caller (auth.uid()): active super_admin / department_manager, else a classification with no all/write restriction on reports-sa. Gates the Critical Incident send-claim functions and columns. #2915.';
REVOKE ALL ON FUNCTION public.can_edit_reports_sa_section() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_reports_sa_section() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ci_guard_email_send_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  -- INVOKER guard: branch on current_user, never the JWT claim (invariant 17). service_role and postgres pass; so does a
  -- SECURITY DEFINER caller. Only a PostgREST user session is checked. OLD is unassigned on INSERT, hence the TG_OP branch.
  -- The cheap column comparison runs first so the two gates are only evaluated when a guarded column is really being set.
  -- The gate is the admin tier AND the reports-sa edit right the server actions require (a read-only classification is refused).
  IF current_user = 'authenticated' THEN
    IF TG_OP = 'INSERT' THEN
      IF (NEW.email_send_claim IS NOT NULL OR NEW.email_send_claimed_at IS NOT NULL OR NEW.review_id IS NOT NULL)
         AND NOT (coalesce((SELECT public.is_admin_tier()), false) AND coalesce((SELECT public.can_edit_reports_sa_section()), false)) THEN
        RAISE EXCEPTION 'Only an admin who can edit Security Assistant reports can set the email send claim or review generation of a critical incident.'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF (NEW.email_send_claim IS DISTINCT FROM OLD.email_send_claim
          OR NEW.email_send_claimed_at IS DISTINCT FROM OLD.email_send_claimed_at
          OR NEW.review_id IS DISTINCT FROM OLD.review_id)
         AND NOT (coalesce((SELECT public.is_admin_tier()), false) AND coalesce((SELECT public.can_edit_reports_sa_section()), false)) THEN
        RAISE EXCEPTION 'Only an admin who can edit Security Assistant reports can change the email send claim or review generation of a critical incident.'
          USING ERRCODE = '42501';
      END IF;
      -- A reopen (status OUT of email_sent) while a send holds a live claim and the write leaves that claim in place. A review
      -- rollback clears the claim in the same UPDATE and passes; a claim older than the lease (a crashed send) no longer blocks.
      IF OLD.status = 'email_sent' AND NEW.status IS DISTINCT FROM OLD.status
         AND OLD.email_send_claim IS NOT NULL AND OLD.email_send_claimed_at >= now() - interval '10 minutes'
         AND NEW.email_send_claim IS NOT DISTINCT FROM OLD.email_send_claim THEN
        RAISE EXCEPTION 'An email for this incident is still being sent.' USING ERRCODE = '55006';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
COMMENT ON FUNCTION public.ci_guard_email_send_claim() IS
  'BEFORE INSERT OR UPDATE on sa_critical_incidents: in a user session only an admin-tier caller with the reports-sa edit right may set or change email_send_claim, email_send_claimed_at or review_id; a status change out of email_sent is refused (55006) while a live claim is held and kept. #2915, 20270118140000.';
REVOKE ALL ON FUNCTION public.ci_guard_email_send_claim() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  DROP TRIGGER IF EXISTS trg_ci_guard_email_send_claim ON public.sa_critical_incidents;
  CREATE TRIGGER trg_ci_guard_email_send_claim
    BEFORE INSERT OR UPDATE ON public.sa_critical_incidents
    FOR EACH ROW EXECUTE FUNCTION public.ci_guard_email_send_claim();
END $trg$;

-- The first (3-argument) shape of this function, for a database that ran an earlier draft of this file: two overloads would make
-- a PostgREST call with three named arguments ambiguous.
DO $drop$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  DROP FUNCTION IF EXISTS public.ci_claim_email_send(uuid, text, uuid);
END $drop$;

CREATE OR REPLACE FUNCTION public.ci_claim_email_send(
  p_incident_id uuid, p_expect_status text, p_expect_review_id uuid,
  p_check_last_emailed boolean DEFAULT false, p_expect_last_emailed_at timestamptz DEFAULT NULL
)
RETURNS TABLE (outcome text, token uuid)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_token   uuid;
  v_row     record;
  v_attempt int;
BEGIN
  IF NOT (coalesce((SELECT public.is_admin_tier()), false) AND coalesce((SELECT public.can_edit_reports_sa_section()), false)) THEN
    RAISE EXCEPTION 'Only an admin who can edit Security Assistant reports can claim an incident email send.' USING ERRCODE = '42501';
  END IF;

  FOR v_attempt IN 1..2 LOOP
    -- The claim. now() is the DATABASE clock and is stamped on EVERY win, so a takeover starts a fresh lease and a third sender
    -- right after it sees `in_flight`. Only a row still in the status and review generation the caller checked can be claimed
    -- (null-safe: a legacy row may have NULL status), and, for a replay of the last recipients, still carrying the snapshot it read.
    UPDATE public.sa_critical_incidents c
       SET email_send_claim = gen_random_uuid(), email_send_claimed_at = now()
     WHERE c.id = p_incident_id
       AND c.deleted_at IS NULL
       AND c.status IS NOT DISTINCT FROM p_expect_status
       AND c.review_id IS NOT DISTINCT FROM p_expect_review_id
       AND (NOT p_check_last_emailed OR c.last_emailed_at IS NOT DISTINCT FROM p_expect_last_emailed_at)
       AND (c.email_send_claim IS NULL OR c.email_send_claimed_at < now() - interval '10 minutes')
    RETURNING c.email_send_claim INTO v_token;
    IF FOUND THEN
      RETURN QUERY SELECT 'won'::text, v_token;
      RETURN;
    END IF;

    -- Nothing matched: say why, from one RLS-visible read.
    SELECT c.deleted_at, c.status, c.review_id, c.last_emailed_at, c.email_send_claim, c.email_send_claimed_at
      INTO v_row
      FROM public.sa_critical_incidents c
     WHERE c.id = p_incident_id;
    IF NOT FOUND OR v_row.deleted_at IS NOT NULL THEN
      RETURN QUERY SELECT 'gone'::text, NULL::uuid;
      RETURN;
    END IF;
    IF v_row.status IS DISTINCT FROM p_expect_status OR v_row.review_id IS DISTINCT FROM p_expect_review_id
       OR (p_check_last_emailed AND v_row.last_emailed_at IS DISTINCT FROM p_expect_last_emailed_at) THEN
      RETURN QUERY SELECT 'changed'::text, NULL::uuid;
      RETURN;
    END IF;
    IF v_row.email_send_claim IS NOT NULL AND v_row.email_send_claimed_at >= now() - interval '10 minutes' THEN
      RETURN QUERY SELECT 'in_flight'::text, NULL::uuid;
      RETURN;
    END IF;
    -- Matching and unclaimed (or the claim expired) yet the UPDATE matched nothing: either the claim was released between the
    -- two statements (the retry wins it), or RLS refused the UPDATE (e.g. an admin-tier user whose profiles.roles lacks the
    -- literal 'admin' the UPDATE policy checks): after the retry that is `denied`, not `in_flight`.
  END LOOP;
  RETURN QUERY SELECT 'denied'::text, NULL::uuid;
END;
$fn$;
COMMENT ON FUNCTION public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz) IS
  'Take the one-send-at-a-time claim on a critical incident for the caller''s status + review generation (and, when p_check_last_emailed, the last_emailed_at snapshot revision it read). Returns won (+token) | in_flight | changed | gone | denied. SECURITY INVOKER (RLS + guard apply); admin tier with the reports-sa edit right only. #2915.';
REVOKE ALL ON FUNCTION public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.ci_release_email_send(p_incident_id uuid, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  IF NOT (coalesce((SELECT public.is_admin_tier()), false) AND coalesce((SELECT public.can_edit_reports_sa_section()), false)) THEN
    RAISE EXCEPTION 'Only an admin who can edit Security Assistant reports can release an incident email send claim.' USING ERRCODE = '42501';
  END IF;
  -- Token-fenced: a sender whose claim was taken over (lease expired) clears nothing of the new holder's.
  UPDATE public.sa_critical_incidents c
     SET email_send_claim = NULL, email_send_claimed_at = NULL
   WHERE c.id = p_incident_id AND c.email_send_claim = p_token;
  RETURN FOUND;
END;
$fn$;
COMMENT ON FUNCTION public.ci_release_email_send(uuid, uuid) IS
  'Clear the email send claim on a critical incident, only while the caller''s token still matches. Returns whether a row was cleared. SECURITY INVOKER; admin tier with the reports-sa edit right only. #2915.';
REVOKE ALL ON FUNCTION public.ci_release_email_send(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ci_release_email_send(uuid, uuid) TO authenticated;

-- Postcondition: the whole unit is in place (every problem reported at once).
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'sa_critical_incidents'
     AND column_name IN ('email_send_claim', 'email_send_claimed_at', 'review_id');
  IF v_n <> 3 THEN problems := problems || format('expected 3 new columns, found %s', v_n); END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sa_critical_incidents'::regclass
                  AND conname = 'sa_critical_incidents_email_send_claim_pair_chk' AND contype = 'c') THEN
    problems := problems || 'claim pair CHECK missing'::text;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.sa_critical_incidents'::regclass
                  AND tgname = 'trg_ci_guard_email_send_claim' AND tgenabled = 'O') THEN
    problems := problems || 'guard trigger missing or disabled'::text;
  END IF;

  IF NOT has_function_privilege('authenticated', 'public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE') THEN
    problems := problems || 'ci_claim_email_send ACL wrong'::text;
  END IF;
  IF to_regprocedure('public.ci_claim_email_send(uuid, text, uuid)') IS NOT NULL THEN
    problems := problems || 'the 3-argument ci_claim_email_send overload still exists'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.can_edit_reports_sa_section()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.can_edit_reports_sa_section()', 'EXECUTE')
     OR has_function_privilege('public', 'public.can_edit_reports_sa_section()', 'EXECUTE') THEN
    problems := problems || 'can_edit_reports_sa_section ACL wrong'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.ci_release_email_send(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ci_release_email_send(uuid, uuid)', 'EXECUTE') THEN
    problems := problems || 'ci_release_email_send ACL wrong'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20270118140000_ci_email_send_claim: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END CI EMAIL SEND CLAIM
