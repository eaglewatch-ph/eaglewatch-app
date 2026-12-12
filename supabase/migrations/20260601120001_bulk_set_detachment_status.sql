-- Bulk set detachment.status in one statement, returning each row's prior
-- status so the caller can write a single batched audit row + offer undo.
-- The id array travels in the RPC POST body (NOT a URL filter), so this is
-- safe for the full ~627-row masterlist (CLAUDE.md .in() URL-truncation rule).
-- SECURITY INVOKER (default): the caller's RLS applies; the server action
-- additionally gates on requireSectionEdit('clients').

create or replace function public.bulk_set_detachment_status(
  p_ids uuid[],
  p_status text
)
returns table (id uuid, old_status text)
language plpgsql
as $$
begin
  if p_status not in ('operational', 'single_post', 'terminated') then
    raise exception 'invalid detachment status: %', p_status;
  end if;

  return query
  with before as (
    select d.id, d.status as old_status
    from public.detachments d
    where d.id = any(p_ids)
  ),
  upd as (
    update public.detachments d
    set status = p_status
    from before b
    where d.id = b.id
    returning d.id
  )
  select b.id, b.old_status from before b;
end;
$$;

grant execute on function public.bulk_set_detachment_status(uuid[], text) to authenticated;
grant execute on function public.bulk_set_detachment_status(uuid[], text) to service_role;
