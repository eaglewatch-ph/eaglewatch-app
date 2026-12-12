-- link_profile_via_training_invite writes the `user.employee.link` audit row IN THE LINK TRANSACTION (#2875).
--
-- WHY. A login linked through a training invite got no "Linked to employee" entry in the Manage Users activity log: the RPC links and
-- activates the caller but wrote no audit_log row, and its app callers (lib/training/invite-consume.ts, app/auth/callback/route.ts,
-- app/auth/training-code/actions.ts) log nothing either. Only the transaction that makes the link knows it was ITS link, so the row
-- is written here (the pattern of 20270116100000_self_link_audit_in_txn.sql and 20261113100000_reclassify_employee_audit_in_txn.sql):
-- it commits with the link or not at all; an insert failure rolls the link back (fail closed, no handler around it).
--
-- WHAT. Same signature, same SECURITY DEFINER, same search_path = public, body verbatim from 20270114100000_invite_link_by_employee.sql
-- except: when the final outcome is 'linked' (the branch that consumes the invite after the link) it inserts ONE audit_log row.
-- Every other outcome (invalid, already_consumed, already_active including the holder who only consumes, inactive, no_match,
-- needs_admin_link, error) writes nothing. Nothing from the caller is trusted and there is no new parameter: actor_id is auth.uid(),
-- actor_email the caller's auth.users email (lower-cased: the address the recipient gate checked, so the one that redeemed the invite;
-- profiles.email is only a copy from signup and may be stale), actor_role the SQL mirror of auditActorRole() (lib/audit-log.ts) over the profile's
-- roles read AFTER the link. ip / user_agent are NULL (the RPC is called as the signed-in user from the server, no client hints).
--   metadata = { source: 'training_invite', employee_id: <linked employee>, invite_id: <the invite> }.
--
-- Grants as before (h28): PUBLIC and anon revoked, authenticated and service_role granted.

-- admin-tier-ok: link_profile_via_training_invite — no caller role is checked (the invited login links its own invite); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts auditActorRole, tier test via has_admin_tier_role), not a role test.
-- active-gate-ok: link_profile_via_training_invite — the function exists for a PENDING login redeeming its own invite; the role tests in the body only pick the audit_log.actor_role label, they gate nothing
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
  v_roles  text[];
  v_aemail text;
  v_arole  text;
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

    -- #2875: only the transaction that made the link writes its trace; created_at = clock_timestamp() as the app's rows had
    select p.roles into v_roles from public.profiles p where p.id = v_uid;
    -- the address that passed the recipient gate above (auth.users.email), not the signup-time copy in profiles.email
    v_aemail := lower(btrim(v_email));

    -- mirror of auditActorRole() in lib/audit-log.ts
    v_arole := case
      when 'super_admin' = any(coalesce(v_roles, '{}'::text[])) then 'super_admin'
      when coalesce(array_length(v_roles, 1), 0) = 0 then 'anonymous'
      when 'department_manager' = any(v_roles) then 'department_manager'
      when public.has_admin_tier_role(v_roles) then 'admin'
      when 'supervisor' = any(v_roles) then 'supervisor'
      when 'sa' = any(v_roles) then 'sa'
      when 'guard' = any(v_roles) then 'guard'
      else 'anonymous'
    end;

    insert into public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    values (
      clock_timestamp(), v_uid, v_aemail, v_arole, 'user.employee.link', 'profile', v_uid::text,
      null, null,
      jsonb_build_object('source', 'training_invite', 'employee_id', v_inv.employee_id, 'invite_id', v_inv.id));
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

NOTIFY pgrst, 'reload schema';
