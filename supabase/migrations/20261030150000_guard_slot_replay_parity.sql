-- supabase/migrations/20261030150000_guard_slot_replay_parity.sql
--
-- Replay parity: give guard_slot_history its time index and branch_guard_slots its (detachment_id, slot_number) unique key.
-- WHY. Both tables are out-of-band; 000_bootstrap_out_of_band.sql recreates them with only primary keys, and no later
-- migration adds these two objects (20260509120000_perf_sweep_fk_indexes.sql indexes changed_by / new_employee_id /
-- old_employee_id only; 20261029120000_bootstrap_detachment_fks.sql notes no migration indexes
-- guard_slot_history(detachment_id) and relies on the UNIQUE "on live"). The app upserts slots with
--   .upsert(..., { onConflict: 'detachment_id,slot_number' })   (app/dashboard/admin/master-lists/_shared/slot-actions.ts)
-- which Postgres refuses (42P10, no unique or exclusion constraint matching the ON CONFLICT specification) on any
-- from-zero replay (local stack, CI e2e) without that key.
-- Step 0 (read-only catalog query on EWI live, 2026-10-30): live has exactly
--   CREATE INDEX idx_gsh_det_time ON public.guard_slot_history USING btree (detachment_id, changed_at DESC)
--   branch_guard_slots_detachment_id_slot_number_key  UNIQUE (detachment_id, slot_number), not deferrable
-- so on live this file changes nothing (the index is IF NOT EXISTS, the unique block takes its "already covered" branch).
--
-- Index: CREATE INDEX IF NOT EXISTS, same name and definition as live.
-- Unique key, one guarded block; decision table (the key is found by SHAPE, never by name: any UNIQUE or PRIMARY KEY
-- constraint whose columns are exactly {detachment_id, slot_number}, in either order):
--   matching constraint, not deferrable            -> NOTICE, no-op
--   matching constraint, DEFERRABLE                -> RAISE EXCEPTION (ON CONFLICT cannot use a deferrable key), nothing changed
--   no match, a relation already named like the key -> RAISE EXCEPTION (cannot guess what it is), nothing changed
--   no match, duplicate (detachment_id, slot_number) groups -> RAISE EXCEPTION with the group COUNT only (never the
--                                                       values, never a dedupe), nothing changed
--   no match, no duplicates                         -> ADD CONSTRAINT <live name> UNIQUE (detachment_id, slot_number)
-- The whole file is one transaction: an exception in the block also rolls back the index created above it. No migration
-- seeds these tables, so on a replay they are empty here. Idempotent: a second run takes the no-op branches.

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX IF NOT EXISTS idx_gsh_det_time ON public.guard_slot_history (detachment_id, changed_at DESC);

DO $$
DECLARE
  v_det_att   int2;
  v_slot_att  int2;
  v_match     int;
  v_deferrable int;
  v_dup       bigint;
BEGIN
  SELECT attnum INTO v_det_att
  FROM pg_attribute
  WHERE attrelid = 'public.branch_guard_slots'::regclass AND attname = 'detachment_id' AND NOT attisdropped;
  SELECT attnum INTO v_slot_att
  FROM pg_attribute
  WHERE attrelid = 'public.branch_guard_slots'::regclass AND attname = 'slot_number' AND NOT attisdropped;
  IF v_det_att IS NULL OR v_slot_att IS NULL THEN
    RAISE EXCEPTION 'branch_guard_slots.detachment_id or slot_number not found — the schema is not what this migration assumes';
  END IF;

  -- Exactly the two columns, any order (array_length guards against a wider composite key that merely contains them).
  SELECT count(*), count(*) FILTER (WHERE c.condeferrable)
    INTO v_match, v_deferrable
  FROM pg_constraint c
  WHERE c.contype IN ('u', 'p')
    AND c.conrelid = 'public.branch_guard_slots'::regclass
    AND array_length(c.conkey, 1) = 2
    AND c.conkey @> ARRAY[v_det_att, v_slot_att]
    AND c.conkey <@ ARRAY[v_det_att, v_slot_att];

  IF v_match > 0 THEN
    IF v_deferrable > 0 THEN
      RAISE EXCEPTION 'branch_guard_slots has a DEFERRABLE unique key on (detachment_id, slot_number) — ON CONFLICT (detachment_id, slot_number) cannot use it; nothing changed, the owner decides';
    END IF;
    RAISE NOTICE 'branch_guard_slots already has a unique key on (detachment_id, slot_number) — no-op';
    RETURN;
  END IF;

  -- A constraint or index already carrying the name (but not the shape) would make ADD CONSTRAINT fail obscurely.
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE relname = 'branch_guard_slots_detachment_id_slot_number_key' AND relnamespace = 'public'::regnamespace
  ) OR EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'branch_guard_slots_detachment_id_slot_number_key' AND conrelid = 'public.branch_guard_slots'::regclass
  ) THEN
    RAISE EXCEPTION 'a relation or constraint named branch_guard_slots_detachment_id_slot_number_key already exists but is not a unique key on exactly (detachment_id, slot_number) — cannot add the key; nothing changed, the owner decides';
  END IF;

  SELECT count(*) INTO v_dup
  FROM (
    SELECT 1 FROM public.branch_guard_slots GROUP BY detachment_id, slot_number HAVING count(*) > 1
  ) d;
  IF v_dup > 0 THEN
    RAISE EXCEPTION 'branch_guard_slots has % duplicate (detachment_id, slot_number) group(s) — cannot add the unique key; nothing changed (no rows touched), the owner decides', v_dup;
  END IF;

  ALTER TABLE public.branch_guard_slots
    ADD CONSTRAINT branch_guard_slots_detachment_id_slot_number_key UNIQUE (detachment_id, slot_number);
END $$;
