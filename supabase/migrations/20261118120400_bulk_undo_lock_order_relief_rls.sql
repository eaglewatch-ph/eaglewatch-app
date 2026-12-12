-- Bulk undo locks the guard before the movement (#1713), bulk apply locks its guards in id order, returned_by becomes write-once and self-only for
-- session roles, and the relief coverage policies move to the admin tier (RLS batch B3 slice)
-- (PR 4b, migration E of 4b). Plan: docs/brainstorms/2026-11-11-stats-pr4b-relief-return-plan.md Task 13 (addenda F3, B4, B7, B10) and
-- "Owner decisions 2026-11-12 (B11)": X1 (bulk apply, change (c)) and X2 (the returned_by guard, change (d)).
--
-- ORDER: THIS MIGRATION MUST FOLLOW MIGRATION B (20261118120100): change (d) creates a trigger on guard_movement_reports.returned_by, the column B adds
-- (CREATE TRIGGER ... UPDATE OF returned_by fails loudly without it). It no longer "may go first". It does not depend on A, C or D.
-- ROLLBACK ORDER: the reverse. This file's step (d) (DROP TRIGGER, DROP FUNCTION, see ROLLBACK below) must be rolled back BEFORE migration B's column drop:
-- the trigger depends on returned_by, so DROP COLUMN returned_by fails while it exists (never answer that with CASCADE).
--
-- FOUR CHANGES (a)-(d) PLUS THE POLICIES (b), ONE TRANSACTION:
--
-- (a) public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[]) RETURNS integer.
--   Predecessor (the LIVE newest body, checked when this file was written): 20260812200000_exit_subreason_undo_and_attribution.sql:23-75.
--   That body locked each MOVEMENT row first (select ... for update) and only then updated the guard's EMPLOYEES row. gm_file_movement,
--   gm_commit_transition and bulk_apply_guard_movement (and the 4b functions gm_file_relief_coverage / gm_return_borrowed) lock the employee
--   first and the movement second, so a bulk undo racing a single-movement transition or filing on the same guard could meet 40P01 (#1713).
--   The replacement is that body VERBATIM except two additions:
--     1. before the loop, every guard the call can touch is locked in employees.id order:
--          select array_agg(e.id order by e.id) into v_locked from (select e.id from public.employees e
--           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
--           order by e.id for update) e;
--        (employee-then-movement, the order of every other writer; id order among the guards of one call);
--     2. inside the loop, right after the movement's own FOR UPDATE, a movement whose guard_id is not among the locked guards (it was edited
--        between the pre-lock read and its own lock, or its employee row is not visible to the caller) is REFUSED with SQLSTATE 55000 and the
--        constant message 'bulk undo: movement changed during the call, reload and try again'; the whole call rolls back. It is never answered by taking an employee lock
--        AFTER a movement lock, which would re-create the #1713 inversion. 55000 (object_not_in_prerequisite_state) is NOT retryable; every caller shows its
--        RPC error (employees/list/bulk-actions.ts, the three anomaly pages' actions.ts).
--   Movement processing order, the skip rule, the episode handling and the return value are unchanged.
--   WHAT THIS DOES AND DOES NOT PROVE (no "deadlock-safe" claim): after this file no path of this function takes an employee lock after a
--   movement lock, so the #1713 cycle (undo vs a single-movement transition or filing, each locking one employee and then the movement)
--   cannot form. BATCH-VS-BATCH: bulk_apply_guard_movement used to lock employees in CALLER-ARRAY order (20260602120000:69-71) while undo locks in id order, so
--   apply-vs-undo and apply-vs-apply batches over overlapping guards could meet 40P01. Change (c) below sorts the apply locks by id too, which
--   CLOSES that limit between these two functions (both now take their employee locks in employees.id order before any movement row). The lock order
--   is pinned by pgTAP TEXT assertions only (supabase/tests/bulk_undo_guard_movement.test.sql, bulk_apply_guard_movement.test.sql); RUNTIME
--   INTERLEAVINGS REMAIN UNPROVEN (owner decision O6; #1713's proposed verify:sql-arms barrier arm is not built), so nothing here claims the
--   functions are deadlock-free: other writers (single-movement transitions, imports, triggers' own locks) are not analysed by this file.
--   Header SETs carried exactly (h33): SECURITY INVOKER, SET search_path TO 'public' only, NO lock_timeout (the callers' error handling sees no
--   new SQLSTATE from a lock wait). ACL re-asserted (h28), equal to today's: REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated,
--   service_role.
--   Why 55000 and not 40001 (here and in (c)): a hand-raised 40001 is retried by PostgREST without bound (scripts/check-serialization-raise.mjs; the
--   dar_save_entry_locked storm of 2026-09), and this refusal is deterministic for a guard the caller cannot see through RLS on employees (the pre-lock
--   read misses it every time), so a retry would loop forever; 55000 is not retried, the user reloads and tries again. No serialization-raise opt-out.
--
-- (c) public.bulk_apply_guard_movement(p_guard_ids uuid[], p_movement_type text, p_effective_date date, p_reason text, p_detachment_id uuid,
--   p_expected_return date) RETURNS TABLE(o_guard_id uuid, o_movement_id uuid, o_applied boolean, o_skip_reason text, o_episode_closed_id uuid).
--   Predecessor (the LIVE newest body, checked when this file was written): 20260602120000_bulk_apply_guard_movement.sql:21-153 (no later
--   migration replaces the body; 20260806160400:10 pinned its search_path; 20260908020000 re-asserted the ACL).
--   The replacement is that body VERBATIM except two additions:
--     1. before the loop, every guard of p_guard_ids is locked in employees.id order (the same shape as (a)'s pre-lock:
--          select array_agg(e.id order by e.id) into v_locked from (select e.id from public.employees e
--           where e.id = any(p_guard_ids) order by e.id for update) e;
--        ), BEFORE any per-row work (validation raises touch no rows, so they stay first);
--     2. inside the loop, right after its own per-row employee lock (unchanged), a guard that is visible but NOT among the locked ones (its
--        employees row appeared between the pre-lock and that statement) is REFUSED with SQLSTATE 55000 and the constant message 'bulk apply: guard changed
--        during the call, reload and try again'; the whole call rolls back. Same reasoning as (a): the loop never takes an employee lock outside the pre-locked set. The
--        pre-lock and the per-row lock read the same p_guard_ids and employees.id is a primary key, so for existing rows the refusal cannot fire;
--        it is the fail-closed backstop for a concurrently inserted row.
--   Processing order (the caller's array order, a repeated guard is judged again against its new status), result row order, the duplicate / terminal /
--   illegal / no_detachment / blocking_tag / not_found skips and their reason texts, the episode capture and the P0001 argument raises are unchanged.
--   A guard the caller cannot lock under RLS is not in the pre-lock and still answers not_found. The per-row work also fires triggers (movement audit,
--   episode lifecycle) whose own locks are NOT part of this ordering and not analysed here.
--   Header SETs carried exactly (h33): SECURITY INVOKER (no SECURITY clause, as the original), SET search_path TO 'public' only (the 20260806160400 pin),
--   NO lock_timeout. ACL re-asserted (h28), equal to today's (20260908020000; docs/audits/2026-09-16-grant-drift catalog): REVOKE ALL FROM PUBLIC, anon;
--   GRANT EXECUTE TO authenticated, service_role.
--
-- (d) returned_by is WRITE-ONCE and SELF-ONLY for session roles (X2). Why: compute_deployment_stats (migration D) counts a Return-now flip as FILED when
--   the status-audit actor equals the loan's returned_by, so a signed-in admin could PATCH returned_by (raw PostgREST) to another account or erase it
--   and move who the report says returned a loan. A JWT-role block cannot work: gm_return_borrowed (B) is SECURITY INVOKER and writes
--   returned_by = auth.uid() in the admin's OWN session. So the guard is a trigger function public.guard_movement_reports_guard_returned_by(), SECURITY
--   INVOKER, SET search_path = public, pg_temp, branching on current_user like detachments_guard_sa_columns (invariant 17: INVOKER guards use
--   current_user; the JWT claim persists inside definer RPCs). Trigger: BEFORE INSERT OR UPDATE OF returned_by, returned_at ON guard_movement_reports FOR EACH ROW.
--   For a SESSION role (current_user authenticated or anon):
--     UPDATE that CHANGES returned_by: allowed only when OLD.returned_by IS NULL and NEW.returned_by = auth.uid() AND the same UPDATE takes
--       returned_at from NULL to a value (OLD.returned_at IS NULL AND NEW.returned_at IS NOT NULL: both writing branches of gm_return_borrowed set the
--       two together); every other change (to another account, a replacement of an existing stamp, a clear to NULL, a self-stamp of an open loan whose
--       returned_at stays NULL, a self-stamp of a loan that is already returned) = SQLSTATE 42501 with the fixed message 'returned_by may only be
--       stamped with your own account, once' (not P0001). An UPDATE that does not change the value (same value, NULL to NULL) passes.
--     UPDATE that CHANGES returned_at once it is set (R2-F1): OLD.returned_at IS NOT NULL AND NEW.returned_at IS DISTINCT FROM OLD.returned_at = 42501 with
--       the fixed message 'returned_at may not be changed once set'. Why: returned_at is otherwise freely writable by the admin tier, and without this rule
--       a self-stamped return could be RE-OPENED by a returned_at-only PATCH (the trigger would not even fire), leaving an OPEN loan carrying returned_by =
--       that admin; gm_return_borrowed writes returned_by = auth.uid() on an open loan, so every OTHER admin's Return now would then hit the write-once
--       rule (42501) and only the stamper, the nightly job or service_role could close it. It also stops a raw PATCH from moving a filed return's instant
--       or day in the statistics. No legitimate session-role writer does it: gm_return_borrowed writes WHERE returned_at IS NULL, gm_updatable_columns()
--       excludes both columns, the nightly job is DEFINER. NULL -> a value on an open loan (the shape of the nightly job) stays allowed.
--     INSERT: returned_by must be NULL; ANY value, even the caller's own uid, is 42501 (same message). Why: RLS 'gmv: insert own' checks only
--       submitted_by, so a supervisor could insert a pending on_duty_borrowed report pre-stamped with their own uid, and every later admin Return now
--       (gm_return_borrowed writes returned_by = the admin) would hit the write-once rule and fail with 42501. Nothing legitimate inserts a stamp.
--     INSERT (R3-F2): returned_at must be NULL as well (42501, message 'returned_at may not be set when a report is filed'): a loan born closed could never
--       be re-opened or corrected by an admin under the write-once rule above. Nothing legitimate inserts it as a session role: gm_return_borrowed and the
--       nightly job UPDATE, bulk_apply_guard_movement's INSERT names neither column, gm_file_movement inserts every non-null payload key (so a payload
--       carrying returned_at is judged by this INSERT rule: NULL only, 42501 otherwise) and no app payload carries it, fixtures run privileged.
--   NOT restricted: SECURITY DEFINER contexts (current_user = the owner; the nightly cron_return_due_borrowed writes returned_at only), service_role and
--   the migration / repair connection. EXECUTE: REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role (the repo's trigger-function
--   pattern; a trigger needs no EXECUTE from its caller).
--   REMAINING CAVEAT (accepted): a signed-in admin can still CLOSE an open loan by a raw PATCH that sets returned_at and returned_by = their OWN uid
--   together, without moving the guard (the shape gm_return_borrowed writes). The guard stops naming another account, replacing a stamp, erasing one,
--   re-opening or moving a closed loan's returned_at, stamping an open loan without closing it, pre-stamping a new report and filing one already closed; it is not a proof that the
--   guard was moved.
--   WRITER INVENTORY (every writer of returned_by / returned_at on guard_movement_reports, checked when this file was written):
--     returned_by:  gm_return_borrowed (B, 20261118120100:205,217, SECURITY INVOKER, auth.uid() in the admin's session, NULL -> self together with returned_at: ALLOWED, pinned by
--                     supabase/tests/gm_return_borrowed.test.sql and guard_movement_returned_by_guard.test.sql); gm_file_movement / gm_file_relief_coverage
--                     INSERTs (gm_file_movement accepts any guard_movement_reports column in the payload row, so a payload with returned_by is judged by
--                     the INSERT rule: NULL only); nothing else writes it. The app never writes it (lib/movements/payload.ts builds rows without it;
--                     borrowed/page.tsx only reads it).
--     returned_at:  gm_return_borrowed (B), cron_return_due_borrowed (C, DEFINER, returned_at only: unaffected), the replaced predecessors (3a's
--                     gm_return_borrowed 20261111210000:602 and the 2026-06 cron 20260603150100:32: returned_at only), the sql-arms / pgTAP fixtures
--                     (privileged connection). The trigger also fires for a returned_at-only write (UPDATE OF returned_by, returned_at) and refuses a change once it is set.
--     cancel / revert / every transition: gm_commit_transition, gm_apply_update and gm_cancel_loan_safely write only gm_updatable_columns(), which
--                     excludes returned_by and returned_at; a returned loan keeps both on cancel. bulk_undo_guard_movement DELETEs rows.
--     runbooks: docs/runbooks/2026-11-18-return-now-filed-rollback.sql only READS returned_by / returned_at (it restores compute_deployment_stats);
--                     the stats-import rollback runbooks INSERT movements with explicit column lists that name neither (privileged connection).
--   supabase/tests/guard_movement_returned_by_guard.test.sql pins the set of public functions that mention returned_by (a new writer fails it).
--
-- (b) The two literal-admin policies on public.dar_relief_coverage (docs/rls/admin-tier-baseline.json; every other policy on the table
--   already carries no admin literal) gate on the active admin tier. The LIVE policies (docs/rls/policies.snapshot.json before this file) are
--   NOT the 2026-05 originals: the active-user gate was wrapped around them later, so before this file they read
--     write_admin   USING / WITH CHECK  (SELECT is_active_user()) AND ((SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'])
--     select_scoped USING               (SELECT is_active_user()) AND (<admin literal> OR <supervisor EXISTS> OR <covering-supervisor EXISTS>)
--   and after this file only the admin literal atom is replaced by (SELECT public.is_admin_tier()); the active-user gate keeps wrapping
--   EVERYTHING (an inactive supervisor stays denied, exactly as today):
--     dar_relief_coverage_write_admin   (FOR ALL TO authenticated): DROP POLICY IF EXISTS + CREATE POLICY, USING and WITH CHECK both
--                                        (SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) (the B2 pattern, 20261030090000).
--     dar_relief_coverage_select_scoped (SELECT): ALTER POLICY, (SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR
--                                        <the two EXISTS branches, verbatim from 20260529010400_dar_rls_coverage_extend.sql:63-81>).
--   EFFECT: a super_admin or department_manager WITHOUT the injected literal `admin` can now read and write coverage rows (the mismatch with
--   gm_file_relief_coverage's is_admin_tier() gate, O26 / B4, is gone). Nobody else changes: an inactive account (admin or supervisor) was
--   already denied by the active-user gate and still is; supervisor and covering-supervisor access is unchanged. The INSERT / UPDATE
--   supervisor-or-coverage policies (20260529010400:160,180) are untouched. Today every elevated profile holds `admin`
--   (profiles_elevated_implies_admin), so for real accounts nothing changes in practice.
--   LOCKS: DROP / CREATE / ALTER POLICY take ACCESS EXCLUSIVE on dar_relief_coverage briefly (lock_timeout 2s below).
--   docs/rls/policies.snapshot.json and docs/rls/admin-tier-baseline.json are regenerated in the same PR (the two entries are removed).
--
-- APPLY: owner go for THIS migration, in chat. Dry run first inside begin; ... rollback; (execute_sql), then ONE apply_migration. Effect checks
-- (never the ledger): md5(pg_get_functiondef) and proconfig ({search_path=public}) and has_function_privilege (authenticated, service_role true;
-- anon false; no PUBLIC entry in proacl) for BOTH bulk_undo_guard_movement and bulk_apply_guard_movement (the apply body must contain
-- 'order by e.id for update' before 'foreach g in array' and the 55000 refusal, and no 40001 anywhere in either body); for guard_movement_reports_guard_returned_by: prosecdef false,
-- proconfig {search_path=public, pg_temp}, EXECUTE only for postgres / service_role, and pg_get_triggerdef(...) of the one trigger reads BEFORE INSERT OR
-- UPDATE OF returned_by, returned_at ... FOR EACH ROW; select policyname, qual, with_check from pg_policies where tablename = 'dar_relief_coverage' (the two
-- policies contain is_admin_tier and no ARRAY['admin'). Order: AFTER migration B (the returned_by column); independent of A, C, D. The dry run may also
-- read, read-only, how many guard_movement_reports rows have returned_by set (the guard never rewrites existing rows).
--
-- ROLLBACK (hand-run). (a) re-run the body of 20260812200000_exit_subreason_undo_and_attribution.sql:23-75 (CREATE OR REPLACE FUNCTION
-- public.bulk_undo_guard_movement ...) and the REVOKE/GRANT below. (c) re-run the body of 20260602120000_bulk_apply_guard_movement.sql:21-153 (CREATE OR
-- REPLACE FUNCTION public.bulk_apply_guard_movement ...), then ALTER FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)
-- SET search_path = 'public' and the same REVOKE/GRANT. (d) DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_returned_by ON
-- public.guard_movement_reports; DROP FUNCTION IF EXISTS public.guard_movement_reports_guard_returned_by(); (existing returned_by values are untouched). Do (d) BEFORE
-- migration B's column drop (B's header rollback step 3): the trigger depends on returned_by, and the full order is D's runbook, then (d), then the column; never CASCADE. (b) the two policies as they were LIVE before this file (the active-user gate
-- wrapped around the original literal), as statements:
--   DROP POLICY IF EXISTS dar_relief_coverage_write_admin ON public.dar_relief_coverage;
--   CREATE POLICY dar_relief_coverage_write_admin
--     ON public.dar_relief_coverage FOR ALL TO authenticated
--     USING (((SELECT public.is_active_user()) AND ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])))
--     WITH CHECK (((SELECT public.is_active_user()) AND ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])));
--
--   ALTER POLICY dar_relief_coverage_select_scoped ON dar_relief_coverage
--   USING (
--     (SELECT public.is_active_user()) AND (
--       ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) @> ARRAY['admin'::text])
--       OR EXISTS (
--         SELECT 1 FROM dar_entries de
--         JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
--         JOIN employees e ON e.id = ds.employee_id
--         WHERE de.id = dar_relief_coverage.dar_entry_id
--           AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
--       )
--       OR EXISTS (
--         SELECT 1 FROM dar_entries de
--         JOIN dar_supervisor_coverage cov ON cov.detachment_id = de.detachment_id
--         JOIN employees e ON e.id = cov.covering_employee_id
--         WHERE de.id = dar_relief_coverage.dar_entry_id
--           AND de.work_date BETWEEN cov.covering_from AND cov.covering_until
--           AND cov.revoked_at IS NULL
--           AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
--       )
--     )
--   );
--
-- admin-tier-ok: bulk_apply_guard_movement — checks no caller role itself (RLS on employees / guard_movement_reports judges every write); the has_blocking_tag() call is verbatim from the live body (20260602120000), and that helper's own legacy admin check is a separate RLS-batch item, not part of this change.
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created or replaced; it holds on a from-zero replay
-- exactly as on production.

