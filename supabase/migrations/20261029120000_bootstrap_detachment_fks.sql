-- supabase/migrations/20261029120000_bootstrap_detachment_fks.sql
--
-- Replay parity: give branch_guard_slots, guard_slot_history and temp_out_guards the foreign keys they have on live.
-- WHY. These three are out-of-band tables; 000_bootstrap_out_of_band.sql recreates them on purpose WITHOUT foreign
-- keys, and 20261006200000 / 20260824170000 added only the employee ones. PostgREST discovers embeds from foreign keys,
-- so on any from-zero replay (local stack, CI e2e) the Stores master list's
--   temp_out_guards ... detachments(name)   (app/dashboard/admin/master-lists/stores/page.tsx)
-- fails with PGRST200 and the temporary-out table loses its branch names. Same bug class as #1553 / 20261028120000.
-- Plan: docs/superpowers/plans/2026-10-29-replay-parity-batch.md (T1).
-- Step 0 (read-only catalog query on EWI live, 2026-10-29, all validated): live has exactly these four more FKs:
--   branch_guard_slots_detachment_id_fkey  branch_guard_slots(detachment_id) -> detachments(id) ON DELETE CASCADE
--   guard_slot_history_detachment_id_fkey  guard_slot_history(detachment_id) -> detachments(id) ON DELETE CASCADE
--   guard_slot_history_changed_by_fkey     guard_slot_history(changed_by)    -> auth.users(id)  ON DELETE SET NULL
--   temp_out_guards_detachment_id_fkey     temp_out_guards(detachment_id)    -> detachments(id) ON DELETE SET NULL
-- so on live every block below takes the "already present" branch and changes nothing.
--
-- Each existing FK is found by SHAPE, never by name: a second FK on the same pair under another name would make a
-- PostgREST embed ambiguous (PGRST201). Exact array equality on conkey/confkey rejects composite FKs and FKs to another
-- table or column. One guarded block per FK; decision table (orphans are counted first):
--   matching FK, validated                  -> NOTICE, no-op
--   matching FK, NOT VALID, no orphans      -> NOTICE, left as is (never validate silently)
--   matching NOT VALID FK / no FK, orphans  -> RAISE EXCEPTION with the count, nothing changed
--   no matching FK, no orphans              -> ADD CONSTRAINT <live name> ... <live ON DELETE action>
-- An orphan is a non-NULL value with no parent row; for the nullable columns (guard_slot_history.changed_by,
-- temp_out_guards.detachment_id) NULL rows are fine. The whole file is one transaction: an orphan in a later block rolls
-- back an FK an earlier block added. No migration seeds these tables, so on a replay they are empty here.
-- Indexes: temp_out_guards(detachment_id) and guard_slot_history(changed_by) come from 20260509120000_perf_sweep_fk_indexes.sql;
-- no migration indexes branch_guard_slots(detachment_id) / guard_slot_history(detachment_id) separately (the UNIQUE
-- (detachment_id, slot_number) on branch_guard_slots covers the former on live), and this file adds none.

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

-- branch_guard_slots.detachment_id -> detachments(id) ON DELETE CASCADE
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
  WHERE attrelid = 'public.branch_guard_slots'::regclass AND attname = 'detachment_id' AND NOT attisdropped;
  SELECT attnum INTO v_ref_att
  FROM pg_attribute
  WHERE attrelid = 'public.detachments'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_src_att IS NULL OR v_ref_att IS NULL THEN
    RAISE EXCEPTION 'branch_guard_slots.detachment_id or public.detachments.id not found — the schema is not what this migration assumes';
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.branch_guard_slots'::regclass
    AND c.confrelid = 'public.detachments'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];

  -- The column is NOT NULL, so an orphan is a detachment_id with no public.detachments.id.
  SELECT count(*) INTO v_orphans
  FROM public.branch_guard_slots t
  WHERE NOT EXISTS (SELECT 1 FROM public.detachments p WHERE p.id = t.detachment_id);

  IF v_has_match AND v_validated THEN
    RAISE NOTICE 'branch_guard_slots.detachment_id -> public.detachments foreign key already present — no-op';
    RETURN;
  END IF;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'branch_guard_slots has % row(s) whose detachment_id matches no public.detachments.id — cannot %; nothing changed, the owner decides',
      v_orphans,
      CASE WHEN v_has_match THEN 'trust the existing NOT VALID foreign key' ELSE 'add the foreign key' END;
  END IF;

  IF v_has_match THEN
    RAISE NOTICE 'branch_guard_slots.detachment_id -> public.detachments foreign key present but NOT VALID — left as is';
    RETURN;
  END IF;

  ALTER TABLE public.branch_guard_slots
    ADD CONSTRAINT branch_guard_slots_detachment_id_fkey
    FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE CASCADE;
END $$;

