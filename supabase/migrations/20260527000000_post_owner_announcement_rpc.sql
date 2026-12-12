-- post_owner_announcement RPC: serialize concurrent posts via pg_advisory_xact_lock,
-- then deactivate any active row and insert the new one in a single transaction.
-- The advisory lock is essential — the partial unique index alone is not enough,
-- because two transactions can each see zero active rows after their own UPDATE
-- and both proceed to INSERT (the second commit fails with constraint violation
-- rather than being cleanly serialized).

create or replace function post_owner_announcement(
  p_message text,
  p_active boolean default true
)
returns owner_announcements
language plpgsql
security invoker
as $$
declare
  v_row owner_announcements;
begin
  -- Serialize concurrent calls. Lock is released at transaction end.
  perform pg_advisory_xact_lock(hashtext('owner_announcement'));

  if coalesce(p_active, true) then
    update owner_announcements
    set active = false
    where active = true;
  end if;

  insert into owner_announcements (message, created_by, active)
  values (p_message, auth.uid(), coalesce(p_active, true))
  returning * into v_row;

  return v_row;
end;
$$;

-- RLS is invoker — the existing owner_announcements_write_super_admin policy
-- gates writes via auth.uid().

-- Grant execute to authenticated; the policy provides the actual gate.
revoke all on function post_owner_announcement(text, boolean) from public;
grant execute on function post_owner_announcement(text, boolean) to authenticated;