-- ============================================================================================================
-- (a) bulk_undo_guard_movement: employees first (id order), then movements
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_count int := 0;
  v_locked uuid[];
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  -- #1713: lock every guard this call can touch, in id order, BEFORE any movement row (the employee-then-movement order of every other writer).
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
           order by e.id for update) e;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type
      into v_guard, v_prior_status, v_prior_det, v_mtype
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then continue; end if;

    -- A guard that was not locked above (edited between the read and this lock) is refused: never lock an employee after a movement.
    if v_guard is not null and v_guard <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk undo: movement changed during the call, reload and try again';
    end if;

    if v_prior_status is not null then
      if v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (c) bulk_apply_guard_movement: employees in id order before any per-row work
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(
  p_guard_ids       uuid[],
  p_movement_type   text,
  p_effective_date  date,
  p_reason          text,
  p_detachment_id   uuid,   -- target for assignment_order; ignored otherwise
  p_expected_return date    -- required for leave/discipline; null otherwise
)
returns table (
  o_guard_id          uuid,
  o_movement_id       uuid,
  o_applied           boolean,
  o_skip_reason       text,
  o_episode_closed_id uuid
)
language plpgsql
SET search_path TO 'public'
as $function$
declare
  v_actor       uuid := auth.uid();
  v_terminal    text[] := array['resigned','dismissed','backout','awol_permanent','deceased'];
  v_leave_from  text[] := array['on_duty','issued_assignment_order','reserve','floating','quarantine','on_lockdown','no_transportation'];
  v_assignable  text[] := array['on_duty','for_interview','for_ojt','new_guard','reserve'];
  v_requires_end boolean := p_movement_type in
    ('suspended','under_investigation','on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave');
  v_target      text := case when p_movement_type = 'assignment_order' then 'on_duty' else p_movement_type end;
  g       uuid;
  v_status text;
  v_det   uuid;
  v_legal boolean;
  v_dup   uuid;
  v_block boolean;
  v_eff_det uuid;
  v_epi   uuid;
  v_new   uuid;
  v_locked uuid[];
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  if p_movement_type not in
    ('resigned','dismissed','backout','assignment_order','suspended','under_investigation',
     'on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
  then raise exception 'movement type % not allowed for bulk apply', p_movement_type; end if;

  if coalesce(array_length(p_guard_ids, 1), 0) > 200 then
    raise exception 'too many guards (%) -- refine the filter to <= 200', array_length(p_guard_ids, 1);
  end if;
  if p_movement_type = 'assignment_order' and p_detachment_id is null then
    raise exception 'assignment_order requires a target detachment';
  end if;
  if v_requires_end and p_expected_return is null then
    raise exception 'this movement type requires an end date';
  end if;
  if p_expected_return is not null and p_expected_return < p_effective_date then
    raise exception 'end date must be on or after the effective date';
  end if;

  -- X1: lock every guard of this call in employees.id order BEFORE any per-row work (the order bulk_undo_guard_movement uses; the loop below
  -- keeps the caller's array order for processing and results). A guard the caller cannot see (RLS) is simply not locked, as before.
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id = any(p_guard_ids)
           order by e.id for update) e;

  foreach g in array p_guard_ids loop
    select e.status, e.detachment_id into v_status, v_det
      from public.employees e where e.id = g for update;

    -- A guard that is visible now but was not locked above (it appeared between the pre-lock and this statement) is refused: no unlocked-order lock.
    if found and g <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk apply: guard changed during the call, reload and try again';
    end if;

    if not found then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'not_found'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if v_status = any(v_terminal) then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'terminal'; o_episode_closed_id := null;
      return next; continue;
    end if;

    v_legal := case
      when p_movement_type = 'assignment_order' then v_status = any(v_assignable)
      when p_movement_type in ('on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
        then v_status = any(v_leave_from)
      when p_movement_type in ('suspended','under_investigation') then v_status <> p_movement_type
      else true   -- offboarding: any non-terminal
    end;
    if not v_legal then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'illegal:' || v_status; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then v_eff_det := p_detachment_id; else v_eff_det := v_det; end if;
    if v_eff_det is null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'no_detachment'; o_episode_closed_id := null;
      return next; continue;
    end if;

    select r.id into v_dup
      from public.guard_movement_reports r
     where r.guard_id = g and r.movement_type = p_movement_type
       and r.effective_date = p_effective_date and r.detachment_id = v_eff_det
       and r.duplicate_of is null
     order by r.created_at asc limit 1;
    if v_dup is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'duplicate'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then
      select public.has_blocking_tag(g) into v_block;
      if v_block then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'blocking_tag'; o_episode_closed_id := null;
        return next; continue;
      end if;
    end if;

    -- For offboarding, capture the open episode the status flip will CLOSE,
    -- so undo can reopen it (the lifecycle trigger would otherwise leave it
    -- closed + create a spurious new open episode).
    v_epi := null;
    if v_target = any(v_terminal) then
      select ep.id into v_epi from public.employee_employment_episodes ep
       where ep.employee_id = g and ep.exit_reason is null limit 1;
    end if;

    insert into public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date, expected_return,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, reviewer_notes
    ) values (
      g, p_movement_type, v_eff_det, p_effective_date,
      case when v_requires_end then p_expected_return else null end,
      v_actor, 'acknowledged', v_actor, now(), true,
      v_status, v_det, p_reason
    ) returning id into v_new;

    if p_movement_type = 'assignment_order' then
      update public.employees set status = 'on_duty', detachment_id = p_detachment_id where id = g;
    else
      update public.employees set status = v_target where id = g;
    end if;

    o_guard_id := g; o_movement_id := v_new; o_applied := true; o_skip_reason := null; o_episode_closed_id := v_epi;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) TO authenticated, service_role;