-- guard_slot_history.detachment_id -> detachments(id) ON DELETE CASCADE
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
  WHERE attrelid = 'public.guard_slot_history'::regclass AND attname = 'detachment_id' AND NOT attisdropped;
  SELECT attnum INTO v_ref_att
  FROM pg_attribute
  WHERE attrelid = 'public.detachments'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_src_att IS NULL OR v_ref_att IS NULL THEN
    RAISE EXCEPTION 'guard_slot_history.detachment_id or public.detachments.id not found — the schema is not what this migration assumes';
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.guard_slot_history'::regclass
    AND c.confrelid = 'public.detachments'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];

  -- The column is NOT NULL, so an orphan is a detachment_id with no public.detachments.id.
  SELECT count(*) INTO v_orphans
  FROM public.guard_slot_history t
  WHERE NOT EXISTS (SELECT 1 FROM public.detachments p WHERE p.id = t.detachment_id);

  IF v_has_match AND v_validated THEN
    RAISE NOTICE 'guard_slot_history.detachment_id -> public.detachments foreign key already present — no-op';
    RETURN;
  END IF;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'guard_slot_history has % row(s) whose detachment_id matches no public.detachments.id — cannot %; nothing changed, the owner decides',
      v_orphans,
      CASE WHEN v_has_match THEN 'trust the existing NOT VALID foreign key' ELSE 'add the foreign key' END;
  END IF;

  IF v_has_match THEN
    RAISE NOTICE 'guard_slot_history.detachment_id -> public.detachments foreign key present but NOT VALID — left as is';
    RETURN;
  END IF;

  ALTER TABLE public.guard_slot_history
    ADD CONSTRAINT guard_slot_history_detachment_id_fkey
    FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE CASCADE;
END $$;

-- guard_slot_history.changed_by -> users(id) ON DELETE SET NULL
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
  WHERE attrelid = 'public.guard_slot_history'::regclass AND attname = 'changed_by' AND NOT attisdropped;
  SELECT attnum INTO v_ref_att
  FROM pg_attribute
  WHERE attrelid = 'auth.users'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_src_att IS NULL OR v_ref_att IS NULL THEN
    RAISE EXCEPTION 'guard_slot_history.changed_by or auth.users.id not found — the schema is not what this migration assumes';
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.guard_slot_history'::regclass
    AND c.confrelid = 'auth.users'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];

  -- The column is nullable, so an orphan is a NON-NULL changed_by with no auth.users.id.
  SELECT count(*) INTO v_orphans
  FROM public.guard_slot_history t
  WHERE t.changed_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users p WHERE p.id = t.changed_by);

  IF v_has_match AND v_validated THEN
    RAISE NOTICE 'guard_slot_history.changed_by -> auth.users foreign key already present — no-op';
    RETURN;
  END IF;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'guard_slot_history has % row(s) whose changed_by matches no auth.users.id — cannot %; nothing changed, the owner decides',
      v_orphans,
      CASE WHEN v_has_match THEN 'trust the existing NOT VALID foreign key' ELSE 'add the foreign key' END;
  END IF;

  IF v_has_match THEN
    RAISE NOTICE 'guard_slot_history.changed_by -> auth.users foreign key present but NOT VALID — left as is';
    RETURN;
  END IF;

  ALTER TABLE public.guard_slot_history
    ADD CONSTRAINT guard_slot_history_changed_by_fkey
    FOREIGN KEY (changed_by) REFERENCES auth.users(id) ON DELETE SET NULL;
END $$;

-- temp_out_guards.detachment_id -> detachments(id) ON DELETE SET NULL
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
  WHERE attrelid = 'public.temp_out_guards'::regclass AND attname = 'detachment_id' AND NOT attisdropped;
  SELECT attnum INTO v_ref_att
  FROM pg_attribute
  WHERE attrelid = 'public.detachments'::regclass AND attname = 'id' AND NOT attisdropped;
  IF v_src_att IS NULL OR v_ref_att IS NULL THEN
    RAISE EXCEPTION 'temp_out_guards.detachment_id or public.detachments.id not found — the schema is not what this migration assumes';
  END IF;

  SELECT count(*) > 0, COALESCE(bool_or(c.convalidated), false)
    INTO v_has_match, v_validated
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid  = 'public.temp_out_guards'::regclass
    AND c.confrelid = 'public.detachments'::regclass
    AND c.conkey    = ARRAY[v_src_att]
    AND c.confkey   = ARRAY[v_ref_att];

  -- The column is nullable, so an orphan is a NON-NULL detachment_id with no public.detachments.id.
  SELECT count(*) INTO v_orphans
  FROM public.temp_out_guards t
  WHERE t.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments p WHERE p.id = t.detachment_id);

  IF v_has_match AND v_validated THEN
    RAISE NOTICE 'temp_out_guards.detachment_id -> public.detachments foreign key already present — no-op';
    RETURN;
  END IF;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION 'temp_out_guards has % row(s) whose detachment_id matches no public.detachments.id — cannot %; nothing changed, the owner decides',
      v_orphans,
      CASE WHEN v_has_match THEN 'trust the existing NOT VALID foreign key' ELSE 'add the foreign key' END;
  END IF;

  IF v_has_match THEN
    RAISE NOTICE 'temp_out_guards.detachment_id -> public.detachments foreign key present but NOT VALID — left as is';
    RETURN;
  END IF;

  ALTER TABLE public.temp_out_guards
    ADD CONSTRAINT temp_out_guards_detachment_id_fkey
    FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE SET NULL;
END $$;

-- PostgREST caches relationships; reload so the new FKs are visible to embeds.
NOTIFY pgrst, 'reload schema';
