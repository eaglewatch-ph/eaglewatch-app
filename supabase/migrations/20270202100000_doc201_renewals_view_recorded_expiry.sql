-- #3320 + #2745: two columns APPENDED to the Renewals tab view v_doc201_renewal_submissions.
--   recorded_expiry = coalesce(approved_expiry, proposed_expiry): the date the History table shows (DecidedExpiry), so the Expiry sort can order by it
--     (a renewal proposed for January and corrected to December sorted by January before).
--   claim_id: the approve claim a stuck attempt left behind (status approved AND claim_id set, older than STALE_CLAIM_MINUTES), so the waiting
--     list can show it as stuck. An opaque uuid, no personal data.
-- Every existing column keeps its name and position (CREATE OR REPLACE VIEW only allows additions at the end). The select list is restated
-- verbatim from 20261109150000 section 6 (the last definition of this view). security_invoker stays on, so the base table's RLS still applies to the
-- caller; grants are unchanged (CREATE OR REPLACE keeps them): SELECT for authenticated and service_role, nothing for anon (20260922120000).
-- DEPLOY: apply BEFORE the code deploys (queries.ts selects recorded_expiry and claim_id); additive, safe to apply first.
-- BACKOUT: CREATE OR REPLACE VIEW cannot drop columns, so: DROP VIEW public.v_doc201_renewal_submissions, then CREATE it again from
--   20261109150000 section 6 WITH (security_invoker = true), GRANT SELECT to authenticated and service_role, and REVOKE ALL from anon
--   (a fresh view gets default privileges). Only valid once nothing selects the two columns.
CREATE OR REPLACE VIEW public.v_doc201_renewal_submissions
WITH (security_invoker = true) AS
  SELECT r.id,
    r.employee_id,
    r.document_type_id,
    r.detachment_id,
    r.status,
    r.old_expiry,
    r.proposed_expiry,
    r.approved_expiry,
    r.document_number,
    r.file_path,
    r.file_name,
    r.mime_type,
    r.submitted_by,
    r.submitted_at,
    r.decided_by,
    r.decided_at,
    r.rejected_reason,
    e.full_name AS employee_name,
    e.guard_code,
    e.user_id AS employee_user_id,
    e.linked_user_ids AS employee_linked_user_ids,
    d.name AS detachment_name,
    dt.label AS document_label,
    dt.key AS document_key,
    r.issue_date,
    r.hard_copy_promise_id,
    r.hard_copy_promised_by,
    r.hard_copy_promise_made_at,
    r.hard_copy_promise_kind,
    r.hard_copy_collected_on,
    r.hard_copy_promiser_role,
    COALESCE(r.approved_expiry, r.proposed_expiry) AS recorded_expiry,
    r.claim_id
   FROM doc201_renewal_submissions r
     JOIN employees e ON e.id = r.employee_id
     LEFT JOIN detachments d ON d.id = r.detachment_id
     JOIN document_types dt ON dt.id = r.document_type_id;
