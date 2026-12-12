-- Doc201 renewal workflow: supervisor-submitted renewal scans, admin-approved.
-- Spec: docs/superpowers/specs/2026-07-26-doc201-renewal-workflow-design.md

-- 1. Submissions table (queue source of truth) -----------------------------
CREATE TABLE IF NOT EXISTS public.doc201_renewal_submissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id) ON DELETE RESTRICT,
  detachment_id    uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','rejected','withdrawn','confirmed_by_import')),
  old_expiry       date,
  proposed_expiry  date NOT NULL,
  document_number  text,
  file_path        text NOT NULL,
  file_name        text,
  file_size        int,
  mime_type        text,
  submitted_by     uuid NOT NULL REFERENCES auth.users(id),
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES auth.users(id),
  decided_at       timestamptz,
  rejected_reason  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- One live submission per guard × doc type.
CREATE UNIQUE INDEX IF NOT EXISTS uq_drs_pending
  ON public.doc201_renewal_submissions (employee_id, document_type_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_drs_status_submitted
  ON public.doc201_renewal_submissions (status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_drs_employee
  ON public.doc201_renewal_submissions (employee_id);
CREATE INDEX IF NOT EXISTS idx_drs_detachment_pending
  ON public.doc201_renewal_submissions (detachment_id) WHERE status = 'pending';

ALTER TABLE public.doc201_renewal_submissions ENABLE ROW LEVEL SECURITY;
-- Read-open to staff (matches employee_document_records / events pattern);
-- ALL writes via service-role behind app gates.
CREATE POLICY doc201_renewal_submissions_read ON public.doc201_renewal_submissions
  FOR SELECT TO authenticated USING (true);

GRANT SELECT ON public.doc201_renewal_submissions TO authenticated;
GRANT ALL    ON public.doc201_renewal_submissions TO service_role;

-- 2. Denormalized pending marker on the record -----------------------------
ALTER TABLE public.employee_document_records
  ADD COLUMN IF NOT EXISTS pending_renewal_id uuid
  REFERENCES public.doc201_renewal_submissions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_edr_pending_renewal
  ON public.employee_document_records (pending_renewal_id)
  WHERE pending_renewal_id IS NOT NULL;

-- 3. Audit fn: exclude marker churn (submissions table IS the audit trail
--    for these transitions). Same body as 20260605_120000, one more name in
--    the exclusion list. Trigger unchanged (references fn by name).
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
      -- exclude bookkeeping + reminder-stamp churn + renewal-marker churn so
      -- the cron sweep / renewal queue never spam the audit.
      if (v_new -> v_key) is distinct from (v_old -> v_key)
         and v_key not in ('updated_at','updated_by','reminded_thresholds','pending_renewal_id') then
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

-- 4. Events learn a second source (approved renewals) ----------------------
ALTER TABLE public.employee_document_events ALTER COLUMN batch_id DROP NOT NULL;
ALTER TABLE public.employee_document_events
  ADD COLUMN IF NOT EXISTS submission_id uuid
  REFERENCES public.doc201_renewal_submissions(id) ON DELETE SET NULL;
ALTER TABLE public.employee_document_events
  ADD CONSTRAINT chk_ede_source CHECK (batch_id IS NOT NULL OR submission_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ede_submission
  ON public.employee_document_events (submission_id) WHERE submission_id IS NOT NULL;

-- 5. League RPC excludes pending docs (both arms). Same body as 20260724
--    version otherwise.
SET check_function_bodies = off;
CREATE OR REPLACE FUNCTION public.doc201_expired_by_detachment(p_today date)
RETURNS TABLE(
  detachment_id      uuid,
  detachment_name    text,
  expired_docs       bigint,
  guards_affected    bigint,
  worst_days_overdue int,
  per_type           jsonb
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH expired AS (
    SELECT e.detachment_id, r.employee_id, dt.key AS doc_key,
           (p_today - r.expiry_date)::int AS days_overdue
    FROM public.employee_document_records r
    JOIN public.document_types dt ON dt.id = r.document_type_id
    JOIN public.employees e ON e.id = r.employee_id
    WHERE r.expiry_date IS NOT NULL
      AND r.expiry_date < p_today
      AND r.pending_renewal_id IS NULL
      AND dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance')
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
    UNION ALL
    SELECT e.detachment_id, e.id AS employee_id, 'lesc' AS doc_key,
           (p_today - e.license_expiry_date)::int AS days_overdue
    FROM public.employees e
    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < p_today
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND NOT EXISTS (
        SELECT 1 FROM public.employee_document_records pr
        JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id
          AND pdt.key = 'security_license'
          AND pr.pending_renewal_id IS NOT NULL
      )
  ),
  totals AS (
    SELECT x.detachment_id,
           COUNT(*)::bigint            AS expired_docs,
           COUNT(DISTINCT x.employee_id)::bigint AS guards_affected,
           MAX(x.days_overdue)::int    AS worst_days_overdue
    FROM expired x
    GROUP BY x.detachment_id
  ),
  per AS (
    SELECT x.detachment_id, x.doc_key, COUNT(*)::int AS n
    FROM expired x
    GROUP BY x.detachment_id, x.doc_key
  ),
  per_json AS (
    SELECT p.detachment_id, jsonb_object_agg(p.doc_key, p.n) AS per_type
    FROM per p
    GROUP BY p.detachment_id
  )
  SELECT t.detachment_id,
         COALESCE(d.name, 'Unassigned') AS detachment_name,
         t.expired_docs,
         t.guards_affected,
         t.worst_days_overdue,
         COALESCE(pj.per_type, '{}'::jsonb) AS per_type
  FROM totals t
  LEFT JOIN public.detachments d ON d.id = t.detachment_id
  LEFT JOIN per_json pj ON pj.detachment_id IS NOT DISTINCT FROM t.detachment_id
  ORDER BY t.expired_docs DESC, t.guards_affected DESC, detachment_name ASC
$$;
GRANT EXECUTE ON FUNCTION public.doc201_expired_by_detachment(date) TO authenticated, service_role;

-- 6. Storage: supervisors may write ONLY under renewals/ in the
--    employee-documents bucket (admins already have full write via the
--    existing employee_documents_obj_insert/delete policies).
drop policy if exists employee_documents_renewals_insert on storage.objects;
create policy employee_documents_renewals_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'employee-documents' and name like 'renewals/%' and exists (
    select 1 from public.profiles p where p.id = (select auth.uid())
      and p.roles && array['supervisor']::text[]));
drop policy if exists employee_documents_renewals_delete on storage.objects;
create policy employee_documents_renewals_delete on storage.objects for delete to authenticated
  using (bucket_id = 'employee-documents' and name like 'renewals/%' and exists (
    select 1 from public.profiles p where p.id = (select auth.uid())
      and p.roles && array['supervisor']::text[]));

-- 7. Notification registry seeds -------------------------------------------
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','doc201_renewal.submitted','201 renewal submitted',
   'A supervisor submitted a renewed 201 document scan for verification. Review it on Expiring Files → Renewals.',
   'Deployment','medium',true,true,array['in_app'],false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-26'),
  ('admin','doc201_renewal.aging','201 renewals awaiting review',
   'Daily check: nudges when supervisor-submitted 201 renewals have been waiting more than 3 days for admin review.',
   'Deployment','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-26'),
  ('supervisor','doc201_renewal.decided','201 renewal reviewed',
   'Your submitted 201 document renewal was approved or rejected by an admin.',
   'Deployment','medium',false,true,array['in_app'],false,
   '[{"t":"filer"}]'::jsonb,
   true,'2026-07-26')
on conflict (source, key) do nothing;

-- Cursor for the aging re-nudge window (empty = never nudged).
insert into public.app_settings (key, value) values
  ('doc201.renewal_aging.last_nudge_date','')
on conflict (key) do nothing;
