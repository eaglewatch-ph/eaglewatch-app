-- supabase/migrations/20261207100001_own_site_write_scope.sql
-- SA + supervisor OWN-SITE WRITES, batch C (docs/plans/2026-11-16-sa-scope-batch-c-own-site-writes.md, Task 1 + Revision 3). Writes follow the read
-- scope of #2101 / #2167:
--   A1  deviation_actions: read scoped   -> admin tier OR own-scope detachment (no submitter arm, no role-wide supervisor arm). Issue #2118.
--   A2  deviation_actions                -> no session INSERT / UPDATE / DELETE any more (grants + insert policy removed); the ONLY write path is the new guarded
--                                           SECURITY DEFINER public.record_deviation_action(...) (service_role keeps its own table grants).
--   B3  viewer_coverage_windows()        -> the caller's non-revoked coverage windows as aligned tuples (the app builds per-row cover rights).
--   R3-3 guard_soundoffs.filed_on_behalf -> provenance marker, TRUE when staff file for a guard (createGuardSoundoffAsSA). Never a function
--                                           of the filer's CURRENT roles. R1-B1 / R1-F1: DERIVED server-side by a BEFORE INSERT OR UPDATE OF guard_id,
--                                           submitted_by trigger for session callers below the admin tier (a client-chosen value is never evidence).
--   B4  guard_soundoffs UPDATE / DELETE  -> admin tier OR (submitted_by = caller AND NOT filed_on_behalf); USING + WITH CHECK on UPDATE, so a
--                                           session writer can neither touch a staff-filed row nor flip the marker.
--
-- record_deviation_action(p_deviation_key, p_detachment_id, p_row_date, p_guard_id, p_client_kind, p_action_type, p_reason) RETURNS TABLE(id, guard_id)
--   SECURITY DEFINER, VOLATILE, search_path = ''. Order of checks (fixed, data-free messages; the caller maps by SQLSTATE):
--     1. caller active (is_active_user + a real auth.uid(): the service role has none) else 42501
--     2. validation 22023: key, detachment (a NULL detachment is refused for everyone, even the admin tier), row date, action type, reason
--        (`reason` / `approved` need a non-blank reason, trimmed, <= 2,000 chars)
--     3. role 42501: admin tier OR (approved -> supervisor; reason / for_discipline -> sa or supervisor). Self-approval stays allowed (owner 11-16).
--     4. scope 42501: admin tier OR p_detachment_id in viewer_scope_detachment_ids(); coverers get nothing.
--     5. identity P0002: the deviation must EXIST at that detachment on that day, for that guard, under that key, in the readers the page
--        itself uses; guard / detachment / category / kind are taken from the SERVER row, never from the arguments:
--          warning:duty:%  -> get_current_duty_streaks(array[det], guard, 5, ...) as non_compliance_view's duty_warnings (streak 5 or 6,
--                             latest_work_date = row date, key text identical); stored kind = 'day_' || streak (day_5 / day_6, the payload
--                             IAS prefill copies), category 'warning'
--          anything else   -> non_compliance_rows(array[det], date, date, client_kind, guard) where row_key + detachment + guard (IS NOT
--                             DISTINCT FROM) + row_date match; several physical rows may share a key (two late starts one day, DS/NS
--                             uir-lacking): limit 1 ordered by row_uid (all of them carry the same guard / detachment / category / kind)
--      The readers run INSIDE the definer body (RLS bypassed), which is why scope (4) is checked first; the function returns only the new row's
--      id and the server-resolved guard id, or an error code. The readers' own auth.uid()-based gates still apply to the caller.
--
-- viewer_coverage_detachment_ids() already exists (20261201100000 section 5): no argument, returns uuid[] (distinct detachments of ALL the
-- caller's non-revoked coverage rows; '{}' unless active sa/supervisor). Not recreated here.
--
-- DEPLOY: migration FIRST (owner's go), merge the same day. Until the app deploys, the OLD app's session insert into deviation_actions fails
-- with a permission error for EVERY role including the admin tier (0 deviation writes in the last 30 days on prod). guard_soundoffs.filed_on_behalf
-- needs no backfill: prod has 0 staff-filed-for-another rows (the 2 admin-tier rows are admin anyway); the column default false keeps every
-- existing submitter right of a plain guard.
--
-- ROLLBACK (app revert first; then, in this order):
--   drop trigger if exists guard_soundoffs_derive_filed_on_behalf_trg on public.guard_soundoffs;
--   drop function if exists public.guard_soundoffs_derive_filed_on_behalf();
--   drop policy if exists "guard_soundoffs: submitter or admin update" on public.guard_soundoffs;
--   create policy "guard_soundoffs: submitter or admin update" on public.guard_soundoffs
--     as permissive for update to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))))
--     with check ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))));
--   drop policy if exists "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs;
--   create policy "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs
--     as permissive for delete to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))));
--   alter table public.guard_soundoffs drop column if exists filed_on_behalf;      -- after the two policies above no longer name it
--   drop function if exists public.viewer_coverage_windows();
--   drop function if exists public.record_deviation_action(text, uuid, date, uuid, text, text, text);
--   grant insert, update, delete on public.deviation_actions to authenticated;     -- the migration granted SELECT, INSERT; the local replay also held UPDATE, DELETE (arwd, no policy for them)
--   create policy "deviation_actions: insert by role" on public.deviation_actions
--     as permissive for insert to authenticated
--     with check ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) AND (((action_type = 'approved'::text) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text])) OR ((action_type = ANY (ARRAY['reason'::text, 'for_discipline'::text])) AND (( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'admin'::text, 'supervisor'::text]))))));
--   drop policy if exists "deviation_actions: read scoped" on public.deviation_actions;
--   create policy "deviation_actions: read scoped" on public.deviation_actions
--     as permissive for select to authenticated
--     using ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text]) OR (submitted_by = ( SELECT auth.uid() AS uid)) OR ((( SELECT profiles.roles
--      FROM profiles
--     WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['sa'::text]) AND (detachment_id IN ( SELECT ds.detachment_id
--      FROM (detachment_supervisors ds
--        JOIN employees e ON ((e.id = ds.employee_id)))
--     WHERE (e.user_id = ( SELECT auth.uid() AS uid))))))));

