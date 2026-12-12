-- Resignation records PR 3b, part 3 (#2607 ruling f; owner 2026-11-29): the ROW GUARD on a Resignation movement the nightly run filed, and the episode
-- link that must not pick such a row up while it is still unapplied.
--
-- WHY. The run files a PENDING Resignation as the system actor. Guard Movement lets any admin-tier account with a Deployment classification act on any
-- movement, edit its type, flag it, undo it or delete it. For THESE rows that is wrong in six ways, each closed below (precedent: the roster-import return
-- guard, 20261105120000 section 5b, the same code shape):
--   (1) only Discipline / Deployment staff, super admins and department managers may act (resignation_sweep_actor_ok, 20270114100200): HR and medical
--       admins can acknowledge today's movements, not this one (owner 11-29: "not HR");
--   (2) only Acknowledge and Cancel exist: Flag APPLIES the exit like Acknowledge (isApplyingTransition), Withdraw belongs to the system filer, and an
--       acknowledged row can never go back to pending (the letter is dead once the exit is applied, so a pending row could never be acknowledged again;
--       Cancel is the way back);
--   (3) the guard, the type and the filer stay as filed, notes keep the "Auto-filed: last working day passed" prefix, nothing is deleted: the log keys
--       on the row id, and a retyped or re-attributed row would stop being the run's;
--   (4) an acknowledge is refused INSIDE the applying transaction unless the letter still says what the row was filed from (same filing, same cycle, same
--       last day, last day already past), and while a person's own waiting Resignation exists (two exits must never both apply);
--   (5) a movement-only acknowledge (a direct UPDATE under the "admin update" policy, or gm_commit_transition without the employee patch) is refused at
--       COMMIT: the movement, the guard's status and the headcount must change together;
--   (6) service_role may only do the run's own cleanup (pending -> withdrawn, needs_review -> cancelled, on an unapplied row): it can never acknowledge,
--       delete or re-identify a run row. Non-status writes by service_role pass, so merge_detachment (DEFINER, UPDATE detachment_id) still works.
-- A session with NO JWT claims (migrations, the owner's SQL) passes everything, as in the precedent. Rows the run did not file (people's rows) are
-- identified by the log (one index probe on movement_id = OLD.id) and untouched: their rules stay as they are.
--
-- THE COLUMN ALLOWLIST (a blocklist would silently admit the next column): for a session role, to_jsonb(NEW) minus the ordinary-edit columns minus the
-- transition columns must equal the same of OLD. Ordinary edits (no status change needed): effective_date, detachment_id, notes, exit_sub_reason,
-- desirable, reviewer_notes, expected_return, updated_at, edited_by, and the display-only licence_override_* columns (gm_commit_transition writes them in
-- a second statement after a licence override). The transition columns (review_status, applied_to_status, prior_status, prior_detachment_id,
-- reviewer_id, reviewed_at, cancelled_at, cancelled_by, cancel_reason, duplicate_of, applied_seq, and gm_updatable_columns() minus withdrawn_* and
-- resulting_movement_id, which no allowed edge writes) may change only TOGETHER with an allowed status edge. Checked 2026-11-29 against
-- gm_updatable_columns() / gm_apply_update (20261012100000, unchanged since) and the funnel's update objects (lib/movements/status-transitions.ts).
--
-- ROUND 1 (R1-B1/B2/B3): applied_to_status turns true only with the acknowledge itself (a parked or reset row never claims it); an acknowledge's
-- prior_status must equal the guard's status under the employee-row lock (the later Cancel restores from it); a session's cancel names its own
-- auth.uid() as cancelled_by (the run's dedupe reads it).
--
-- STATUS EDGES (session roles): pending -> acknowledged | cancelled | needs_review (the duplicate park inside the acknowledging user's own commit);
-- needs_review -> acknowledged | cancelled | pending; acknowledged -> cancelled. Everything else (Flag in any direction, Withdraw, Undo) is refused.
--
-- LOCK ARGUMENT. An applying change (-> acknowledged) takes the guard's employees row FOR UPDATE (a re-lock when gm_commit_transition already holds it,
-- its step 0; for any other path it makes the letter stable: movement -> employee order, 40P01 at worst against a concurrent commit, nothing
-- half-written), then the letter row FOR SHARE: every letter writer takes the employee row first (PR 1 wrapper), so a correction in flight holds the guard
-- and this check waits for it, then reads the corrected letter. The nightly run never waits on a row lock (SKIP LOCKED), so no cycle includes it.
-- Proof: scripts/sql-arms/20270114100300-resignation-overdue-movement-race.mjs (arms g1, g2 and the control).
--
-- THE COMMIT-TIME CHECK is a DEFERRABLE INITIALLY DEFERRED constraint trigger (precedent 20261005120000:486), queued only for rows the SYSTEM filed
-- (WHEN submitted_by = the system actor AND the notes carry the prefix: both kept for every run row by the guard above for session roles, the only ones the
-- check is about; the roster import's system rows and every person's row queue nothing: a queued
-- deferred event blocks any ALTER TABLE on guard_movement_reports later in the same transaction, which other tests and tools do), re-reading the row and the guard at commit:
-- acknowledged => applied_to_status true AND the guard is `resigned`; acknowledged -> cancelled => the guard is no longer terminal (the funnel's revert
-- put the prior status back). NB the funnel's cancel update leaves applied_to_status as it was, so the check does not ask for false there.
--
-- THE EPISODE LINK. _episode_lifecycle_on_status_change takes the newest non-cancelled/withdrawn/needs_review movement of the exit type within 60 days as
-- the episode's exit movement: a PENDING run row would be linked when the guard exits another way. It is INVOKER and cannot read the log (no grants), so
-- the exclusion keys on submitted_by + the notes prefix + applied_to_status (NULL-safe: a NULL-notes system movement must stay eligible).
--
-- BACKOUT: DROP both triggers and both functions; re-create _episode_lifecycle_on_status_change from 20260812200000. Nothing else changes.
-- replay-ok: no production-keyed assertion.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 1. The BEFORE UPDATE OR DELETE guard
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_resignation_sweep_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_prefix   constant text := 'Auto-filed: last working day passed';
  c_ordinary constant text[] := ARRAY['effective_date', 'detachment_id', 'notes', 'exit_sub_reason', 'desirable', 'reviewer_notes', 'expected_return',
                                      'updated_at', 'edited_by', 'licence_override_reason', 'licence_override_by', 'licence_override_at'];
  c_trans    constant text[] := ARRAY['review_status', 'applied_to_status', 'prior_status', 'prior_detachment_id', 'reviewer_id', 'reviewed_at',
                                      'cancelled_at', 'cancelled_by', 'cancel_reason', 'duplicate_of', 'applied_seq'];
  v_claims   text := nullif(current_setting('request.jwt.claims', true), '');
  v_role     text;
  v_log      public.resignation_overdue_movement_log%ROWTYPE;
  v_rec      public.employee_document_records%ROWTYPE;
  v_today    date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_estatus  text;
  v_n        jsonb;
  v_o        jsonb;
BEGIN
  -- no JWT claims at all (migrations, the owner's SQL) pass everything
  IF v_claims IS NULL THEN RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END; END IF;

  -- only a row the run filed (one index probe); people's rows keep today's rules
  SELECT * INTO v_log FROM public.resignation_overdue_movement_log l WHERE l.movement_id = OLD.id;
  IF NOT FOUND THEN RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END; END IF;

  v_role := coalesce(v_claims::json ->> 'role', '');

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
      USING ERRCODE = '42501';
  END IF;

  -- identity: never changes for anybody with claims (service_role included)
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.guard_id IS DISTINCT FROM OLD.guard_id
     OR NEW.movement_type IS DISTINCT FROM OLD.movement_type OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
      USING ERRCODE = '42501';
  END IF;

  -- service_role: only the run's own cleanup edges, on an unapplied row; every non-status write passes (merge_detachment)
  IF v_role = 'service_role' THEN
    IF NEW.review_status IS DISTINCT FROM OLD.review_status
       AND NOT (OLD.applied_to_status IS NOT TRUE
                AND ((OLD.review_status = 'pending' AND NEW.review_status = 'withdrawn')
                  OR (OLD.review_status = 'needs_review' AND NEW.review_status = 'cancelled'))) THEN
      RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- a session role (admin, anon, a role-less claim: fail closed): the notes keep the marker
  IF NEW.notes IS DISTINCT FROM OLD.notes AND (NEW.notes IS NULL OR NEW.notes NOT LIKE c_prefix || '%') THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
      USING ERRCODE = '42501';
  END IF;

  -- ... and only Discipline / Deployment staff, super admins and department managers act, on every change
  IF NOT public.resignation_sweep_actor_ok(auth.uid()) THEN
    RAISE EXCEPTION '%', 'resignation_sweep_actor: Only Discipline or Deployment staff can act on an auto-filed Resignation.'
      USING ERRCODE = '42501';
  END IF;

  -- the column allowlist: nothing outside the ordinary and the transition columns changes; the transition columns change only with a status edge
  v_n := to_jsonb(NEW) - c_ordinary;
  v_o := to_jsonb(OLD) - c_ordinary;
  IF (v_n - c_trans) IS DISTINCT FROM (v_o - c_trans)
     OR (v_n IS DISTINCT FROM v_o AND NEW.review_status IS NOT DISTINCT FROM OLD.review_status) THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.review_status IS DISTINCT FROM OLD.review_status THEN
    IF NOT ((OLD.review_status = 'pending' AND NEW.review_status IN ('acknowledged', 'cancelled', 'needs_review'))
         OR (OLD.review_status = 'needs_review' AND NEW.review_status IN ('acknowledged', 'cancelled', 'pending'))
         OR (OLD.review_status = 'acknowledged' AND NEW.review_status = 'cancelled')) THEN
      RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
        USING ERRCODE = '42501';
    END IF;

    -- applied_to_status turns true only with the acknowledge itself (or rides on acknowledged -> cancelled): a parked / reset row never claims it (R1-B1)
    IF NEW.applied_to_status IS TRUE AND OLD.applied_to_status IS NOT TRUE AND NEW.review_status <> 'acknowledged' THEN
      RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.applied_to_status IS TRUE AND NEW.review_status NOT IN ('acknowledged', 'cancelled') THEN
      RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
        USING ERRCODE = '42501';
    END IF;

    -- a cancel by a session names the person who cancelled: the run's dedupe reads cancelled_by (R1-B3)
    IF NEW.review_status = 'cancelled' AND NEW.cancelled_by IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
        USING ERRCODE = '42501';
    END IF;

    -- an applying change: the guard's row first (the lock order), then the letter, then what the letter says now
    IF NEW.review_status = 'acknowledged' THEN
      SELECT e.status INTO v_estatus FROM public.employees e WHERE e.id = OLD.guard_id FOR UPDATE;
      -- the snapshot the later Cancel restores from must be the guard's state under this lock (R1-B2)
      IF NEW.prior_status IS DISTINCT FROM v_estatus THEN
        RAISE EXCEPTION '%', 'resignation_sweep_row_locked: Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
          USING ERRCODE = '42501';
      END IF;
      SELECT * INTO v_rec FROM public.employee_document_records rec WHERE rec.id = v_log.document_record_id FOR SHARE;
      IF NOT FOUND
         OR NOT public.resignation_filing_live(v_rec)
         OR v_rec.filing_id IS DISTINCT FROM v_log.filing_id
         OR v_rec.overdue_cycle IS DISTINCT FROM v_log.overdue_cycle
         OR v_rec.expiry_date IS DISTINCT FROM v_log.last_day
         OR v_rec.expiry_date IS NULL OR v_rec.expiry_date >= v_today THEN
        RAISE EXCEPTION '%', 'resignation_sweep_row_stale: The resignation letter changed after this Resignation was filed. Check the letter; tonight''s run updates this movement.'
          USING ERRCODE = '22023';
      END IF;
      IF public.resignation_person_waiting(OLD.guard_id) THEN
        RAISE EXCEPTION '%', 'resignation_sweep_person_waiting: A Resignation filed by a person is waiting for this guard. Acknowledge that one; tonight''s run withdraws this movement.'
          USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_movement_resignation_sweep_guard ON public.guard_movement_reports;
CREATE TRIGGER trg_guard_movement_resignation_sweep_guard
  BEFORE UPDATE OR DELETE ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_resignation_sweep_guard();

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 2. The commit-time check: the movement, the guard's status and the headcount change together
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_resignation_sweep_applied()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claims  text := nullif(current_setting('request.jwt.claims', true), '');
  v_status  text;
  v_applied boolean;
  v_gstatus text;
BEGIN
  IF v_claims IS NULL THEN RETURN NULL; END IF;   -- migrations / owner SQL, as the guard above
  IF NOT EXISTS (SELECT 1 FROM public.resignation_overdue_movement_log l WHERE l.movement_id = NEW.id) THEN RETURN NULL; END IF;
  -- the state at COMMIT, not at the event: an acknowledge undone later in the same transaction is judged by its final state
  SELECT m.review_status, m.applied_to_status INTO v_status, v_applied FROM public.guard_movement_reports m WHERE m.id = NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT e.status INTO v_gstatus FROM public.employees e WHERE e.id = NEW.guard_id;
  IF (v_status = 'acknowledged' AND (v_applied IS NOT TRUE OR v_gstatus IS DISTINCT FROM 'resigned'))
     OR (v_status = 'cancelled' AND OLD.review_status = 'acknowledged' AND public.resignation_status_is_terminal(v_gstatus)) THEN
    RAISE EXCEPTION '%', 'resignation_sweep_row_not_applied: An auto-filed Resignation must change the guard''s status in the same step — use Acknowledge on Guard Movement.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_movement_resignation_sweep_applied ON public.guard_movement_reports;
CREATE CONSTRAINT TRIGGER trg_guard_movement_resignation_sweep_applied
  AFTER UPDATE OF review_status ON public.guard_movement_reports
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid AND NEW.notes LIKE 'Auto-filed: last working day passed%'
                     AND OLD.review_status IS DISTINCT FROM NEW.review_status)
  EXECUTE FUNCTION public.guard_movement_resignation_sweep_applied();

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 3. The episode link: an unapplied run row is never the episode's exit movement.
-- Whole body restated from 20260812200000:77 (the newest definition: no later file replaces it) with its SET; the one change is the added
-- NULL-safe exclusion in the exit-movement pick.
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_last_end     date;
  v_start        date;
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_exit_move_id uuid;
  v_exit_sub     text;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    SELECT m.id, m.exit_sub_reason
      INTO v_exit_move_id, v_exit_sub
      FROM public.guard_movement_reports m
     WHERE m.guard_id = NEW.id
       AND m.movement_type = NEW.status
       AND m.review_status NOT IN ('cancelled','withdrawn','needs_review')
       AND m.created_at >= now() - interval '60 days'
       AND NOT (m.submitted_by IS NOT DISTINCT FROM '00000000-0000-0000-0000-0000000005a5'::uuid
                AND coalesce(m.notes, '') LIKE 'Auto-filed: last working day passed%'
                AND m.applied_to_status IS NOT TRUE)
     ORDER BY (m.review_status IN ('acknowledged','deployed','borrowed')) DESC,
              m.created_at DESC
     LIMIT 1;

    UPDATE public.employee_employment_episodes
       SET end_date      = GREATEST(COALESCE(NEW.end_date, v_today_pht), start_date),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position,
           exit_movement_id = v_exit_move_id,
           exit_sub_reason  = v_exit_sub
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    SELECT max(end_date) INTO v_last_end
      FROM public.employee_employment_episodes
     WHERE employee_id = NEW.id
       AND exit_reason IS NOT NULL
       AND end_date IS NOT NULL;

    v_start := COALESCE(NEW.start_date, v_today_pht);

    IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
      v_start := GREATEST(v_today_pht, v_last_end + 1);
    END IF;

    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, v_start, 'movement');

    UPDATE public.employees
       SET end_date = NULL
     WHERE id = NEW.id AND end_date IS NOT NULL;
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 4. ACLs and the closing assertions
-- ---------------------------------------------------------------------------------------------------------------------------------------
COMMENT ON FUNCTION public.guard_movement_resignation_sweep_guard() IS
  'BEFORE UPDATE OR DELETE guard on guard_movement_reports for a Resignation the nightly run filed (#2607 ruling f): only Discipline / Deployment staff, super admins and department managers act (resignation_sweep_actor_ok); only Acknowledge and Cancel exist; guard, type and filer fixed; no delete; an acknowledge is refused unless the letter still says what the row was filed from and no person''s Resignation waits. service_role: only the run''s own withdraw / cancel of an unapplied row. No claims: passes. Trigger-only.';
COMMENT ON FUNCTION public.guard_movement_resignation_sweep_applied() IS
  'Deferred constraint-trigger function (#2607): at commit an acknowledged auto-filed Resignation must have applied the guard''s resigned status, and a cancelled one must have put the guard back to a non-terminal status. Trigger-only.';

REVOKE ALL ON FUNCTION public.guard_movement_resignation_sweep_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_movement_resignation_sweep_applied() FROM PUBLIC, anon, authenticated, service_role;

DO $post$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.guard_movement_resignation_sweep_guard()', 'public.guard_movement_resignation_sweep_applied()'] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE') OR has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'resignation sweep row guard: % must be EXECUTE for nobody (trigger-only)', f;
    END IF;
    IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = f::regprocedure) THEN
      RAISE EXCEPTION 'resignation sweep row guard: % must be SECURITY DEFINER with a pinned search_path', f;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND NOT t.tgisinternal
         AND t.tgname IN ('trg_guard_movement_resignation_sweep_guard', 'trg_guard_movement_resignation_sweep_applied')) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'trg_guard_movement_resignation_sweep_applied' AND t.tgdeferrable AND t.tginitdeferred)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'trg_guard_movement_resignation_sweep_guard' AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'resignation sweep row guard: both triggers must exist, the commit check deferred';
  END IF;
  IF NOT (SELECT p.proconfig @> ARRAY['search_path=public, extensions, pg_temp'] AND NOT p.prosecdef AND p.prosrc LIKE '%Auto-filed: last working day passed%'
            FROM pg_proc p WHERE p.oid = 'public._episode_lifecycle_on_status_change()'::regprocedure) THEN
    RAISE EXCEPTION 'resignation sweep row guard: the episode function keeps its SET and carries the exclusion';
  END IF;
END
$post$;
