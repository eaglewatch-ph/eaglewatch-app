-- Fix: `text[] || 'name'` interprets the string as a malformed array
-- literal. Use array_append() for single-element appends.

create or replace function public.snapshot_detachment_shift()
returns trigger language plpgsql security definer as $$
declare
  changed text[] := array[]::text[];
begin
  if tg_op = 'UPDATE' then
    if new.duty_ds_start is distinct from old.duty_ds_start then changed := array_append(changed, 'duty_ds_start'); end if;
    if new.duty_ds_end   is distinct from old.duty_ds_end   then changed := array_append(changed, 'duty_ds_end');   end if;
    if new.duty_ns_start is distinct from old.duty_ns_start then changed := array_append(changed, 'duty_ns_start'); end if;
    if new.duty_ns_end   is distinct from old.duty_ns_end   then changed := array_append(changed, 'duty_ns_end');   end if;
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
