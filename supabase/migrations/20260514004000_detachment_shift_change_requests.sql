-- SA-initiated shift-time changes go through this approval queue.
-- Admin direct edits bypass this entirely (still update detachments
-- directly, still audited via detachment_shift_audit). When an admin
-- approves a row here, the action updates detachments (firing the
-- audit trigger) and stamps reviewer_id + reviewed_at + status='approved'.

create table public.detachment_shift_change_requests (
  id              uuid primary key default gen_random_uuid(),
  detachment_id   uuid not null references public.detachments(id) on delete cascade,
  shift           text not null check (shift in ('ds','ns')),
  requested_start time,
  requested_end   time,
  old_start       time,
  old_end         time,
  proof_url       text not null,
  requested_by    uuid not null,
  requested_at    timestamptz not null default now(),
  status          text not null default 'pending' check (status in ('pending','approved','rejected')),
  reviewed_by     uuid,
  reviewed_at     timestamptz,
  review_notes    text
);

create index idx_dscr_status_detachment
  on public.detachment_shift_change_requests (status, detachment_id);
create index idx_dscr_detachment_at
  on public.detachment_shift_change_requests (detachment_id, requested_at desc);

alter table public.detachment_shift_change_requests enable row level security;

create policy sa_or_admin_select on public.detachment_shift_change_requests
  for select using (
    requested_by = auth.uid()
    OR exists (select 1 from public.profiles where id = auth.uid() and 'admin' = any(roles))
  );

create policy sa_or_admin_insert on public.detachment_shift_change_requests
  for insert with check (
    requested_by = auth.uid()
    AND (
      exists (select 1 from public.profiles where id = auth.uid() and 'admin' = any(roles))
      OR exists (
        select 1 from public.detachment_supervisors ds
        join public.employees e on e.id = ds.employee_id
        where ds.detachment_id = detachment_shift_change_requests.detachment_id
          and ds.position = 'Security Assistant'
          and e.user_id = auth.uid()
      )
    )
  );

create policy admin_update on public.detachment_shift_change_requests
  for update using (
    exists (select 1 from public.profiles where id = auth.uid() and 'admin' = any(roles))
  );

comment on table public.detachment_shift_change_requests is 'SA-initiated shift-time change requests. Pending until an admin approves or rejects. Approval applies the change to detachments (which fires detachment_shift_audit) and stamps reviewer_id.';
