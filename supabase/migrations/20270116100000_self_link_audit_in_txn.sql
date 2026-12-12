-- link_profile_for_setup writes the `user.employee.link` audit row IN THE LINK TRANSACTION (#2833).
--
-- WHY. app/(auth)/profile-setup/actions.ts used to write the audit row after the RPC answered. When the reply was lost and the re-read
-- found the profile active, the app wrote a second `user.employee.link` row ("profile_setup_response_lost") naming whatever employee it
-- read back: if an admin had linked the account meanwhile, the history showed "Linked to employee" twice, one row with the form's guard
-- code. Only the transaction that makes the link knows it was ITS link. Here the row commits with the link or not at all (the pattern of
-- 20261113100000_reclassify_employee_audit_in_txn.sql); an insert failure rolls the link back (fail closed).
--
-- WHAT. A NEW 2-argument link_profile_for_setup(p_expected_stamp, p_audit jsonb) (same body, same SECURITY DEFINER, same search_path =
-- public). After link_profile_via_guard_code returns outcome 'linked' it inserts ONE audit_log row. Every other outcome (already_active,
-- stale_details, no_match, needs_admin_link, ...) writes nothing: an account an admin linked first answers already_active and gets no
-- self-link row.
--   p_audit = { ip, user_agent } (client hints only, both optional, strings, truncated). The ACTOR IS NEVER TAKEN FROM p_audit:
--   `authenticated` may call this RPC directly, so actor_id is auth.uid(), actor_email the caller's own profile / auth email, actor_role the
--   SQL mirror of auditActorRole() (lib/audit-log.ts) over the profile's roles read AFTER the link. The ip / user_agent COLUMNS are written
--   NULL: the caller picks what p_audit says, so it is not a trusted value; it is kept as metadata.client_hints = { ip, user_agent }
--   (key omitted when the caller sent neither), clearly caller-reported.
--   metadata = { source: 'profile_setup', employee_id: <linked employee>, guard_code: <the stored code the link used>, client_hints? }.
--
-- ONE AUDIT WRITER. The 1-argument link_profile_for_setup(timestamptz) writes no audit row and `authenticated` may call it, so a direct call
-- could link a person with no history. It is DROPPED at the end of this migration, so the only way to link is the 2-argument function
-- (the audit row commits with the link). The new 2-argument function has NO default for p_audit: a default would make a 1-key PostgREST
-- call match both overloads (PGRST203); the new app always sends both arguments (p_audit an object, never omitted).
--
-- THE SWITCH (accepted fallback). While the database is updated and the old app still answers (or a page was loaded before the deploy), the
-- old action's link call fails (PGRST202: no 1-argument function). That is the existing link_failed path of
-- app/(auth)/profile-setup/actions.ts on main: the saved details stay, the admins are notified and the person lands on /pending, and an
-- admin links them by hand. No link is made without its audit row, and none is lost, only deferred to an admin.
-- The new app against an unmigrated database gets the same PGRST202 on the 2-argument call and the same link_failed path.
--
-- Grants as before on the new signature (h28): PUBLIC and anon revoked, authenticated and service_role granted.

-- admin-tier-ok: link_profile_for_setup — no caller role is checked (any signed-in pending login links its own saved claim); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts auditActorRole, tier test via has_admin_tier_role), not a role test.
-- active-gate-ok: link_profile_for_setup — the function exists for a PENDING login linking itself; the role tests in the body only pick the audit_log.actor_role label, they gate nothing
create function public.link_profile_for_setup(p_expected_stamp timestamptz, p_audit jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := (select auth.uid());
  v_stamp  timestamptz;
  v_code   text;
  v_first  text;
  v_middle text;
  v_last   text;
  v_suffix text;
  v_contact text;
  v_res    jsonb;
  v_roles  text[];
  v_email  text;
  v_role   text;
  v_hint_ip text;
  v_hint_ua text;
  v_blank  constant text := '^[' || E'\t\n\f\r ' || chr(11) || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233)
                            || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']*$';
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- the profile lock (same mode as link_profile_via_guard_code, which takes it again below): no later save can land between this check
  -- and the link; a later save that already landed has a newer stamp
  select profile_form_submitted_at, guard_code_input, first_name, middle_name, last_name, suffix, contact_number
    into v_stamp, v_code, v_first, v_middle, v_last, v_suffix, v_contact
    from public.profiles where id = v_uid for no key update;
  -- R4-B4: a row stamped before the stricter save check may lack a required field: it is not a complete submission
  if p_expected_stamp is null or v_stamp is distinct from p_expected_stamp
     or v_code is null or v_code ~ v_blank or v_first is null or v_first ~ v_blank
     or v_last is null or v_last ~ v_blank or v_contact is null or v_contact ~ v_blank then
    return jsonb_build_object('outcome', 'stale_details', 'employee_id', null);
  end if;

  -- the claim is the one the stamped save stored, composed like composeProfileName: "Last Suffix, First Middle", blanks dropped
  v_res := public.link_profile_via_guard_code(
    v_code,
    concat_ws(', ',
      nullif(concat_ws(' ', nullif(trim(v_last), ''), nullif(trim(v_suffix), '')), ''),
      nullif(concat_ws(' ', nullif(trim(v_first), ''), nullif(trim(v_middle), '')), '')));

  -- #2833: only the transaction that made the link writes its trace; created_at = clock_timestamp() as the app's rows had
  if v_res ->> 'outcome' = 'linked' then
    select p.roles, lower(coalesce(p.email, u.email))
      into v_roles, v_email
      from public.profiles p
      left join auth.users u on u.id = p.id
     where p.id = v_uid;

    -- mirror of auditActorRole() in lib/audit-log.ts
    v_role := case
      when 'super_admin' = any(coalesce(v_roles, '{}'::text[])) then 'super_admin'
      when coalesce(array_length(v_roles, 1), 0) = 0 then 'anonymous'
      when 'department_manager' = any(v_roles) then 'department_manager'
      when public.has_admin_tier_role(v_roles) then 'admin'
      when 'supervisor' = any(v_roles) then 'supervisor'
      when 'sa' = any(v_roles) then 'sa'
      when 'guard' = any(v_roles) then 'guard'
      else 'anonymous'
    end;

    -- caller-reported hints: strings only, truncated; they go into metadata, never into the trusted ip / user_agent columns
    if jsonb_typeof(p_audit) = 'object' then
      v_hint_ip := left(case when jsonb_typeof(p_audit -> 'ip') = 'string' then p_audit ->> 'ip' end, 64);
      v_hint_ua := left(case when jsonb_typeof(p_audit -> 'user_agent') = 'string' then p_audit ->> 'user_agent' end, 512);
    end if;

    insert into public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    values (
      clock_timestamp(), v_uid, v_email, v_role, 'user.employee.link', 'profile', v_uid::text,
      null, null,
      jsonb_build_object('source', 'profile_setup', 'employee_id', v_res -> 'employee_id', 'guard_code', v_code)
        || case when v_hint_ip is not null or v_hint_ua is not null
                then jsonb_build_object('client_hints', jsonb_strip_nulls(jsonb_build_object('ip', v_hint_ip, 'user_agent', v_hint_ua)))
                else '{}'::jsonb end);
  end if;

  return v_res;
end;
$$;
revoke all on function public.link_profile_for_setup(timestamptz, jsonb) from public, anon;
grant  execute on function public.link_profile_for_setup(timestamptz, jsonb) to authenticated, service_role;

-- the unaudited 1-argument overload goes in the same transaction that creates the audited one
DO $$ BEGIN
  DROP FUNCTION IF EXISTS public.link_profile_for_setup(timestamptz);
END $$;

NOTIFY pgrst, 'reload schema';
