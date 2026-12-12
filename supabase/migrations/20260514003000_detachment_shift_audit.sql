-- Audit trail for detachment duty-shift time changes. Mirrors the
-- guard_movement_audit pattern: SECURITY DEFINER trigger captures
-- auth.uid() and snapshots only when the four duty-time columns change.

create table public.detachment_shift_audit (
  id            uuid primary key default gen_random_uuid(),
  detachment_id uuid not null,
  op            text not null check (op in ('insert','update','delete')),
  changed_by    uuid,
  changed_at    timestamptz not null default now(),
  old_row       jsonb,
  new_row       jsonb,
  changed_fields text[]
);

create index idx_detachment_shift_audit_detachment_id_at
  on public.detachment_shift_audit (detachment_id, changed_at desc);

alter table public.detachment_shift_audit enable row level security;
create policy admin_select on public.detachment_shift_audit
  for select using (exists (
    select 1 from public.profiles
    where id = auth.uid() and 'admin' = any(roles)
  ));

create or replace function public.snapshot_detachment_shift()
returns trigger language plpgsql security definer as $$
declare
  changed text[] := array[]::text[];
begin
  if tg_op = 'UPDATE' then
    if new.duty_ds_start is distinct from old.duty_ds_start then changed := changed || 'duty_ds_start'; end if;
    if new.duty_ds_end   is distinct from old.duty_ds_end   then changed := changed || 'duty_ds_end';   end if;
    if new.duty_ns_start is distinct from old.duty_ns_start then changed := changed || 'duty_ns_start'; end if;
    if new.duty_ns_end   is distinct from old.duty_ns_end   then changed := changed || 'duty_ns_end';   end if;
    if array_length(changed, 1) is null then return null; end if;
    insert into public.detachment_shift_audit
      (detachment_id, op, changed_by, old_row, new_row, changed_fields)
    values
      (new.id, 'update', auth.uid(),
       jsonb_build_object(
         'duty_ds_start', old.duty_ds_start, 'duty_ds_end', old.duty_ds_end,
         'duty_ns_start', old.duty_ns_start, 'duty_ns_end', old.duty_ns_end),
       jsonb_build_object(
         'duty_ds_start', new.duty_ds_start, 'duty_ds_end', new.duty_ds_end,
         'duty_ns_start', new.duty_ns_start, 'duty_ns_end', new.duty_ns_end),
       changed);
  end if;
  return null;
end;
$$;

create trigger trg_snapshot_detachment_shift
  after update on public.detachments
  for each row execute function public.snapshot_detachment_shift();

comment on table public.detachment_shift_audit is 'Tracks who changed duty_ds_start / duty_ds_end / duty_ns_start / duty_ns_end on detachments and when. Trigger early-returns when no shift-time column changed.';
