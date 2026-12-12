-- Atomic pin / unpin of a detachment in the caller's dashboard_user_prefs.
--
-- lib/dashboard/actions/my-sites.ts used to read pinned_detachments, change the
-- array in JavaScript and upsert it back. Two writes in flight (a double click,
-- two tabs, the page star and the Cmd-K palette) both read the same array and
-- the last upsert won: a removed pin came back or a new one vanished, and the
-- 10-pin cap could be overshot. Each RPC below is ONE statement on the caller's
-- row, so Postgres's row lock orders concurrent calls and every call sees the
-- array the previous one left.
--
-- SECURITY INVOKER: the existing dashboard_user_prefs_self_all policy (FOR ALL
-- TO authenticated, user_id = auth.uid()) stays the write authorization; the
-- functions only ever touch the row keyed by auth.uid(). The rate gate and the
-- user-facing messages stay in the server action.

create or replace function public.pin_detachment(p_detachment_id uuid)
returns uuid[]
language plpgsql
security invoker
set search_path = public
as $$
declare
  -- Keep in step with MAX_PINNED in lib/dashboard/actions/my-sites.ts
  -- (asserted by lib/dashboard/actions/__tests__/my-sites-pinned.test.ts).
  c_max constant int := 10;
  v_uid uuid := auth.uid();
  v_out uuid[];
begin
  if v_uid is null then
    raise exception 'pin_detachment: not signed in' using errcode = '42501';
  end if;
  if p_detachment_id is null then
    raise exception 'pin_detachment: detachment id is required' using errcode = '22004';
  end if;

  insert into dashboard_user_prefs as p (user_id, pinned_detachments, updated_at)
  values (v_uid, array[p_detachment_id], now())
  on conflict (user_id) do update
    set pinned_detachments = case
          when p_detachment_id = any(p.pinned_detachments) then p.pinned_detachments
          else array_append(p.pinned_detachments, p_detachment_id)
        end,
        updated_at = now()
    -- Evaluated on the LOCKED, current row: already pinned (a no-op) or room left.
    where p_detachment_id = any(p.pinned_detachments)
       or cardinality(p.pinned_detachments) < c_max
  returning p.pinned_detachments into v_out;

  -- NULL = the WHERE refused the update: the cap is reached. The caller words it.
  return v_out;
end;
$$;

create or replace function public.unpin_detachment(p_detachment_id uuid)
returns uuid[]
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_out uuid[];
begin
  if v_uid is null then
    raise exception 'unpin_detachment: not signed in' using errcode = '42501';
  end if;
  if p_detachment_id is null then
    raise exception 'unpin_detachment: detachment id is required' using errcode = '22004';
  end if;

  update dashboard_user_prefs as p
     set pinned_detachments = array_remove(p.pinned_detachments, p_detachment_id),
         updated_at = now()
   where p.user_id = v_uid
     and p_detachment_id = any(p.pinned_detachments)
  returning p.pinned_detachments into v_out;

  if not found then
    -- Not pinned (or no prefs row yet): nothing to write, report what is there.
    select p.pinned_detachments into v_out from dashboard_user_prefs p where p.user_id = v_uid;
  end if;
  return coalesce(v_out, '{}'::uuid[]);
end;
$$;

-- Born closed (20260923140000) strips PUBLIC; restated for databases without the trigger.
revoke execute on function public.pin_detachment(uuid) from public;
revoke execute on function public.unpin_detachment(uuid) from public;
grant execute on function public.pin_detachment(uuid) to authenticated, service_role;
grant execute on function public.unpin_detachment(uuid) to authenticated, service_role;