set local lock_timeout = '10s';

-- 1. A1: deviation_actions read scope. Admin tier or the caller's own detachments (own supervisions + own store assignments + head clients);
--    null-detachment rows are admin only; no submitter arm (a former-site action stops being readable after reassignment).
drop policy if exists "deviation_actions: read scoped" on public.deviation_actions;
create policy "deviation_actions: read scoped" on public.deviation_actions
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
    )
  );

-- 2. A2: no session insert. SELECT stays; service_role keeps its own grants (discipline-cases writes ias_record_id through it).
drop policy if exists "deviation_actions: insert by role" on public.deviation_actions;
revoke insert, update, delete on public.deviation_actions from authenticated;   -- UPDATE / DELETE were granted but never had a policy (admit nobody)

create or replace function public.record_deviation_action(
  p_deviation_key text, p_detachment_id uuid, p_row_date date, p_guard_id uuid,
  p_client_kind text, p_action_type text, p_reason text)
returns table (id uuid, guard_id uuid)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid      uuid := auth.uid();
  v_reason   text := nullif(btrim(p_reason), '');
  v_tier     boolean;
  v_roles    text[];
  v_guard    uuid;
  v_det      uuid;
  v_category text;
  v_kind     text;
  v_found    boolean := false;
begin
  -- 1. caller. The service role has no auth.uid(): it has its own table grant and never goes through this function.
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 2. validation (fixed messages; nothing from the arguments is echoed)
  if p_deviation_key is null or btrim(p_deviation_key) = '' or p_detachment_id is null or p_row_date is null
     or p_action_type is null or p_action_type not in ('reason', 'for_discipline', 'approved')
     or (p_action_type in ('reason', 'approved') and v_reason is null)
     or char_length(coalesce(v_reason, '')) > 2000 then
    raise exception 'Invalid deviation action' using errcode = '22023';
  end if;

  -- 3. role. Self-approval stays allowed (owner 2026-11-16).
  v_tier := (select public.is_admin_tier());
  select coalesce(p.roles, '{}'::text[]) into v_roles from public.profiles p where p.id = v_uid;
  if not (v_tier
          or (p_action_type = 'approved' and v_roles && array['supervisor']::text[])
          or (p_action_type in ('reason', 'for_discipline') and v_roles && array['sa', 'supervisor']::text[])) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 4. scope: the readers below bypass RLS, so the caller's sites are checked first. Coverers have no arm here.
  if not (v_tier or p_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 5. identity: the deviation row must exist here, for this guard, that day, under that key; the stored values are the server's.
  if p_deviation_key like 'warning:duty:%' then
    select s.guard_id, s.detachment_id, 'warning'::text, 'day_' || s.current_duty_streak::text
      into v_guard, v_det, v_category, v_kind
      from public.get_current_duty_streaks(array[p_detachment_id], p_guard_id, 5, null, null, null) s
     where s.current_duty_streak in (5, 6)
       and s.detachment_id = p_detachment_id
       and s.guard_id is not null and s.guard_id is not distinct from p_guard_id
       and s.latest_work_date = p_row_date
       and 'warning:duty:' || s.guard_id::text || ':' || to_char(s.latest_work_date, 'YYYY-MM-DD') = p_deviation_key
     limit 1;
    v_found := found;
  else
    select r.guard_id, r.detachment_id, r.category, r.kind
      into v_guard, v_det, v_category, v_kind
      from public.non_compliance_rows(array[p_detachment_id], p_row_date, p_row_date, p_client_kind, p_guard_id) r
     where r.row_key = p_deviation_key
       and r.detachment_id = p_detachment_id
       and r.guard_id is not distinct from p_guard_id
       and r.row_date = p_row_date
     order by r.row_uid
     limit 1;
    v_found := found;
  end if;
  if not v_found then
    raise exception 'Deviation not found' using errcode = 'P0002';
  end if;

  return query
    insert into public.deviation_actions
      (deviation_key, action_type, reason, submitted_by, guard_id, detachment_id, deviation_category, deviation_kind)
    values
      (p_deviation_key, p_action_type, v_reason, v_uid, v_guard, v_det, v_category, v_kind)
    returning public.deviation_actions.id, public.deviation_actions.guard_id;
end;
$fn$;
revoke execute on function public.record_deviation_action(text, uuid, date, uuid, text, text, text) from public, anon;
grant execute on function public.record_deviation_action(text, uuid, date, uuid, text, text, text) to authenticated, service_role;

-- 3. B3: viewer_coverage_windows(): the caller's non-revoked coverage windows as aligned tuples (the window arrays of 20261201100000 are aligned
--    only inside one snapshot). Same gate as viewer_coverage_detachment_ids(); covering_until is NOT NULL on the table (no open-ended window).
create or replace function public.viewer_coverage_windows()
returns table (detachment_id uuid, covering_from date, covering_until date)
language sql
stable
security definer
set search_path = ''
as $fn$
  select c.detachment_id, c.covering_from, c.covering_until
    from public.dar_supervisor_coverage c
    join public.employees e on e.id = c.covering_employee_id
   where c.revoked_at is null
     and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
     and (select public.is_active_user())
     and exists (select 1 from public.profiles p
                  where p.id = (select auth.uid()) and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
   order by c.detachment_id, c.covering_from, c.covering_until, c.id
$fn$;
revoke execute on function public.viewer_coverage_windows() from public, anon;
grant execute on function public.viewer_coverage_windows() to authenticated, service_role;

-- 4. R3-3 / B4: provenance marker, its server-side derivation and the two policies. A submitter can neither update a staff-filed row nor set the
--    marker on their own (WITH CHECK demands NOT filed_on_behalf on the NEW row too). The marker is not trusted as sent (R1-B1 / R1-F1): the BEFORE
--    trigger below derives it for session callers below the admin tier, so a staff member cannot forge an insert for another guard with the marker
--    false, nor re-point an own report to another guard (the derived TRUE then fails the UPDATE WITH CHECK). createGuardSoundoffAsSA still sends true.
alter table public.guard_soundoffs add column if not exists filed_on_behalf boolean not null default false;
comment on column public.guard_soundoffs.filed_on_behalf is
  'TRUE when staff (sa / supervisor) filed this row for a guard (createGuardSoundoffAsSA). A filer keeps no submitter right on it: edits go through the own-site / cover rules, never submitted_by.';

drop policy if exists "guard_soundoffs: submitter or admin update" on public.guard_soundoffs;
create policy "guard_soundoffs: submitter or admin update" on public.guard_soundoffs
  as permissive for update to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or (submitted_by = (select auth.uid()) and not filed_on_behalf)
    )
  )
  with check (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or (submitted_by = (select auth.uid()) and not filed_on_behalf)
    )
  );

