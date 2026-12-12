-- Training-invite sign-in moves into the database (split out of PR #2657, "part B"). A staff member who opens a training invite link and
-- signs in is linked to the invited employee by link_profile_via_training_invite(p_token) instead of by the app: the database checks the
-- invite itself (hash, invited login, unconsumed, unexpired), takes the employee's guard code and name from the employees row, links the
-- login, and marks the invite consumed in the same transaction. This replaces the app-side invite check of lib/training/invite-consume.ts
-- (the caller can no longer name an employee). It calls link_profile_via_guard_code(text, text) (20261230100300), unchanged here.
--
-- R4-B1: the invite is redeemed only by the invited login (lower(btrim(sent_to)) = the caller's auth.users email; no sent_to = refused).
-- R4-B2: the invite row is locked FOR UPDATE and consumed_at is set in the same transaction as the link ('linked', 'already_active').
-- R4-B3: when the linker linked an employee other than the invite's, the function raises, which rolls the link back.
-- R5-B1: 'already_active' (decided from the caller's profile status alone) consumes the invite only when the caller already holds the
--    invited employee. A login that holds another employee (or none) links and consumes nothing; the invite is EXPIRED instead (expires_at =
--    now()): it stays out of the funnel's "linked" count (consumed_at), its sign-in link stops minting (the landing route classifies it
--    expired), and the employee returns to the re-invite list (live = unconsumed AND unexpired).
--
-- R1-B1: an active login that already holds the invited employee consumes the invite before the guard code / name check, so an employee
--    without a guard code no longer leaves the invite unconsumed.
--
-- R2-B1: both outcomes for an already-active login are decided under the profile lock, before the guard code / name check: the invited
--    employee's holder consumes the invite, any other active login expires it (expires_at = clock_timestamp(), not consumed). Neither needs a
--    guard code, so an employee without one no longer leaves the invite live (and its sign-in link minting) for an active non-holder.
--
-- R1-B2: the expiry check (and the R5-B1 expire write) read clock_timestamp(): now() is fixed at transaction start, so it cannot see an expiry
--    that passed while this call waited for the invite row lock.
-- R1-B3: employee_id in the answer is the invited employee's id or null; a foreign id from the linker (padded-twin guard code) is not returned.
--
-- Additive and backward compatible with the app deployed before it. 20270111100800_close_legacy_linker.sql (apply-after-deploy) then
-- closes link_profile_via_guard_code to authenticated.

create function public.link_profile_via_training_invite(p_token text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := (select auth.uid());
  v_inv    record;
  v_emp    record;
  v_res    jsonb;
  v_email  text;
  v_prof_status text;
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

  -- R1-B1 / R2-B1: an already-active login is decided before the code and name are required (the employee may have no guard code, and the
  -- invite must still stop minting its sign-in link). The holder of the invited employee (e.g. handle_new_user linked it by email at createUser)
  -- consumes the invite; any other active login expires it (not consumed: the funnel counts consumed_at as linked). Same profile lock and
  -- answer as the linker's already_active path.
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

  select guard_code, full_name into v_emp from public.employees where id = v_inv.employee_id;
  if not found or nullif(trim(v_emp.guard_code), '') is null or nullif(trim(v_emp.full_name), '') is null then
    return jsonb_build_object('outcome', 'error', 'employee_id', null);
  end if;

  v_res := public.link_profile_via_guard_code(v_emp.guard_code, v_emp.full_name);
  -- R4-B3: the linker finds the employee by code again; if that is not the invited employee, undo the link (the raise rolls it back)
  if v_res ->> 'outcome' = 'linked' and (v_res ->> 'employee_id')::uuid is distinct from v_inv.employee_id then
    raise exception 'invite_employee_mismatch';
  end if;
  -- R4-B2: consume in the same transaction as the link
  if v_res ->> 'outcome' = 'linked' then
    update public.training_invites set consumed_at = now() where id = v_inv.id;
  elsif v_res ->> 'outcome' = 'already_active' then
    -- R2-B1: unreachable since the active check above decides it first; kept as a harmless guard.
    -- R5-B1: the linker answered from the caller's profile status alone, not from who it holds. Consume only for the invited employee's own
    -- holder; otherwise expire the invite (not consumed: the funnel counts consumed_at as linked)
    if exists (select 1 from public.employees o
                where o.id = v_inv.employee_id and (o.user_id = v_uid or o.linked_user_ids @> array[v_uid])) then
      update public.training_invites set consumed_at = now() where id = v_inv.id;
    else
      update public.training_invites set expires_at = clock_timestamp() where id = v_inv.id;
    end if;
  end if;
  -- R1-B3: the linker also returns the matched employee's id on name_mismatch / already_linked_elsewhere (a padded twin of the invited code can be
  -- another employee): only the invited employee's id leaves this function
  return jsonb_set(v_res, '{employee_id}', case when (v_res ->> 'employee_id')::uuid = v_inv.employee_id then v_res -> 'employee_id' else 'null'::jsonb end)
         || jsonb_build_object('invite_employee_id', v_inv.employee_id);
end;
$$;
revoke all on function public.link_profile_via_training_invite(text) from public, anon;
grant  execute on function public.link_profile_via_training_invite(text) to authenticated, service_role;
