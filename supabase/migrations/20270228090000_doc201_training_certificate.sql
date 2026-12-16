-- 201 Expiring Files: HR's "License Training Certificate" becomes the ninth tracked document (PR 2 of 2; PR 1 = doc201_doc_keys()).
--
-- WHY. HR tracks a licence-training certificate expiry per guard. The record type already exists (document_types.training_sbr, seeded in
-- 20260605211001, 0 records live) but was optional and expiry-less. (1) doc201_doc_keys() gains 'training_sbr' (appended, DOC201_DOC_KEYS order),
-- so every doc201 expiry RPC counts it with no body change. (2) The type is relabelled and made required with an expiry and the 60/30/7 reminders
-- (APE / Chest PA precedent, 20260805120000): the Missing tab counts every is_required type, which is why this flip waits for the import to read
-- the column (the same release). sort_order stays 80, default_validity_months stays NULL (no known validity: HR's date is the truth).
--
-- Replay-safe, no assertions. ROLLBACK: re-run the seven-key CREATE OR REPLACE from 20270227090000_doc201_doc_keys_helper.sql and
-- UPDATE document_types SET label = 'Training / SBR Cert', requires_expiry = false, is_required = false WHERE key = 'training_sbr'.

CREATE OR REPLACE FUNCTION public.doc201_doc_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT ARRAY['neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray','training_sbr']::text[]
$$;

COMMENT ON FUNCTION public.doc201_doc_keys() IS
  'The 201 Expiring Files document keys (document_types.key), in DOC201_DOC_KEYS order: the one SQL copy of lib/doc201/expiry.ts DOC201_DOC_KEYS. The doc201 expiry RPCs filter on dt.key = ANY (public.doc201_doc_keys()). A new tracked key is added here and in DOC201_DOC_KEYS together.';

REVOKE ALL ON FUNCTION public.doc201_doc_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_doc_keys() TO authenticated, service_role;

UPDATE public.document_types
SET label           = 'License Training Certificate',
    requires_expiry = true,
    is_required     = true,
    is_active       = true,
    reminder_days   = '{60,30,7}',
    updated_at      = now()
WHERE key = 'training_sbr';
