-- supabase/migrations/20270119110000_report_review_column_update.sql
-- #2715: a reviewer's session may write only the review / audit columns of an extension or undertime claim, not the claim itself.
--
-- WHY. The UPDATE policies "duty_ext: sa admin update" and "undertime: sa admin update" (20261216090200_rls_b3a_u3_time_reports.sql) decide WHICH rows an active sa / supervisor /
-- admin-tier session may update, and the tables grant UPDATE on every column. So a hand-made PATCH could rewrite soundoff_id, store_id, detachment_id, guard_id, work_date or the
-- hours. The worst case: `soundoff_id = null` unlinks a claim from its sound-off (20270115100000 allows a clear, because the FK's ON DELETE SET NULL cascade is one); the report trigger
-- (20270105110500) then returns early and edit_guard_soundoff_locked (20270105110300) no longer sees `report_linked`, so the sound-off's post can be changed while the claim keeps the
-- old store and hours (forbidden by the 2026-11-28 owner decision).
--
-- WHAT. For public.duty_extensions and public.undertime_reports: REVOKE the table-wide UPDATE from authenticated and anon, then GRANT UPDATE on the seven review / audit columns the
-- session-client app paths send (duty-gaps-actions.ts: reviewExtension / reviewUndertime write review_status, reviewer_id, reviewed_at, reviewer_notes; the admin audit-approve actions write
-- review_status, audit_notes, audited_at, audited_by_user_id). The policies are unchanged (no DROP POLICY): they keep choosing the rows. SELECT / INSERT grants are untouched; the
-- reviewer's `.eq('review_status', ...)` filter and `.select('id')` read columns the session already holds SELECT on. service_role and the table owner keep every privilege.
--
-- OTHER WRITERS, CHECKED (none needs a column outside the seven): the bulk review / bulk audit / unmanned-post actions use createAdminClient (service_role); recalc_deviations_for_detachment
-- is SECURITY DEFINER; merge_detachment is SECURITY DEFINER and service_role-only; the report triggers write NEW.store_id inside the statement (a trigger's change to a row is not
-- privilege-checked); the ON DELETE SET NULL cascade on soundoff_id runs as the table owner; every other UPDATE of these tables in supabase/migrations is a one-time repair.
-- The report triggers and the editing guards stay as defence in depth against service_role / owner writes.
--
-- WHY GRANTS AND A GUARD. Invariant 17 (docs/agent-guide/architecture.md#a17) warns that a column GRANT is a no-op here: that holds when it is ADDED on top of the table-wide UPDATE
-- `authenticated` gets from the old default ACL (20260530010100 hit exactly that). This file REVOKEs the table-wide UPDATE first, so the column list is the whole privilege
-- (supabase/tests/report_review_column_update.test.sql proves the 42501 denials). A grant says WHICH columns, not WHAT VALUES, so the seven columns themselves still need a rule (R1):
--   * R1-B1: audit-approve (denied -> audited_approved, audit_notes / audited_at / audited_by_user_id) is an ADMIN action (the app refuses an sa or a supervisor), but the UPDATE policies
--     admit sa and supervisor, so a hand-made PATCH could audit-approve a denial and name another user as the auditor;
--   * R1-B2: the app decides only a still-pending row (the review actions filter review_status = 'pending'), but the policies do not look at the previous status, so a second
--     reviewer's PATCH could overwrite a final decision, reset it to pending or replace its reviewer;
--   * R1-B3: every review action calls requireSectionEdit('manhour'), which turns an admin whose classifications are all write-restricted on that section away, but the policies admit
--     any active admin-tier profile.
-- GUARD. guard_report_review_session_writes, a BEFORE INSERT OR UPDATE ROW trigger on both tables, judges a SESSION write (current_user = 'authenticated'); it allows exactly
--   * an insert as pending with the other six review / audit columns null (R2-B1: the INSERT policies only check submitted_by, so a guard could file a claim already approved);
--   * a decision: review_status pending -> approved / denied with reviewer_id = auth.uid() and the audit columns left alone, by an active sa / supervisor, or an active admin-tier
--     profile that may edit the 'manhour' section (the predicate of 20270116101800 / canEditSection: super_admin and department_manager always, any other admin needs one
--     classification with no 'all' or 'write' restriction on 'manhour');
--   * an audit-approve: review_status denied -> audited_approved with audited_by_user_id = auth.uid(), a non-blank audit_notes and the decision columns left alone, by an admin-tier profile that may edit
--     'manhour' only (an sa or a supervisor never; the app's audit-approve filters review_status = 'denied');
-- and stamps reviewed_at with now() on a decision and audited_at with greatest(now(), reviewed_at) on an audit-approve, whatever the session sent (R2-B2; R3-B2: never before the denial);
-- and refuses (42501, a fixed message) any other change of the seven columns. A write that changes none of them passes (the grants already keep every other column out).
-- INVOKER, not DEFINER (invariant 17): current_user is the role that ran the statement, so service_role, postgres and a SECURITY DEFINER writer (recalc_deviations_for_detachment,
-- merge_detachment) run as another role and are not judged, and neither is the ON DELETE SET NULL cascade (it runs as the table owner). The report triggers of
-- 20270105110500 only assign NEW inside the statement and write no other row, so they never reach this guard. The guard reads public.profiles and admin_section_restrictions as the
-- caller (both are readable by the caller's own row / by every authenticated session); an unreadable or inactive profile is refused. Pinned search_path; a trigger needs no EXECUTE
-- grant, so EXECUTE is revoked from public, anon and authenticated.
--
-- ORDER: no app change is needed (no session-client path writes another column or another transition: reviewExtension / reviewUndertime decide a pending row as the caller, the audit-approve actions
-- move a denied row as an admin); any time after 20270119100000. An old app is unaffected.
-- ROLLBACK: drop trigger guard_report_review_session_trg on public.duty_extensions; drop trigger guard_report_review_session_trg on public.undertime_reports; drop function public.guard_report_review_session_writes();
--           GRANT UPDATE ON public.duty_extensions, public.undertime_reports TO authenticated;  (the table-wide grant; column grants may stay, they are then redundant)

set local lock_timeout = '5s';

-- BEGIN REPORT REVIEW COLUMN UPDATE
REVOKE UPDATE ON public.duty_extensions   FROM authenticated, anon;
REVOKE UPDATE ON public.undertime_reports FROM authenticated, anon;

GRANT UPDATE (review_status, reviewer_id, reviewed_at, reviewer_notes, audit_notes, audited_at, audited_by_user_id)
  ON public.duty_extensions   TO authenticated;
GRANT UPDATE (review_status, reviewer_id, reviewed_at, reviewer_notes, audit_notes, audited_at, audited_by_user_id)
  ON public.undertime_reports TO authenticated;

-- The guard (see the header). Branches on current_user (INVOKER), so only a session write is judged.
create or replace function public.guard_report_review_session_writes()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $guard$
declare
  v_uid   uuid := auth.uid();
  v_roles text[];
  v_cls   text[];
  v_admin boolean;
  v_edit  boolean;
begin
  if current_user <> 'authenticated' then
    return new;  -- service_role, postgres, the table owner and SECURITY DEFINER writers are not judged
  end if;
  -- R2-B1: a session files a claim as pending with no review / audit data (the INSERT policies only check submitted_by); it cannot file one already decided
  if tg_op = 'INSERT' then
    if new.review_status = 'pending'
       and new.reviewer_id is null and new.reviewed_at is null and new.reviewer_notes is null
       and new.audit_notes is null and new.audited_at is null and new.audited_by_user_id is null then
      return new;
    end if;
    raise exception 'report_review_refused' using errcode = '42501';
  end if;
  if new.review_status     is not distinct from old.review_status
     and new.reviewer_id        is not distinct from old.reviewer_id
     and new.reviewed_at        is not distinct from old.reviewed_at
     and new.reviewer_notes     is not distinct from old.reviewer_notes
     and new.audit_notes        is not distinct from old.audit_notes
     and new.audited_at         is not distinct from old.audited_at
     and new.audited_by_user_id is not distinct from old.audited_by_user_id then
    return new;  -- no review column changes
  end if;

  select p.roles, p.admin_classifications into v_roles, v_cls
    from public.profiles p where p.id = v_uid and p.status = 'active';
  if v_roles is null then
    raise exception 'report_review_refused' using errcode = '42501';
  end if;
  v_admin := public.has_admin_tier_role(v_roles);
  -- the manhour section edit of an admin-tier caller (inlined canEditSection, as 20270116101800); sa / supervisor are not narrowed (requireSectionEdit passes them)
  v_edit := case when v_admin then
      v_roles && array['super_admin', 'department_manager']::text[]
      or exists (select 1 from unnest(v_cls) as cls(c)
                  where not exists (select 1 from public.admin_section_restrictions r
                                     where r.classification = cls.c and r.section_key = 'manhour' and r.restricted_action in ('all', 'write')))
    else v_roles && array['sa', 'supervisor']::text[] end;
  if v_edit is not true then
    raise exception 'report_review_refused' using errcode = '42501';
  end if;

  -- a decision: a still-pending row, decided as the caller, the audit columns left alone; the decision time is the server's (R2-B2)
  if old.review_status = 'pending' and new.review_status in ('approved', 'denied')
     and new.reviewer_id = v_uid
     and new.audit_notes        is not distinct from old.audit_notes
     and new.audited_at         is not distinct from old.audited_at
     and new.audited_by_user_id is not distinct from old.audited_by_user_id then
    new.reviewed_at := now();
    return new;
  end if;
  -- an audit-approve: admin tier only, a denied row, audited as the caller with a non-blank reason (R2-B3), the decision columns left alone; the audit time is the server's (R2-B2)
  if v_admin and old.review_status = 'denied' and new.review_status = 'audited_approved'
     and new.audited_by_user_id = v_uid
     -- a letter or digit (a positive rule: whitespace and every invisible / direction / format mark alone are refused, whatever the Unicode version); the app checks the same /[\p{L}\p{N}]/u
     -- U+115F, U+1160, U+3164, U+FFA0 (Hangul fillers) are the only default-ignorable code points classed as letters, so they are removed first
     and regexp_replace(new.audit_notes, '[' || chr(4447) || chr(4448) || chr(12644) || chr(65440) || ']', '', 'g') ~ '[[:alnum:]]'
     and new.reviewer_id    is not distinct from old.reviewer_id
     and new.reviewed_at    is not distinct from old.reviewed_at
     and new.reviewer_notes is not distinct from old.reviewer_notes then
    -- never earlier than the denial it overturns (greatest ignores a null reviewed_at)
    new.audited_at := greatest(now(), old.reviewed_at);
    return new;
  end if;
  raise exception 'report_review_refused' using errcode = '42501';
end
$guard$;
revoke all on function public.guard_report_review_session_writes() from public, anon, authenticated;

drop trigger if exists guard_report_review_session_trg on public.duty_extensions;
create trigger guard_report_review_session_trg before insert or update on public.duty_extensions
  for each row execute function public.guard_report_review_session_writes();
drop trigger if exists guard_report_review_session_trg on public.undertime_reports;
create trigger guard_report_review_session_trg before insert or update on public.undertime_reports
  for each row execute function public.guard_report_review_session_writes();

DO $post$
DECLARE
  t   text;
  col text;
  r   record;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.duty_extensions', 'public.undertime_reports'] LOOP
    -- the seven review / audit columns are updatable by a session, the rest are not (service_role / owner keep everything)
    FOR r IN
      SELECT a.attname::text AS col, a.attname::text = ANY (ARRAY['review_status', 'reviewer_id', 'reviewed_at', 'reviewer_notes', 'audit_notes', 'audited_at', 'audited_by_user_id']) AS want
        FROM pg_attribute a
       WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
      IF has_column_privilege('authenticated', t, r.col, 'UPDATE') IS DISTINCT FROM r.want THEN
        RAISE EXCEPTION '%: authenticated UPDATE on column % is % (expected %)', t, r.col, has_column_privilege('authenticated', t, r.col, 'UPDATE'), r.want;
      END IF;
      IF has_column_privilege('anon', t, r.col, 'UPDATE') THEN
        RAISE EXCEPTION '%: anon holds UPDATE on column %', t, r.col;
      END IF;
    END LOOP;
    FOREACH col IN ARRAY ARRAY['review_status', 'reviewer_id', 'reviewed_at', 'reviewer_notes', 'audit_notes', 'audited_at', 'audited_by_user_id'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = t::regclass AND attname = col AND attnum > 0 AND NOT attisdropped) THEN
        RAISE EXCEPTION '%: review column % does not exist', t, col;
      END IF;
    END LOOP;
    IF NOT has_table_privilege('service_role', t, 'UPDATE') THEN
      RAISE EXCEPTION '%: service_role lost UPDATE', t;
    END IF;
    IF NOT has_table_privilege('authenticated', t, 'SELECT') OR NOT has_table_privilege('authenticated', t, 'INSERT') THEN
      RAISE EXCEPTION '%: authenticated lost SELECT or INSERT', t;
    END IF;
  END LOOP;
  -- the policies stay: they choose the rows, the column grants choose what may change
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('duty_extensions', 'undertime_reports') AND cmd = 'UPDATE') <> 2 THEN
    RAISE EXCEPTION 'expected exactly the two report UPDATE policies to be kept';
  END IF;
END
$post$;
-- the guard is attached to both tables
DO $post2$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['duty_extensions', 'undertime_reports'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = ('public.' || t)::regclass AND g.tgname = 'guard_report_review_session_trg' AND NOT g.tgisinternal AND g.tgenabled = 'O') THEN
      RAISE EXCEPTION '%: guard_report_review_session_trg is missing or disabled', t;
    END IF;
  END LOOP;
END
$post2$;
-- END REPORT REVIEW COLUMN UPDATE
