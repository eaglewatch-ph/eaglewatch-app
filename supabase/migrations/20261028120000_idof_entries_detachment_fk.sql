-- supabase/migrations/20261028120000_idof_entries_detachment_fk.sql
--
-- Replay parity: give idof_entries the detachment foreign key it has on live.
-- WHY. idof_entries is an out-of-band table; 000_bootstrap_out_of_band.sql recreates it on purpose
-- WITHOUT foreign keys and nothing later adds this one. PostgREST discovers embeds from foreign keys,
-- so on any from-zero replay (local stack, CI e2e) the select
--   idof_entries ... detachments!detachment_id!inner(client_id)
-- (lib/unmanned/load-gaps.ts, app/dashboard/admin/clients/idof/actions.ts,
-- app/api/cron/idof-paper-trail-nudge/route.ts) fails with PGRST200 and the Manpower Deviation page breaks.
-- Plan: docs/superpowers/plans/2026-10-28-idof-detachment-fk.md.
-- Step 0 (read-only catalog query on EWI live, 2026-10-28): live already has
--   idof_entries_detachment_id_fkey FOREIGN KEY (detachment_id) REFERENCES detachments(id) ON DELETE CASCADE
-- and it is validated, so on live this migration takes the "already present" branch and changes nothing.
--
-- The existing FK is found by SHAPE, never by name: a second FK on the same pair under another name would make
-- PostgREST's `!detachment_id` hint ambiguous (PGRST201). Exact array equality on conkey/confkey rejects composite
-- FKs and FKs to another table or column. Decision table (orphans are counted first):
--   matching FK, validated                  -> NOTICE, no-op
--   matching FK, NOT VALID, no orphans      -> NOTICE, left as is (never validate silently)
--   matching NOT VALID FK / no FK, orphans  -> RAISE EXCEPTION with the count, nothing changed
--   no matching FK, no orphans              -> ADD CONSTRAINT idof_entries_detachment_id_fkey ... ON DELETE CASCADE
-- No migration seeds idof_entries, so on a replay the table is empty here. The index
-- idof_entries(detachment_id, post_type) from 041_mobile_perf_indexes.sql covers the FK column.

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_src_att   int2;
  v_ref_att   int2;
  v_has_match boolean;
  v_validated boolean;
  v_orphans   bigint;
BEGIN
  SELECT attnum INTO v_src_att
  FROM pg_attribute
  WHERE attrelid = 'public.idof_entries'::regclass AND attname = 'detachment_id' AND NOT attisdropped;
  SELECT attnum INTO v_ref_att
  FROM pg_attribute
  WHERE attrelid = 'public.detachments'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_src_att IS NULL OR v_ref_att IS NULL THEN
    RAISE EXCEPTION 'idof_entries.detachment_id or detachments.id not found — the schema is not what this migration assumes';
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.idof_entries'::regclass
    AND c.confrelid = 'public.detachments'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];

  -- The column is NOT NULL, so an orphan is a detachment_id with no detachments.id.
  SELECT count(*) INTO v_orphans
  FROM public.idof_entries i
  WHERE NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = i.detachment_id);

  IF v_has_match AND v_validated THEN
    RAISE NOTICE 'idof_entries -> detachments foreign key already present — no-op';
    RETURN;
  END IF;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'idof_entries has % row(s) whose detachment_id matches no detachments.id — cannot %; nothing changed, the owner decides',
      v_orphans,
      CASE WHEN v_has_match THEN 'trust the existing NOT VALID foreign key' ELSE 'add the foreign key' END;
  END IF;

  IF v_has_match THEN
    RAISE NOTICE 'idof_entries -> detachments foreign key present but NOT VALID — left as is';
    RETURN;
  END IF;

  ALTER TABLE public.idof_entries
    ADD CONSTRAINT idof_entries_detachment_id_fkey
    FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE CASCADE;
END $$;

-- PostgREST caches relationships; reload so the new FK is visible to embeds.
NOTIFY pgrst, 'reload schema';