drop policy if exists "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs;
create policy "guard_soundoffs: submitter or admin delete" on public.guard_soundoffs
  as permissive for delete to authenticated
  using (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or (submitted_by = (select auth.uid()) and not filed_on_behalf)
    )
  );

-- Derivation. DEFINER (reads profiles / employees whatever the caller's RLS says), search_path pinned; the decision keys on the JWT claims (auth.uid(),
-- is_admin_tier(), auth.role()), never current_user, because a DEFINER guard sees the caller's claims (CLAUDE.md invariant 17).
--   service role / no auth.uid() (migrations, crons, createAdminClient)  -> the value as sent
--   admin tier                                                            -> the value as sent (admins may change the marker)
--   UPDATE that leaves guard_id and submitted_by alone                    -> the value as sent (the UPDATE policy still refuses a flip)
--   everyone else                                                         -> TRUE when the caller holds an ACTIVE sa / supervisor profile and guard_id is not
--                                                                            one of the caller's own employee ids, else FALSE (a plain guard keeps today's
--                                                                            submitter right, even over a row filed for another guard)
create or replace function public.guard_soundoffs_derive_filed_on_behalf()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_uid   uuid := auth.uid();
  v_staff boolean;
  v_own   boolean;
begin
  if v_uid is null or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.guard_id is not distinct from old.guard_id and new.submitted_by is not distinct from old.submitted_by then
    return new;
  end if;

  select exists (select 1 from public.profiles p
                  where p.id = v_uid and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
    into v_staff;
  select exists (select 1 from public.employees e
                  where e.id = new.guard_id
                    and (e.user_id = v_uid or v_uid = any (e.linked_user_ids)))
    into v_own;
  new.filed_on_behalf := v_staff and not v_own;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_derive_filed_on_behalf() from public, anon, authenticated;

drop trigger if exists guard_soundoffs_derive_filed_on_behalf_trg on public.guard_soundoffs;
create trigger guard_soundoffs_derive_filed_on_behalf_trg
  before insert or update of guard_id, submitted_by, filed_on_behalf on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_derive_filed_on_behalf();
