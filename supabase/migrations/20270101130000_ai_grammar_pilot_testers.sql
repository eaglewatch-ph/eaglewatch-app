-- supabase/migrations/20270101130000_ai_grammar_pilot_testers.sql
--
-- AI grammar "pilot" mode used to mean super admins only, so a guard-only filing form (UIR filing) could never
-- run in pilot (issue #2546). The pilot audience is now super admins PLUS the accounts listed here. Same security
-- shape as ai_grammar_switches: read and written only through the service role by server actions (writes gated by
-- requireSuperAdminAction); nothing is reachable by anon/authenticated.
create table if not exists public.ai_grammar_pilot_testers (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  added_by  uuid references auth.users (id) on delete set null,
  added_at  timestamptz not null default now()
);
alter table public.ai_grammar_pilot_testers enable row level security;
-- table-grant-ok: ai_grammar_pilot_testers — read and written only by server actions via service_role (write gated by requireSuperAdminAction).
revoke all on public.ai_grammar_pilot_testers from anon, authenticated;
grant select, insert, update, delete on public.ai_grammar_pilot_testers to service_role;

-- The list change and its audit row commit TOGETHER (same shape as reclassify_employee's audit-in-transaction, 20261113100000).
-- Writing the audit row from the app after the change left a hole: when that insert failed (logAuditEvent swallows it), a retry found
-- no row change and skipped the audit again, so an access change had no audit record, ever. The app resolves the actor and client
-- hints (resolveAuditContext) after its super-admin gate and passes them as p_audit:
--   { actor_email, actor_role, ip, user_agent }.
-- A refused p_audit (any actor_role but 'super_admin') raises P0001 with the CONSTANT message 'pilot_tester_bad_audit'; an actor whose
-- profile is not an ACTIVE super admin right now raises P0001 'pilot_tester_not_super_admin'. Nothing is written in either case. An unknown account raises 23503 (FK), which the app maps to "That account was not found."
-- Returns true when the list changed. An idempotent repeat changes nothing and writes no second audit row.
-- SECURITY DEFINER (the caller is service_role only), search_path pinned, EXECUTE revoked from PUBLIC/anon/authenticated (h28).
create or replace function public.ai_grammar_pilot_tester_add(p_user_id uuid, p_added_by uuid, p_audit jsonb)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_rows int;
begin
  if jsonb_typeof(p_audit) is distinct from 'object'
     or p_added_by is null
     or jsonb_typeof(p_audit -> 'actor_role') is distinct from 'string'
     or (p_audit ->> 'actor_role') is distinct from 'super_admin' then
    raise exception using errcode = 'P0001', message = 'pilot_tester_bad_audit';
  end if;
  -- The caller passed the app's super-admin gate a moment ago; re-check it HERE, in this transaction (FOR SHARE holds the profile
  -- against a concurrent demotion until we commit), so a demoted or deactivated actor cannot commit a change.
  perform 1 from public.profiles
    where id = p_added_by and status = 'active' and 'super_admin' = any (roles)
    for share;
  if not found then
    raise exception using errcode = 'P0001', message = 'pilot_tester_not_super_admin';
  end if;
  insert into public.ai_grammar_pilot_testers (user_id, added_by) values (p_user_id, p_added_by)
    on conflict (user_id) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return false; end if;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_added_by, lower(p_audit ->> 'actor_email'), p_audit ->> 'actor_role', 'ai_grammar.pilot_tester_add',
          'ai_grammar_pilot_testers', p_user_id::text, p_audit ->> 'ip', p_audit ->> 'user_agent',
          jsonb_build_object('userId', p_user_id));
  return true;
end;
$$;

create or replace function public.ai_grammar_pilot_tester_remove(p_user_id uuid, p_removed_by uuid, p_audit jsonb)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_rows int;
begin
  if jsonb_typeof(p_audit) is distinct from 'object'
     or p_removed_by is null
     or jsonb_typeof(p_audit -> 'actor_role') is distinct from 'string'
     or (p_audit ->> 'actor_role') is distinct from 'super_admin' then
    raise exception using errcode = 'P0001', message = 'pilot_tester_bad_audit';
  end if;
  -- The caller passed the app's super-admin gate a moment ago; re-check it HERE, in this transaction (FOR SHARE holds the profile
  -- against a concurrent demotion until we commit), so a demoted or deactivated actor cannot commit a change.
  perform 1 from public.profiles
    where id = p_removed_by and status = 'active' and 'super_admin' = any (roles)
    for share;
  if not found then
    raise exception using errcode = 'P0001', message = 'pilot_tester_not_super_admin';
  end if;
  delete from public.ai_grammar_pilot_testers where user_id = p_user_id;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return false; end if;
  insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  values (p_removed_by, lower(p_audit ->> 'actor_email'), p_audit ->> 'actor_role', 'ai_grammar.pilot_tester_remove',
          'ai_grammar_pilot_testers', p_user_id::text, p_audit ->> 'ip', p_audit ->> 'user_agent',
          jsonb_build_object('userId', p_user_id));
  return true;
end;
$$;

revoke all on function public.ai_grammar_pilot_tester_add(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.ai_grammar_pilot_tester_remove(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.ai_grammar_pilot_tester_add(uuid, uuid, jsonb) to service_role;
grant execute on function public.ai_grammar_pilot_tester_remove(uuid, uuid, jsonb) to service_role;
