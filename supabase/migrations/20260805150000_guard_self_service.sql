-- Guard self-service (Phase 1): guards submit their own 201 renewals from a
-- "My Documents" page, riding the existing doc201_renewal_submissions queue.
-- Spec: docs/superpowers/specs/2026-08-05-guard-self-service-design.md
--
-- No new tables. Contents:
--   1. doc201_renewal_submissions.approved_expiry — what approval actually
--      wrote (differs from proposed_expiry only when the admin corrected it).
--   2. employee_document_records.guard_last_nudged_at — anti-flood stamp for
--      the guard expiry nudge (separate from reminded_thresholds: that column
--      belongs to the supervisor reminder program; the two cadences must not
--      interfere). Excluded from the audit trigger like the other churn cols.
--   3. Self-scoped storage policies: any authenticated caller may INSERT /
--      DELETE under renewals/<employeeId>/ ONLY when that employeeId resolves
--      to their own employees row (user_id OR linked_user_ids). Additive to
--      the existing supervisor-wide renewals policies.
--   4. Four notification_registry seeds (all in_app-only).

-- 1. approved_expiry ---------------------------------------------------------
ALTER TABLE public.doc201_renewal_submissions
  ADD COLUMN IF NOT EXISTS approved_expiry date;
COMMENT ON COLUMN public.doc201_renewal_submissions.approved_expiry IS
  'Expiry actually written on approval; differs from proposed_expiry only when the admin corrected it.';

-- 2. guard_last_nudged_at ----------------------------------------------------
ALTER TABLE public.employee_document_records
  ADD COLUMN IF NOT EXISTS guard_last_nudged_at timestamptz;

-- Audit fn: same body as 20260726120001, one more name in the exclusion list
-- (guard_last_nudged_at is cron churn, not a record change).
create or replace function public.snapshot_employee_document_record()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_old jsonb; v_new jsonb; v_keys text[]; v_diff text[]; v_key text;
begin
  if (TG_OP = 'INSERT') then
    v_new := to_jsonb(NEW);
    insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_by, new_row)
    values (NEW.id, NEW.employee_id, 'insert', auth.uid(), v_new);
    return NEW;
  elsif (TG_OP = 'UPDATE') then
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_keys := array(select jsonb_object_keys(v_new));
    v_diff := array[]::text[];
    foreach v_key in array v_keys loop
      -- exclude bookkeeping + reminder-stamp churn + renewal-marker churn +
      -- guard-nudge churn so crons/queues never spam the audit.
      if (v_new -> v_key) is distinct from (v_old -> v_key)
         and v_key not in ('updated_at','updated_by','reminded_thresholds','pending_renewal_id','guard_last_nudged_at') then
        v_diff := array_append(v_diff, v_key);
      end if;
    end loop;
    if array_length(v_diff, 1) is null then return NEW; end if;
    insert into public.employee_document_records_audit
      (document_record_id, employee_id, op, changed_by, old_row, new_row, changed_fields)
    values (NEW.id, NEW.employee_id, 'update', auth.uid(), v_old, v_new, v_diff);
    return NEW;
  elsif (TG_OP = 'DELETE') then
    v_old := to_jsonb(OLD);
    insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_by, old_row)
    values (OLD.id, OLD.employee_id, 'delete', auth.uid(), v_old);
    return OLD;
  end if;
  return null;
end;
$$;

-- 3. Self-scoped storage policies -------------------------------------------
-- Path convention: renewals/<employeeId>/<docKey>/<uuid>-<name>. The second
-- folder segment is the employeeId; the policy pins it to the CALLER'S OWN
-- employees row, so a guard can never upload under anyone else's prefix.
-- (storage.foldername('renewals/x/y/f.jpg') = {renewals,x,y} → [2] = x.)
drop policy if exists employee_documents_renewals_self_insert on storage.objects;
create policy employee_documents_renewals_self_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'employee-documents'
    and name like 'renewals/%'
    and exists (
      select 1 from public.employees e
      where e.id::text = (storage.foldername(name))[2]
        and (e.user_id = (select auth.uid())
             or e.linked_user_ids @> array[(select auth.uid())])
    )
  );
-- DELETE mirror: RenewalSubmitDialog removes the just-uploaded object from
-- the browser when the server action fails (no-orphan pattern).
drop policy if exists employee_documents_renewals_self_delete on storage.objects;
create policy employee_documents_renewals_self_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'employee-documents'
    and name like 'renewals/%'
    and exists (
      select 1 from public.employees e
      where e.id::text = (storage.foldername(name))[2]
        and (e.user_id = (select auth.uid())
             or e.linked_user_ids @> array[(select auth.uid())])
    )
  );
-- Deliberately NO self SELECT policy: scan viewing goes through server
-- actions minting service-role signed URLs behind an "is my row" gate.

-- 4. Notification registry seeds --------------------------------------------
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','doc201_renewal.self_submitted','201 renewal self-submitted',
   'A guard submitted their own renewed 201 document scan for verification. Review it on Expiring Files → Renewals.',
   'Deployment','medium',true,true,array['in_app'],false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-08-05'),
  ('supervisor','doc201_renewal.guard_fyi','Your guard self-submitted a renewal',
   'FYI to a detachment''s supervisors when one of their guards submits their own 201 renewal from the guard portal.',
   'Deployment','low',false,true,array['in_app'],false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   true,'2026-08-05'),
  ('personal','doc201_renewal.self_decided','Your 201 renewal was reviewed',
   'Notice to the guard when their own 201 renewal submission is approved, rejected (with the reason), or withdrawn by a supervisor/admin.',
   'Deployment','medium',false,true,array['in_app'],true,
   '[]'::jsonb,false,'2026-08-05'),
  ('personal','doc201_renewal.expiry_nudge','Renew your expiring documents',
   'Aggregated nudge to a guard with a portal account: one or more of their own 201 documents is expired or expiring, with a link to My Documents. Re-nudges every 14 days.',
   'Deployment','medium',true,true,array['in_app'],true,
   '[]'::jsonb,false,'2026-08-05')
on conflict (source, key) do nothing;
