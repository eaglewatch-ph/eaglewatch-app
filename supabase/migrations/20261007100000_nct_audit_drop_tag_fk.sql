-- 20261007100000_nct_audit_drop_tag_fk.sql
--
-- Fix: every DELETE of a public.non_conforming_tags row failed with
--   23503 insert or update on table "non_conforming_tag_audits" violates
--   foreign key constraint "non_conforming_tag_audits_tag_id_fkey"
-- (the Delete button, bulk delete, and deleting an employee who has tags — the
-- employee_id FK cascades to the tags).
--
-- Cause (20260504160000_non_conforming_tags.sql): the audit table's
--   tag_id uuid NOT NULL REFERENCES public.non_conforming_tags(id) ON DELETE CASCADE
-- plus trg_non_conforming_tag_audit, an AFTER ... DELETE row trigger whose
-- DELETE branch inserts an audit row for OLD.id. By then the tag row is gone,
-- so the FK check on that insert can never pass and the whole DELETE rolls
-- back. ON DELETE CASCADE only removes audit rows that already exist.
--
-- Fix: drop the FK. An audit log should outlive its subject. tag_id stays
-- uuid NOT NULL and its single-column index idx_non_conforming_tag_audits_tag_id
-- (20260509120100; it replaced the original idx_nct_audits_tag) stays, and it
-- still serves the per-tag history read; the trigger is unchanged, so its
-- DELETE branch now writes the 'delete' row (before_data = the tag snapshot)
-- and the tag's earlier create/update/resolve rows are kept. Rejected
-- alternatives (each proven in a rolled-back transaction): ON DELETE SET NULL
-- still fails the insert; a BEFORE DELETE trigger keeps the FK but the cascade
-- then wipes every audit row for the tag, including the new 'delete' one.
--
-- Idempotent (IF EXISTS). The postcondition reads pg_catalog only, so it holds
-- from zero and on prod alike.

-- BEGIN NCT-AUDIT-FK
ALTER TABLE public.non_conforming_tag_audits
  DROP CONSTRAINT IF EXISTS non_conforming_tag_audits_tag_id_fkey;

DO $nct_fk$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'public.non_conforming_tag_audits'::regclass
      AND c.contype = 'f'
      AND a.attname = 'tag_id'
  ) THEN
    RAISE EXCEPTION 'non_conforming_tag_audits.tag_id still has a foreign key';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.non_conforming_tag_audits'::regclass
      AND attname = 'tag_id' AND attnotnull AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'non_conforming_tag_audits.tag_id must stay NOT NULL';
  END IF;
END
$nct_fk$;
-- END NCT-AUDIT-FK
