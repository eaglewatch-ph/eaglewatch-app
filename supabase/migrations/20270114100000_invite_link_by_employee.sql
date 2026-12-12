-- #2740: a training invite links its login by the invite's employee_id, so an employee with NO guard code (a head-office or in-process
-- hire) can self-link through an invite sent to their own address. Until now link_profile_via_training_invite re-found the employee by
-- guard code + full name through link_profile_via_guard_code and answered 'error' for a code-less employee (the app swallowed it and
-- the person stayed pending until an admin linked them by hand).
--
-- Owner decision (2026-11-28): the invited address is the proof. The invite RPC does NOT check the name, and does not use the
-- profile_link rate limiter (the 256-bit token plus the invited-login gate already bound it; a refused redemption writes nothing).
-- Owner decision (2026-11-28, R4-b): a placeholder employee row is never linked through an invite (answer 'no_match').
--
-- 1. public._link_profile_to_employee(p_uid, p_emp_id): the linking rules extracted from link_profile_via_guard_code
--    (20261230100300) as they stood AFTER the employee lookup and the name check: pending-profile precondition, employee lock (terminal
--    statuses refused), the invited employee's user_id held by another login (name_mismatch), the login already on another employee
--    (already_linked_elsewhere), roster-title rank -> class -> default position, SA / supervisor held for an admin (needs_admin_link,
--    nothing written), employment_type, employee + profile update. SECURITY INVOKER with a pinned search_path and NO grant to any API
--    role: only the two definer functions below (which run it as their owner) reach it.
-- 2. link_profile_via_guard_code(text, text): first half unchanged (upsert, profile lock, already_active, limiter, inactive, blank
--    code, code lookup ordered by start_date desc LIMIT 1 FOR UPDATE, name check), then the helper. Outcomes identical. Its grants are
--    restated: authenticated lost EXECUTE in 20270111100800 and is NEVER re-granted here (CREATE OR REPLACE keeps the ACL; it is
--    revoked explicitly anyway). The helper's body carries the already_linked_elsewhere rule the existing body-marker test looks for in
--    this function, so the marker is kept as a comment here.
-- 3. link_profile_via_training_invite(text): everything through the active-caller branch is unchanged (R4-B1 invited login only, R4-B2
--    invite locked FOR UPDATE and consumed in the same transaction, R1-B1/R2-B1/R5-B1 active callers, R1-B2 clock_timestamp()). New:
--    (a) a placeholder invited employee (or a vanished one) answers no_match, nothing written, invite untouched; the flag is read INSIDE
--        the block on the employee row locked FOR UPDATE (after the profile lock, before the helper), so a concurrent flip to
--        placeholder cannot be missed;
--    (b) a PL/pgSQL block (a subtransaction): create the caller's missing profile provisionally (same (id, email) default as the linker's
--        upsert), lock it, refuse a non-pending status, lock the employee and refuse a placeholder, call the helper; every refusal except
--        needs_admin_link raises the private
--        SQLSTATE EWT05 ('invite_link_refused'), which rolls back the provisional profile, the profile lock and any employee lock, so a
--        refusal writes nothing. The handler catches ONLY that sqlstate (any other error propagates and aborts the call);
--    (c) 'needs_admin_link' keeps the provisional profile (an admin cannot link a login that has no profiles row) and the invite stays
--        live: after an admin links the account, the next click consumes it through the active-holder branch;
--    (d) 'linked' sets consumed_at in the same transaction, outside the block; the answer carries invite_employee_id and masks any
--        other employee id (one-line guard; the helper only ever returns the invited id).
--    A profile created and activated by a concurrent call between the active check and the block's read answers already_active; after
--    the block (the rollback released the profile lock) the profile and the invited employee are locked again and read fresh: still
--    active, the holder of the invited employee consumes the invite and any other login expires it, so a live invite never outlasts an
--    active login; no longer active (an admin reset it meanwhile), nothing is touched, the invite stays live and the answer is 'error'.
--
-- Not changed: handle_new_user. When the invited address is on exactly one employee and the login is new, handle_new_user's email
-- auto-link (20261230100300, header (f)) activates the account at account creation, SA / supervisor roles included; the SA /
-- supervisor hold and the occupied-primary refusal therefore bind the invite RPC step, not the whole invite journey.
--
-- Lock order: invite -> profile -> employee; nothing locks a profile or employee and then a training_invites row. Known 40P01 paths
-- (HR form, trg_revoke_account_on_offboard, sync_accessibility_on_account_link, an HR employee delete cascading to training_invites)
-- are now reachable by a code-less invite: Postgres aborts one side and nothing is half-written. A redemption that loses is discarded
-- by app/auth/callback/route.ts, which redirects to /dashboard/training; middleware then routes by profile state (/profile-setup or
-- /pending). Support symptom: signed in but not linked; click the invite link again.
--
-- Additive and backward compatible: no signature changes, every outcome the invite path now returns already reached the app, the app is
-- unchanged. Normal auto-apply after merge; no apply-after-deploy marker.