-- ============================================================================================================
-- (b) dar_relief_coverage policies: active admin tier instead of the literal
-- ============================================================================================================
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS dar_relief_coverage_write_admin ON public.dar_relief_coverage;
CREATE POLICY dar_relief_coverage_write_admin
  ON public.dar_relief_coverage FOR ALL TO authenticated
  USING (((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())))
  WITH CHECK (((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())));

-- dar_relief_coverage has no detachment_id / work_date columns; scope is via dar_entry_id -> dar_entries(detachment_id, work_date).
-- Only the admin literal atom changes (to the tier); the active-user gate still wraps every branch and the two EXISTS branches are 20260529010400:63-81 verbatim.
ALTER POLICY dar_relief_coverage_select_scoped ON dar_relief_coverage
USING (
  (SELECT public.is_active_user()) AND (
    (SELECT public.is_admin_tier())
    OR EXISTS (
      SELECT 1 FROM dar_entries de
      JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
      JOIN employees e ON e.id = ds.employee_id
      WHERE de.id = dar_relief_coverage.dar_entry_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    )
    OR EXISTS (
      SELECT 1 FROM dar_entries de
      JOIN dar_supervisor_coverage cov ON cov.detachment_id = de.detachment_id
      JOIN employees e ON e.id = cov.covering_employee_id
      WHERE de.id = dar_relief_coverage.dar_entry_id
        AND de.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND cov.revoked_at IS NULL
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    )
  )
);

