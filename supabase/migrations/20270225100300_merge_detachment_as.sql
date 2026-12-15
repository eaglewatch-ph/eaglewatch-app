-- Merge a duplicate store from the app (Super Admin button): a thin wrapper that lets the service-role server action name the
-- admin who pressed it. merge_detachment reads the actor ONLY from request.jwt.claims->>'sub' (its merge record's merged_by), and a
-- plain service-role call carries no sub, so the record would be unattributed. The wrapper does not restate merge_detachment: it
-- puts the actor into the transaction-local claims (keeping the existing role claim) and calls it.
-- The app gate is Super Admin (requireSuperAdminAction); the check below is the database backstop: the actor must be an active
-- profile in the admin tier (has_admin_tier_role). Closed to every session role, open to service_role only.
-- p_expected_name is the old store's name the admin typed. The app checks it in a separate read first, but a rename can commit between that
-- read and this call; so AFTER the merge, the name merge_detachment recorded (src_name, read from the source row under its own lock) is
-- compared with it (trim + collapse runs of spaces, tabs and line breaks, as the app does). A mismatch raises, which rolls the whole merge back. Nothing is
-- locked or read before the merge, so merge_detachment's lock order stays first.
create or replace function public.merge_detachment_as(p_src uuid, p_dst uuid, p_actor uuid, p_expected_name text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $fn$
declare
  v_roles  text[];
  v_status text;
  v_name   text;
begin
  select p.roles, p.status into v_roles, v_status from profiles p where p.id = p_actor;
  if p_actor is null or not found or v_status is distinct from 'active' or not public.has_admin_tier_role(coalesce(v_roles, '{}'::text[])) then
    raise exception 'Only an admin can merge stores.' using errcode = 'P0001';
  end if;
  if nullif(btrim(coalesce(p_expected_name, '')), '') is null then
    raise exception 'Type the old store''s name to confirm the merge.' using errcode = 'P0001';
  end if;
  -- transaction-local (is_local = true): the claim lasts for this call only, never leaks to the pooled connection's next request
  perform set_config('request.jwt.claims',
    (coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb || jsonb_build_object('sub', p_actor))::text,
    true);
  perform public.merge_detachment(p_src, p_dst);
  -- the record this call just wrote carries the source name as read under merge_detachment's lock
  select m.src_name into v_name from detachment_merges m where m.src_id = p_src and m.merge_txid = txid_current() order by m.merged_at desc, m.id limit 1;
  if not found
     or regexp_replace(btrim(coalesce(v_name, '')), '[ ' || chr(9) || chr(10) || chr(13) || ']+', ' ', 'g') is distinct from regexp_replace(btrim(p_expected_name), '[ ' || chr(9) || chr(10) || chr(13) || ']+', ' ', 'g') then
    raise exception 'The store was renamed while you were merging — nothing was changed. Check the name and try again.' using errcode = 'P0001';
  end if;
end
$fn$;

comment on function public.merge_detachment_as(uuid, uuid, uuid, text) is
  'Super Admin "Merge into another store": merge_detachment with the pressing admin recorded as merged_by. service_role only; refuses a non-admin-tier actor.';

revoke execute on function public.merge_detachment_as(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.merge_detachment_as(uuid, uuid, uuid, text) to service_role;

do $post$
begin
  if has_function_privilege('authenticated', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE') then
    raise exception 'merge_detachment_as is not service_role only';
  end if;
  if not (select p.prosecdef and p.proconfig @> array['search_path=public, extensions, pg_temp'] from pg_proc p where p.oid = 'public.merge_detachment_as(uuid,uuid,uuid,text)'::regprocedure) then
    raise exception 'merge_detachment_as lost SECURITY DEFINER or its search_path';
  end if;
end
$post$;
