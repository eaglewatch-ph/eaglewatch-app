-- Onboarding auto-link, repaired. The previous flow (profile-setup action)
-- read employees + wrote employees.user_id + profiles.status as the PENDING
-- user, but both writes are admin-gated RLS -> silently 0 rows, so NOBODY was
-- ever auto-linked/activated (admins linked manually). This SECURITY DEFINER
-- RPC does lookup + name-match + link + activate atomically under definer
-- privileges, so (a) auto-link actually works and (b) the pending user no
-- longer needs direct SELECT on employees -> employees SELECT can be gated
-- behind is_active_user() (see 20260604_151000).
--
-- Enumeration-safety: only operates while the caller is not yet active; never
-- returns employee PII (name). The only residual signal is a matched boolean +
-- opaque employee_id (name_mismatch vs no_match) -- strictly LESS than the
-- prior state, where the pending user read the whole employees table directly.
-- NOTE: this RPC is granted to `authenticated` and callable directly at
-- /rest/v1/rpc/ (bypassing the server action), so the per-attempt admin
-- notification the action sends is NOT a reliable throttle on a direct caller.
-- The "strictly less than the prior full-table read" argument is the one that
-- holds; do not rely on the notification as an enumeration control.
--
-- Returns jsonb { outcome, employee_id }:
--   'linked'         -> employees.user_id + profiles.status='active' set; employee_id = matched row
--   'already_active' -> caller already onboarded; no-op (employee_id null)
--   'name_mismatch'  -> guard_code matched a non-terminal employee but name < 0.5 Jaccard
--                       (or the row is already claimed by another account) -> defer to admin; employee_id set
--   'no_match'       -> no non-terminal employee for that guard_code (employee_id null)

create or replace function public.link_profile_via_guard_code(
  p_guard_code    text,
  p_composed_name text
) returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid uuid := (select auth.uid());
  v_emp_id      uuid;
  v_emp_name    text;
  v_emp_type    text;
  v_emp_user_id uuid;
  v_sim         numeric;
  v_allowed     boolean;
  v_retry       int;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  -- Re-link guard: an already-active caller has finished onboarding; do not
  -- re-run (also closes the RPC as a lookup oracle for active accounts). Done
  -- BEFORE the rate-limit so an active user re-hitting /profile-setup is never
  -- throttled.
  if exists (select 1 from public.profiles where id = v_uid and status = 'active') then
    return jsonb_build_object('outcome', 'already_active', 'employee_id', null);
  end if;

  -- Per-user throttle on the guard_code-probing path. This RPC is callable
  -- directly at /rest/v1/rpc/ (bypassing the server action + Next middleware),
  -- so the throttle must live here, not in the action. consume_rate_limit is
  -- service_role-only, but this SECURITY DEFINER body runs as the owner so the
  -- nested call is permitted. 20 attempts/hour/account is generous for real
  -- onboarding retries while making mass code+name guessing impractical.
  select allowed, retry_after_seconds into v_allowed, v_retry
    from public.consume_rate_limit('profile_link:' || v_uid::text, 3600, 20);
  if not v_allowed then
    raise exception 'Too many account-link attempts. Please wait about % minute(s) and try again.',
      greatest(1, ceil(v_retry / 60.0))::int
      using errcode = 'P0001';
  end if;

  if coalesce(trim(p_guard_code), '') = '' then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  -- Most-recent non-terminal employee for this guard_code (mirrors the
  -- original action's query: excludes dismissed/resigned/awol_permanent/deceased).
  select id, full_name, employee_type, user_id
    into v_emp_id, v_emp_name, v_emp_type, v_emp_user_id
  from public.employees
  where guard_code = trim(p_guard_code)
    and status not in ('dismissed','resigned','awol_permanent','deceased')
  order by start_date desc nulls last
  limit 1;

  if v_emp_id is null then
    return jsonb_build_object('outcome', 'no_match', 'employee_id', null);
  end if;

  -- Name-similarity gate (faithful to lib/email-link-safety.ts; >= 0.5).
  v_sim := public.name_jaccard_similarity(v_emp_name, p_composed_name);
  if v_sim < 0.5 then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  -- Never steal a row already claimed by a different account -> defer to admin.
  if v_emp_user_id is not null and v_emp_user_id <> v_uid then
    return jsonb_build_object('outcome', 'name_mismatch', 'employee_id', v_emp_id);
  end if;

  -- Link + activate atomically. Roles mirror computeRolesForEmployeeType().
  update public.employees set user_id = v_uid where id = v_emp_id;
  update public.profiles
     set status = 'active',
         roles = case v_emp_type
                   when 'sa'         then array['guard','supervisor','sa']
                   when 'supervisor' then array['guard','supervisor']
                   else                   array['guard']
                 end
   where id = v_uid;

  return jsonb_build_object('outcome', 'linked', 'employee_id', v_emp_id);
end;
$$;

revoke all on function public.link_profile_via_guard_code(text, text) from public, anon;
grant execute on function public.link_profile_via_guard_code(text, text) to authenticated, service_role;