-- ============================================================================================================
-- (d) guard_movement_reports.returned_by: write-once, self-only for session roles
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_movement_reports_guard_returned_by()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- service_role, migrations / repairs and every SECURITY DEFINER function (current_user = its owner) pass; a signed-in ('authenticated') or
  -- anonymous ('anon') caller is judged below. gm_return_borrowed is INVOKER, so its stamp reaches here as 'authenticated' with its own auth.uid().
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- a new row is never pre-stamped: the stamp belongs to the Return now that closes the loan (the INSERT policy only checks submitted_by)
    IF NEW.returned_by IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'returned_by may only be stamped with your own account, once';
    END IF;
    -- nor born closed (R3-F2): returned_at is write-once for a session role, so a loan inserted with returned_at set could never be re-opened or
    -- corrected by any admin afterwards (only service_role / a definer function); the Return now that closes a loan is an UPDATE
    IF NEW.returned_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'returned_at may not be set when a report is filed';
    END IF;
    RETURN NEW;
  END IF;
  -- returned_at is write-once for a session role (R2-F1): re-opening or moving a closed loan would leave an open loan carrying a returned_by stamp, which
  -- the write-once rule below then turns into a lock-out of every other admin's Return now. gm_return_borrowed writes WHERE returned_at IS NULL; the nightly
  -- job is DEFINER; nothing legitimate changes a set returned_at.
  IF OLD.returned_at IS NOT NULL AND NEW.returned_at IS DISTINCT FROM OLD.returned_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'returned_at may not be changed once set';
  END IF;
  -- NULL -> own uid is allowed only together with the closing of the loan (returned_at NULL -> a value), the shape of gm_return_borrowed's writes
  IF NEW.returned_by IS DISTINCT FROM OLD.returned_by
     AND NOT COALESCE(OLD.returned_by IS NULL AND NEW.returned_by = auth.uid()
                      AND OLD.returned_at IS NULL AND NEW.returned_at IS NOT NULL, false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'returned_by may only be stamped with your own account, once';
  END IF;
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_movement_reports_guard_returned_by() IS
  'Trigger guard (PR 4b E, X2): for a session role (current_user authenticated / anon) returned_by may change only from NULL to the caller''s own auth.uid() in the same UPDATE that sets returned_at from NULL to a value, returned_at cannot change once set, and INSERT must leave returned_by and returned_at NULL; anything else is 42501. SECURITY DEFINER contexts (the nightly job), service_role and migrations are not restricted. SECURITY INVOKER, branching on current_user (invariant 17).';

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
REVOKE ALL ON FUNCTION public.guard_movement_reports_guard_returned_by() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_guard_returned_by() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_returned_by ON public.guard_movement_reports;
CREATE TRIGGER trg_guard_movement_reports_guard_returned_by
  BEFORE INSERT OR UPDATE OF returned_by, returned_at ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_guard_returned_by();

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
-- replay-ok: reads the catalog only (pg_proc, aclexplode, pg_policies); no table rows are counted.
DO $verify_bulk_undo_relief_rls$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     constant regprocedure := 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure;
  v_def    text := pg_get_functiondef(v_fn);
  v_afn    constant regprocedure := 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure;
  v_adef   text := pg_get_functiondef(v_afn);
  v_gfn    constant regprocedure := 'public.guard_movement_reports_guard_returned_by()'::regprocedure;
  r        record;
  n_seen   int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || 'bulk_undo_guard_movement is not SECURITY INVOKER with exactly search_path=public'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    problems := problems || 'bulk_undo_guard_movement is not EXECUTE-able by exactly authenticated and service_role'::text;
  END IF;
  IF strpos(v_def, 'order by e.id for update') = 0
     OR strpos(v_def, 'order by e.id for update') > strpos(v_def, 'r.id = v_mid and r.review_status')
     OR strpos(v_def, '55000') = 0
     OR strpos(v_def, '40001') > 0 THEN
    problems := problems || 'bulk_undo_guard_movement does not lock the employees before the movement, lacks the 55000 refusal or contains 40001'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_afn AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || 'bulk_apply_guard_movement is not SECURITY INVOKER with exactly search_path=public'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_afn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_afn, 'EXECUTE')
     OR has_function_privilege('anon', v_afn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_afn AND x.grantee = 0) THEN
    problems := problems || 'bulk_apply_guard_movement is not EXECUTE-able by exactly authenticated and service_role'::text;
  END IF;
  IF strpos(v_adef, 'order by e.id for update') = 0
     OR strpos(v_adef, 'order by e.id for update') > strpos(v_adef, 'foreach g in array')
     OR strpos(v_adef, 'order by e.id for update') > strpos(v_adef, 'select e.status, e.detachment_id')
     OR strpos(v_adef, '55000') = 0
     OR strpos(v_adef, '40001') > 0 THEN
    problems := problems || 'bulk_apply_guard_movement does not lock the employees in id order before the loop, lacks the 55000 refusal or contains 40001'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_gfn AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'guard_movement_reports_guard_returned_by is not SECURITY INVOKER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF has_function_privilege('anon', v_gfn, 'EXECUTE') OR has_function_privilege('authenticated', v_gfn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_gfn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_gfn AND x.grantee = 0) THEN
    problems := problems || 'guard_movement_reports_guard_returned_by is not EXECUTE-able by service_role only (besides its owner)'::text;
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND NOT t.tgisinternal AND t.tgfoid = v_gfn AND t.tgenabled = 'O'
         AND pg_get_triggerdef(t.oid) LIKE '% BEFORE INSERT OR UPDATE OF returned_by, returned_at ON public.guard_movement_reports FOR EACH ROW%') <> 1 THEN
    problems := problems || 'guard_movement_reports does not have exactly one enabled BEFORE INSERT OR UPDATE OF returned_by, returned_at guard trigger'::text;
  END IF;
  FOR r IN SELECT policyname, qual, with_check FROM pg_policies
            WHERE schemaname = 'public' AND tablename = 'dar_relief_coverage'
              AND policyname IN ('dar_relief_coverage_write_admin', 'dar_relief_coverage_select_scoped') LOOP
    n_seen := n_seen + 1;
    IF r.qual NOT LIKE '%is_admin_tier%' OR r.qual NOT LIKE '%is_active_user%' OR r.qual LIKE '%ARRAY[''admin''%'
       OR coalesce(r.with_check, '') LIKE '%ARRAY[''admin''%' THEN
      problems := problems || ('policy ' || r.policyname || ' does not gate on the active admin tier or still names the admin literal')::text;
    END IF;
  END LOOP;
  IF n_seen <> 2 THEN
    problems := problems || 'dar_relief_coverage does not have exactly the two rewritten policies'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'bulk undo / relief coverage RLS postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_bulk_undo_relief_rls$;
