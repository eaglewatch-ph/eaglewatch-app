-- Hardens post_owner_announcement against search_path injection and ensures
-- the anon role cannot invoke it. Supabase's default ACL auto-grants EXECUTE
-- to anon on new public-schema functions; the original migration's
-- "revoke from public" only stripped the PUBLIC pseudo-role, not anon.
-- This migration explicitly revokes from both, and adds set search_path = public
-- + public.-qualifies all table references to match the codebase convention
-- (cf. supabase/migrations/20260514007000_sa_save_duty_shift_rpc.sql,
-- supabase/migrations/20260525120000_super_admin_floor_trigger.sql).
--
-- No behavioural change for legitimate super_admin callers — only tightens
-- the security surface.

create or replace function public.post_owner_announcement(
  p_message text,
  p_active boolean default true
)
returns public.owner_announcements
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_row public.owner_announcements;
begin
  -- Serialize concurrent calls. Lock is released at transaction end.
  perform pg_advisory_xact_lock(hashtext('owner_announcement'));

  if coalesce(p_active, true) then
    update public.owner_announcements
    set active = false
    where active = true;
  end if;

  insert into public.owner_announcements (message, created_by, active)
  values (p_message, auth.uid(), coalesce(p_active, true))
  returning * into v_row;

  return v_row;
end;
$$;

-- RLS gating: the function is security invoker, so the existing
-- owner_announcements_write_super_admin policy fires via auth.uid().

revoke all on function public.post_owner_announcement(text, boolean) from public, anon;
grant execute on function public.post_owner_announcement(text, boolean) to authenticated;

comment on function public.post_owner_announcement(text, boolean) is
  'Atomic upsert for the one-active-row owner announcement banner. pg_advisory_xact_lock + UPDATE-then-INSERT in one tx prevents the concurrent-post race that the partial unique index alone cannot. Security invoker — gated by owner_announcements_write_super_admin RLS.';