create or replace function public._link_profile_to_employee(p_uid uuid, p_emp_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $function$
declare
  v_prof_status  text;
  v_emp_id       uuid;
  v_emp_type     text;
  v_emp_user_id  uuid;
  v_emp_position text;
  v_emp_employment text;
  v_title        text;
  v_title_class  text;
  v_new_position text;
  v_eff_position text;
  v_new_employment text;
begin
  -- the caller holds this lock already (same mode); the helper still insists the profile is pending
  select status into v_prof_status from public.profiles where id = p_uid for no key update;
  if v_prof_status is distinct from 'pending' then
    raise exception 'link_precondition';
  end if;

  select id, employee_type, user_id, position, employment_type
    into v_emp_id, v_emp_type, v_emp_user_id, v_emp_position, v_emp_employment
  from public.employees
  where id = p_emp_id
    and status not in ('dismissed','backout','resigned','awol_permanent','deceased')
  for update;

  if v_emp_id is null then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  -- the employee's primary slot is held by another login
  if v_emp_user_id is not null and v_emp_user_id <> p_uid then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  -- already_linked_elsewhere: the login already belongs to ANOTHER employee: never put it on a second one
  -- (see trg_employees_one_holder_per_account).
  if exists (select 1 from public.employees o
              where o.id <> v_emp_id and (o.user_id = p_uid or o.linked_user_ids @> array[p_uid])) then
    return jsonb_build_object('outcome', 'already_linked_elsewhere', 'employee_id', v_emp_id);
  end if;

  -- Highest-ranking detachment-roster title this person holds (pickSupervisoryTitle; legacy spellings canonicalised first).
  select t.title into v_title
  from (select case btrim(ds.position)
                 when 'Asst. Detachment Commander' then 'Assistant Detachment Commander'
                 when 'Detachment Head'            then 'Detachment Commander'
                 else btrim(ds.position)
               end as title
          from public.detachment_supervisors ds
         where ds.employee_id = v_emp_id
           and ds.position is not null
           and btrim(ds.position) <> '') t
  order by case t.title
             when 'Detachment Commander'           then 0
             when 'Assistant Detachment Commander' then 1
             when 'Supervisor'                     then 2
             when 'Supervisor Reliever'            then 3
             when 'Safety Marshal'                 then 4
             when 'CCTV'                           then 5
             when 'Security Assistant'             then 6
             else 99
           end,
           t.title
  limit 1;

  -- Class of that title (POSITION_TO_TYPE); an unknown title falls back to the stored type, i.e. it is kept (as in TS).
  v_title_class := case
                     when v_title is null then null
                     when v_title in ('Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever') then 'supervisor'
                     when v_title in ('Security Guard', 'Reliever', 'Safety Marshal', 'CCTV') then 'guard'
                     when v_title = 'Security Assistant' then 'sa'
                     when v_title in ('Administrator', 'Department Manager', 'Super Admin', 'Perf Test Fixture') then 'office'
                     else v_emp_type
                   end;

  -- The position a BLANK one is filled with: the roster title when its class equals the stored type, else the stored-type default.
  v_new_position := case
                      when v_title is not null and v_title_class = v_emp_type then v_title
                      when v_emp_type = 'guard'      then 'Security Guard'
                      when v_emp_type = 'sa'         then 'Security Assistant'
                      when v_emp_type = 'supervisor' then 'Supervisor'
                      else null
                    end;

  -- R1-B4 / R2-B2: an SA or supervisor is left for an admin (nothing written): a self-service link never hands out their roles
  if v_emp_type in ('sa', 'supervisor') then
    return jsonb_build_object('outcome', 'needs_admin_link', 'employee_id', v_emp_id);
  end if;

  v_eff_position := coalesce(nullif(btrim(coalesce(v_emp_position, '')), ''), v_new_position);
  v_new_employment := case
                        when v_eff_position is not null
                          then case when v_eff_position in ('Administrator', 'Department Manager', 'Super Admin', 'Perf Test Fixture')
                                    then 'office_employee' else 'field_employee' end
                        when v_emp_type = 'office' then 'office_employee'
                        else 'field_employee'
                      end;

  update public.employees
     set user_id = p_uid,
         position = case
                      when (v_emp_position is null or btrim(v_emp_position) = '') and v_new_position is not null
                      then v_new_position
                      else position
                    end,
         employment_type = case
                             when v_emp_employment is null or btrim(v_emp_employment) = ''
                             then v_new_employment
                             else employment_type
                           end
   where id = v_emp_id;

  -- Head office gets NO operational role: their access comes from the Admin Classifications matrix.
  update public.profiles
     set status = 'active',
         roles = case v_emp_type
                   when 'sa'         then array['guard','supervisor','sa']
                   when 'supervisor' then array['guard','supervisor']
                   when 'office'     then array[]::text[]
                   else                   array['guard']
                 end
   where id = p_uid;

  return jsonb_build_object('outcome', 'linked', 'employee_id', v_emp_id);
end;
$function$;

revoke all on function public._link_profile_to_employee(uuid, uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- link_profile_via_guard_code(text, text): the same first half, then the helper
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.link_profile_via_guard_code(p_guard_code text, p_composed_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_emp_id      uuid;
  v_emp_name    text;
  v_prof_status text;
  v_sim         numeric;
  v_allowed     boolean;
  v_retry       int;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  insert into public.profiles (id, email)
  select v_uid, coalesce((select email from auth.users where id = v_uid), '')
  on conflict (id) do nothing;

  -- profile lock FIRST (same order as the admin link / delete functions), and the active check reads the locked row
  select status into v_prof_status from public.profiles where id = v_uid for no key update;
  if v_prof_status = 'active' then
    return jsonb_build_object('outcome', 'already_active', 'employee_id', null);
  end if;
  -- every non-active caller is counted by the limiter, an inactive one included (it can still submit the form)
  select allowed, retry_after_seconds into v_allowed, v_retry
    from public.consume_rate_limit('profile_link:' || v_uid::text, 3600, 20);
  if not v_allowed then
    raise exception 'Too many account-link attempts. Please wait about % minute(s) and try again.',
      greatest(1, ceil(v_retry / 60.0))::int
      using errcode = 'P0001';
  end if;

  -- an inactive login (offboarded) never reactivates itself through self-signup; its own outcome, so the app sends no admin notice
  if v_prof_status is distinct from 'pending' then
    return jsonb_build_object('outcome', 'inactive', 'employee_id', null);
  end if;

  if coalesce(trim(p_guard_code), '') = '' then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  select id, full_name
    into v_emp_id, v_emp_name
  from public.employees
  where guard_code = trim(p_guard_code)
    and status not in ('dismissed','backout','resigned','awol_permanent','deceased')
  order by start_date desc nulls last
  limit 1
  for update;

  if v_emp_id is null then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  v_sim := public.name_jaccard_similarity(v_emp_name, p_composed_name);
  if v_sim < 0.5 then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  -- the slot / already_linked_elsewhere / roster-title / needs_admin_link / write rules live in the helper (#2740), shared with the invite RPC
  return public._link_profile_to_employee(v_uid, v_emp_id);
end;
$function$;

-- authenticated lost EXECUTE in 20270111100800 and stays closed: the definer entry points (link_profile_for_setup,
-- link_profile_via_training_invite) are the way in
revoke all on function public.link_profile_via_guard_code(text, text) from public, anon, authenticated;
grant execute on function public.link_profile_via_guard_code(text, text) to service_role;

-- ---------------------------------------------------------------------------
-- link_profile_via_training_invite(text): links the invite's own employee, no guard code or name needed
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.link_profile_via_training_invite(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid    uuid := (select auth.uid());
  v_inv    record;
  v_res    jsonb;
  v_email  text;
  v_prof_status text;
  v_placeholder boolean;
  v_holder boolean;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- the token hash is sha256 hex of the raw token (hashInviteToken, lib/training/invite.ts)
  -- FOR UPDATE (R4-B2): a second redemption waits for this transaction and then sees consumed_at
  select id, employee_id, sent_to, consumed_at, expires_at into v_inv
    from public.training_invites
   where token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
   for update;
  if not found then
    return jsonb_build_object('outcome', 'invalid', 'employee_id', null);
  end if;
  -- R4-B1: only the invited login redeems; no recipient on the invite, or a different login, fails closed
  select email into v_email from auth.users where id = v_uid;
  if nullif(lower(btrim(v_inv.sent_to)), '') is null or lower(btrim(v_email)) is distinct from lower(btrim(v_inv.sent_to)) then
    return jsonb_build_object('outcome', 'invalid', 'employee_id', null);
  end if;
  -- consumed is checked before expired (the old consumer's order): a used invite answers already_consumed even after it expires
  if v_inv.consumed_at is not null then
    return jsonb_build_object('outcome', 'already_consumed', 'employee_id', null);
  end if;
  -- R1-B2: clock_timestamp(), not now(): now() is fixed at transaction start, so a redemption that waited on the row lock past the expiry would pass
  if v_inv.expires_at < clock_timestamp() then
    return jsonb_build_object('outcome', 'invalid', 'employee_id', null);
  end if;

  -- R1-B1 / R2-B1: an already-active login is decided first. The holder of the invited employee (e.g. handle_new_user linked it by email
  -- at createUser) consumes the invite; any other active login expires it (not consumed: the funnel counts consumed_at as linked).
  select status into v_prof_status from public.profiles where id = v_uid for no key update;
  if v_prof_status = 'active' then
    if exists (select 1 from public.employees o
                where o.id = v_inv.employee_id and (o.user_id = v_uid or o.linked_user_ids @> array[v_uid])) then
      update public.training_invites set consumed_at = now() where id = v_inv.id;
    else
      update public.training_invites set expires_at = clock_timestamp() where id = v_inv.id;
    end if;
    return jsonb_build_object('outcome', 'already_active', 'employee_id', null, 'invite_employee_id', v_inv.employee_id);
  end if;

  -- #2740: the invite names the employee; the invited address is the proof (no guard code, no name check, no rate limiter). The block is a
  -- subtransaction: a refusal raises EWT05 and rolls back the provisional profile, the profile lock and any employee lock; v_res (a
  -- variable, not rolled back) keeps the refusal. needs_admin_link falls through and keeps the provisional profile (an admin cannot link a
  -- login without a profiles row). Only EWT05 is caught: every other error propagates.
  begin
    insert into public.profiles (id, email) values (v_uid, coalesce(v_email, '')) on conflict (id) do nothing;
    select status into v_prof_status from public.profiles where id = v_uid for no key update;
    if v_prof_status = 'active' then
      -- a concurrent call activated the profile since the check above: answer already_active (the invite is finalised after the block)
      v_res := jsonb_build_object('outcome', 'already_active', 'employee_id', null);
      raise exception 'invite_link_refused' using errcode = 'EWT05';
    elsif v_prof_status is distinct from 'pending' then
      v_res := jsonb_build_object('outcome', 'inactive', 'employee_id', null);
      raise exception 'invite_link_refused' using errcode = 'EWT05';
    end if;
    -- R4-b (owner): a placeholder row is never linked by an invite. Read on the locked employee row (profile lock first, then employee: the
    -- usual order) so a flip committed while we waited is seen; a vanished row is no_match too. Nothing is written (the raise rolls back).
    select is_placeholder into v_placeholder from public.employees where id = v_inv.employee_id for update;
    if not found or coalesce(v_placeholder, false) then
      v_res := jsonb_build_object('outcome', 'no_match', 'employee_id', null);
      raise exception 'invite_link_refused' using errcode = 'EWT05';
    end if;
    v_res := public._link_profile_to_employee(v_uid, v_inv.employee_id);
    if v_res ->> 'outcome' not in ('linked', 'needs_admin_link') then
      raise exception 'invite_link_refused' using errcode = 'EWT05';
    end if;
  exception when sqlstate 'EWT05' then
    null;
  end;

  -- R4-B3 guard: the helper links only the invited employee, so this cannot fire; kept so a link to any other employee would roll back
  if v_res ->> 'outcome' = 'linked' and (v_res ->> 'employee_id')::uuid is distinct from v_inv.employee_id then
    raise exception 'invite_employee_mismatch';
  end if;
  -- R4-B2: consume in the same transaction as the link
  if v_res ->> 'outcome' = 'linked' then
    update public.training_invites set consumed_at = now() where id = v_inv.id;
  elsif v_res ->> 'outcome' = 'already_active' then
    -- only reachable from the block's late active read. The EWT05 rollback released the profile lock, so an admin could have reset the
    -- profile since: lock again (profile, then the invited employee: the usual order) and decide from those fresh values, the same
    -- decision as the active-caller branch above. A profile that is no longer active touches nothing (the invite stays live) and answers
    -- 'error' (employee_id null): the app maps every non-linked outcome to its generic error and the next click starts again.
    select status into v_prof_status from public.profiles where id = v_uid for no key update;
    select (o.user_id = v_uid or coalesce(o.linked_user_ids @> array[v_uid], false)) into v_holder
      from public.employees o where o.id = v_inv.employee_id for update;
    if v_prof_status is distinct from 'active' then
      v_res := jsonb_build_object('outcome', 'error', 'employee_id', null);
    elsif coalesce(v_holder, false) then
      update public.training_invites set consumed_at = now() where id = v_inv.id;
    else
      update public.training_invites set expires_at = clock_timestamp() where id = v_inv.id;
    end if;
  end if;
  -- R1-B3 guard: only the invited employee's id leaves this function
  return jsonb_set(v_res, '{employee_id}', case when (v_res ->> 'employee_id')::uuid = v_inv.employee_id then v_res -> 'employee_id' else 'null'::jsonb end)
         || jsonb_build_object('invite_employee_id', v_inv.employee_id);
end;
$function$;

revoke all on function public.link_profile_via_training_invite(text) from public, anon;
grant  execute on function public.link_profile_via_training_invite(text) to authenticated, service_role;
