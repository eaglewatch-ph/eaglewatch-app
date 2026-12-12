-- IDOF: record WHO sent a line to Accounting.
--
-- idof_entries.accounting_informed_at (the date the line was "Sent to Accounting") has never said who sent it. This adds
-- accounting_informed_by, stamped by a trigger from the acting user, so the ledger / hub history / CSV can show the name.
--
-- Design
--   * FK -> public.profiles(id) ON DELETE SET NULL, like the other actor columns on the IDOF tables
--     (idof_import_runs.created_by, idof_import_aliases.created_by). PostgREST embeds it as profiles!accounting_informed_by.
--   * BEFORE INSERT OR UPDATE OF accounting_informed_at, accounting_informed_by trigger, SECURITY INVOKER (it reads no table, so
--     there is nothing to elevate; no grants to manage). The acting user is auth.uid() read from the JWT claims, and only when the
--     JWT role is 'authenticated': service_role (the augmentation closeout auto-stamp's service callers, the sheet import) and
--     no-JWT callers (migrations, postgres) have no user, so they stamp NULL. A client-supplied value is never trusted: the
--     column is overwritten on every INSERT and on every UPDATE that names either column (the column list includes
--     accounting_informed_by itself, so a PATCH of ONLY that column cannot spoof it).
--   * Date set or changed to a non-null value -> the actor; cleared -> NULL; date unchanged -> the stored value is kept, EXCEPT
--     when the stored actor's profile no longer exists: deleting a profile (auth.users cascade, deleteUserAccount) runs the FK's
--     ON DELETE SET NULL, itself an UPDATE OF accounting_informed_by that fires this trigger with the date unchanged. Restoring
--     the old uuid there would undo the cleanup (the delete fails with 23503, or leaves a dangling reference), so a NULL write
--     is let through when the profile named by OLD.accounting_informed_by is gone. A client cannot use this: while that profile
--     exists a NULL (or any other uuid) is still reverted, and a client cannot delete a profile to create the case.
--     Why an existence check and not a role / depth test: the RI action runs as the owner of idof_entries (RLS-exempt), so
--     this SECURITY INVOKER trigger reads profiles fine and sees the already-deleted row; a client PATCH runs as the caller,
--     for whom the row is either visible (admins read profiles) or hidden, and the extra current_user test below makes the
--     hidden case safe too. pg_trigger_depth() would also be > 1 for any trigger-driven write, so it is not used.
--   * Writable only by whoever may already write idof_entries (admin RLS policies, unchanged); no policy or grant change.
--
-- No backfill. The audit log cannot say who stamped a past date: only the one-click "Sent today" action logs the actor
-- (idof.accounting_mark, since 2026-11-03); dates typed in the IDOF form, the notice auto-stamp (accounting-notify,
-- augmentation closeout) and the sheet import are not audited, and a one-click date may have been edited afterwards.
-- Existing rows stay NULL = unknown, and the UI keeps its current wording for them.

alter table public.idof_entries
  add column if not exists accounting_informed_by uuid null
    references public.profiles(id) on delete set null;

-- FK index coverage (repo policy, 20260509120000_perf_sweep_fk_indexes.sql): the ON DELETE SET NULL action runs
-- `update ... where accounting_informed_by = $1` on every profile delete. Partial: most rows stay NULL. The sibling
-- IDOF actor FKs (idof_import_runs.created_by / reverted_by, idof_import_aliases.created_by) were unindexed too.
create index if not exists idx_idof_entries_accounting_informed_by
  on public.idof_entries (accounting_informed_by) where accounting_informed_by is not null;
create index if not exists idx_idof_import_runs_created_by
  on public.idof_import_runs (created_by);
create index if not exists idx_idof_import_runs_reverted_by
  on public.idof_import_runs (reverted_by) where reverted_by is not null;
create index if not exists idx_idof_import_aliases_created_by
  on public.idof_import_aliases (created_by);

comment on column public.idof_entries.accounting_informed_by is
  'Who sent the line to Accounting: stamped by idof_entries_stamp_informed_by() from the acting user whenever accounting_informed_at is set or changed; NULL when unknown (system/service writes, rows from before this column).';

create or replace function public.idof_entries_stamp_informed_by()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_claims jsonb := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_actor  uuid  := case when v_claims ->> 'role' = 'authenticated' then auth.uid() end;
begin
  if tg_op = 'INSERT' then
    new.accounting_informed_by := case when new.accounting_informed_at is not null then v_actor end;
  elsif new.accounting_informed_at is null then
    new.accounting_informed_by := null;
  elsif new.accounting_informed_at is distinct from old.accounting_informed_at then
    new.accounting_informed_by := v_actor;
  elsif new.accounting_informed_by is null
        and old.accounting_informed_by is not null
        and current_user not in ('anon', 'authenticated')
        and not exists (select 1 from public.profiles p where p.id = old.accounting_informed_by) then
    -- The FK action (ON DELETE SET NULL) for a deleted profile: let the NULL stand (see header).
    null;
  else
    new.accounting_informed_by := old.accounting_informed_by;
  end if;
  return new;
end;
$$;

drop trigger if exists idof_entries_stamp_informed_by_trg on public.idof_entries;
create trigger idof_entries_stamp_informed_by_trg
  before insert or update of accounting_informed_at, accounting_informed_by on public.idof_entries
  for each row execute function public.idof_entries_stamp_informed_by();
