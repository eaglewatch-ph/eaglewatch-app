-- supabase/migrations/20270305100000_dtr_confirmation_history_survives_rebuild.sql
-- EW #204. Needs 20270118130000 (the recorded_detachment_id stamp and the history read policy) live.
--
-- WHY. rederive_dtr_cell (every sound-off trash, restore, retime and hours edit) DELETEs a sound-off cell and replays the sound-offs, which INSERTs a NEW row with a new id. dtr_confirmation_audit.dtr_entry_id was
--   REFERENCES dtr_entries(id) ON DELETE CASCADE, so each rebuild wiped who confirmed and who unconfirmed that guard-day (live: 406 audit rows).
--
-- WHAT.
--   1. dtr_confirmation_audit.guard_id (the guard the history is about): backfilled from the parent cell, then NOT NULL, FOREIGN KEY employees(id) ON DELETE CASCADE (the action dtr_entries.guard_id has). A BEFORE INSERT
--      trigger fills it from the parent cell when the writer left it NULL (ENABLE ALWAYS, so a replica-mode session still gets a guard_id). Partial index (guard_id, work_date) WHERE dtr_entry_id IS NULL serves the re-link.
--   2. dtr_entry_id becomes NULLable and its foreign key ON DELETE SET NULL: removing a cell leaves its history without a cell.
--   3. snapshot_dtr_confirmation also writes guard_id (20270118130000 section 4 restated verbatim plus that column).
--   4. AFTER DELETE trigger on dtr_entries (SECURITY DEFINER): a removed CONFIRMED cell writes an 'unconfirmed' history row (no cell, guard / day / site of the removed cell, actor auth.uid(): NULL = system rebuild).
--      Without it the surviving history would end on 'confirmed' while the rebuilt cell is unconfirmed. Skipped when the employee row is gone (an employee delete cascading its cells).
--   5. AFTER INSERT trigger on dtr_entries (SECURITY DEFINER): history of that guard-day with no cell is re-attached to the new cell (dtr_entry_id only). recorded_detachment_id / detachment_id are NOT touched: the #2968
--      read policy trusts the recorded site, so a cell rebuilt at another site never hands the old site's history to the new site. DEFINER because the audit table has no write policy for sessions (lint:trigger-rls).
--      Every cell INSERT holds the guard-day lock (dar_claim_lock), so re-links of one guard-day serialise.
--   6. The read policy "dtr_confirmation_audit: authenticated read" (ALTER POLICY, every arm restated from 20270118130000 section 7) takes its own-row arm from the HISTORY row's own guard_id, no longer from the parent
--      cell's current guard (R1-B1): a cell re-pointed to another guard no longer hands the first guard's history to the second. It still reads through the parent cell, so a row whose cell is gone for good is
--      readable by the admin tier only. That fails closed on purpose.
--   The close row of section 4 is stamped audited_at = clock_timestamp() (R1-B4), not the column default now() (the transaction start): a confirm committed while the rebuild waited for its lock sorts BEFORE the close.
--
-- ORDER. Schema first: the audit page labels the guard from the new guard_id column, and lib/dmc/placeholder-history-inventory.json names dtr_confirmation_audit.guard_id (dmc_claim_free_text_placeholder refuses a p_history pair with no FK into employees), so this file is applied on the owner's go BEFORE the merge. Old app + new database is safe. The DDL takes brief locks
--   (lock_timeout 5 s: a busy moment refuses and changes nothing; re-run). No cell or confirmation data changes; only guard_id is added to existing audit rows.
--
-- ROLLBACK (one transaction): drop the three triggers and their functions (trg_dtr_confirmation_history_relink / _close on dtr_entries, trg_dtr_confirmation_audit_fill_guard on the audit table);
--   re-run the ALTER POLICY of 20270118130000 section 7 for dtr_confirmation_audit (own-row arm p.guard_id; it must come BEFORE drop column guard_id: the policy now reads that column);
--   delete from dtr_confirmation_audit where dtr_entry_id is null; drop the dtr_entry_id foreign key, set it NOT NULL again, re-add it ON DELETE CASCADE, drop column guard_id;
--   re-run the create or replace function public.snapshot_dtr_confirmation() of 20270118130000 section 4 verbatim.
-- replay-ok: the guard reads only objects earlier migrations created.

-- 0. Guard.
DO $pre$
BEGIN
  IF to_regclass('public.dtr_confirmation_audit') IS NULL OR to_regclass('public.dtr_entries') IS NULL OR to_regclass('public.employees') IS NULL
     OR to_regprocedure('public.snapshot_dtr_confirmation()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'dtr_confirmation_audit' AND column_name = 'recorded_detachment_id') THEN
    RAISE EXCEPTION 'dtr_confirmation_history_survives_rebuild: 20270118130000 (recorded_detachment_id) or a table this file changes is missing; nothing changed';
  END IF;
END
$pre$;

-- 1. The column (nullable until the backfill below) and the trigger that fills it, in place BEFORE the backfill so no audit row written meanwhile is left without a guard.
ALTER TABLE public.dtr_confirmation_audit ADD COLUMN IF NOT EXISTS guard_id uuid;
COMMENT ON COLUMN public.dtr_confirmation_audit.guard_id IS
  '#204: the guard the history is about (employees.id; ON DELETE CASCADE like dtr_entries.guard_id). Set by snapshot_dtr_confirmation and the cell-delete trigger, or filled from the parent cell by trg_dtr_confirmation_audit_fill_guard. With work_date it names the guard-day whose history survives a rebuilt cell; the audit page labels the guard from it.';

CREATE OR REPLACE FUNCTION public.dtr_confirmation_audit_fill_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF NEW.guard_id IS NULL AND NEW.dtr_entry_id IS NOT NULL THEN
    SELECT d.guard_id INTO NEW.guard_id FROM public.dtr_entries d WHERE d.id = NEW.dtr_entry_id;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_confirmation_audit_fill_guard() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_confirmation_audit_fill_guard() IS
  '#204: BEFORE INSERT on dtr_confirmation_audit. A writer that names only the parent cell gets guard_id from it. DEFINER: it reads dtr_entries whatever the writer''s own RLS says.';

-- DROP + CREATE inside one DO block: the file is applied verbatim through the Supabase MCP, which refuses (and never confirms) a top-level DROP.
DO $trg$
BEGIN
  DROP TRIGGER IF EXISTS trg_dtr_confirmation_audit_fill_guard ON public.dtr_confirmation_audit;
  CREATE TRIGGER trg_dtr_confirmation_audit_fill_guard
    BEFORE INSERT ON public.dtr_confirmation_audit
    FOR EACH ROW EXECUTE FUNCTION public.dtr_confirmation_audit_fill_guard();
  ALTER TABLE public.dtr_confirmation_audit ENABLE ALWAYS TRIGGER trg_dtr_confirmation_audit_fill_guard;
END
$trg$;

-- 2. Backfill, NOT NULL, the guard foreign key and the cell foreign key action: ONE DO block = one transaction on every apply path.
DO $hist$
DECLARE
  v_name text;
  v_del  "char";
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- every existing row has a cell (dtr_entry_id was NOT NULL with a cascading foreign key): the guard is that cell's
  UPDATE public.dtr_confirmation_audit a
     SET guard_id = d.guard_id
    FROM public.dtr_entries d
   WHERE d.id = a.dtr_entry_id AND a.guard_id IS NULL;
  ALTER TABLE public.dtr_confirmation_audit ALTER COLUMN guard_id SET NOT NULL;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.dtr_confirmation_audit'::regclass AND c.contype = 'f' AND c.confrelid = 'public.employees'::regclass) THEN
    ALTER TABLE public.dtr_confirmation_audit
      ADD CONSTRAINT dtr_confirmation_audit_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE NOT VALID;
  END IF;
  ALTER TABLE public.dtr_confirmation_audit VALIDATE CONSTRAINT dtr_confirmation_audit_guard_id_fkey;

  -- the cell foreign key: looked up by the catalog, never by an assumed name; CASCADE becomes SET NULL (the history stays, without a cell)
  SELECT c.conname, c.confdeltype INTO v_name, v_del
    FROM pg_constraint c
   WHERE c.conrelid = 'public.dtr_confirmation_audit'::regclass AND c.contype = 'f' AND c.confrelid = 'public.dtr_entries'::regclass;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'dtr_confirmation_history_survives_rebuild: no foreign key from dtr_confirmation_audit to dtr_entries was found; nothing changed';
  END IF;
  IF v_del <> 'n' THEN
    EXECUTE format('ALTER TABLE public.dtr_confirmation_audit DROP CONSTRAINT %I', v_name);
    EXECUTE format('ALTER TABLE public.dtr_confirmation_audit ADD CONSTRAINT %I FOREIGN KEY (dtr_entry_id) REFERENCES public.dtr_entries(id) ON DELETE SET NULL NOT VALID', v_name);
    EXECUTE format('ALTER TABLE public.dtr_confirmation_audit VALIDATE CONSTRAINT %I', v_name);
  END IF;
  ALTER TABLE public.dtr_confirmation_audit ALTER COLUMN dtr_entry_id DROP NOT NULL;
END
$hist$;

CREATE INDEX IF NOT EXISTS idx_dtr_confirmation_audit_orphans
  ON public.dtr_confirmation_audit (guard_id, work_date) WHERE dtr_entry_id IS NULL;
COMMENT ON COLUMN public.dtr_confirmation_audit.dtr_entry_id IS
  '#204: the cell the history is about, or NULL while the guard-day has no cell (the cell was removed or is being rebuilt). ON DELETE SET NULL; the AFTER INSERT trigger on dtr_entries re-attaches the rows of a guard-day to its next cell. A row with no cell is readable by the admin tier only (the read policy reads through the cell).';

-- 3. snapshot_dtr_confirmation: 20270118130000 section 4 verbatim plus guard_id (marked #204).
CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation() RETURNS trigger AS $$
BEGIN
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    -- #2968 R4-B1: recorded_detachment_id is the stamp the read policy trusts, detachment_id the displayed value; both are the site at the event.
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.guard_id, NEW.detachment_id, NEW.detachment_id, NEW.work_date, 'confirmed', NEW.confirmed_by
    );
  ELSIF OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NULL THEN
    -- #2968: the apply clears confirmed_* in the SAME UPDATE that moves a cell to another site, so NEW.detachment_id is the new site. This row closes the OLD site's confirmation:
    -- it belongs to the site that was confirmed. The new site's own history starts with its own confirm (stamped with its site, above).
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.guard_id, OLD.detachment_id, OLD.detachment_id, NEW.work_date, 'unconfirmed', auth.uid()
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE EXECUTE ON FUNCTION public.snapshot_dtr_confirmation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_dtr_confirmation() TO service_role;

-- 4. A removed confirmed cell closes its history; 5. the next cell of that guard-day takes the history over.
CREATE OR REPLACE FUNCTION public.dtr_confirmation_history_close() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF OLD.confirmed_at IS NULL THEN
    RETURN NULL;
  END IF;
  -- an employee delete cascades its cells: the history goes with the employee (the guard_id foreign key cascades), so there is nothing to close and nobody to point at
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = OLD.guard_id) THEN
    RETURN NULL;
  END IF;
  -- no cell: re-linked by dtr_confirmation_history_relink when the guard-day gets its next cell. recorded_detachment_id = the site the removed cell had (the confirmation it closes belongs there).
  -- audited_at = clock_timestamp(): the column default now() is the transaction start, which can sort before a confirm that committed while this rebuild waited for its lock (the history page and CSV order by audited_at).
  INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id, audited_at)
  VALUES (NULL, OLD.guard_id, OLD.detachment_id, OLD.detachment_id, OLD.work_date, 'unconfirmed', auth.uid(), clock_timestamp());
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_confirmation_history_close() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_confirmation_history_close() IS
  '#204: AFTER DELETE on dtr_entries. A removed CONFIRMED cell writes an unconfirmed history row (no cell, the removed cell''s guard / day / site, actor auth.uid(): NULL = a system rebuild), so the surviving history does not end on confirmed while the rebuilt cell is not.';

CREATE OR REPLACE FUNCTION public.dtr_confirmation_history_relink() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  -- dtr_entry_id only: recorded_detachment_id / detachment_id stay the site of each event (#2968), so a cell rebuilt at another site does not inherit the old site's history for its readers.
  UPDATE public.dtr_confirmation_audit a
     SET dtr_entry_id = NEW.id
   WHERE a.dtr_entry_id IS NULL AND a.guard_id = NEW.guard_id AND a.work_date = NEW.work_date;
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_confirmation_history_relink() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_confirmation_history_relink() IS
  '#204: AFTER INSERT on dtr_entries. History rows of this guard-day with no cell are attached to the new cell. DEFINER: the audit table has no write policy for sessions. Runs under the guard-day lock every cell INSERT already holds.';

-- DROP + CREATE inside one DO block (top-level DROP: see above)
DO $trg$
BEGIN
  DROP TRIGGER IF EXISTS trg_dtr_confirmation_history_close ON public.dtr_entries;
  CREATE TRIGGER trg_dtr_confirmation_history_close
    AFTER DELETE ON public.dtr_entries
    FOR EACH ROW EXECUTE FUNCTION public.dtr_confirmation_history_close();
  DROP TRIGGER IF EXISTS trg_dtr_confirmation_history_relink ON public.dtr_entries;
  CREATE TRIGGER trg_dtr_confirmation_history_relink
    AFTER INSERT ON public.dtr_entries
    FOR EACH ROW EXECUTE FUNCTION public.dtr_confirmation_history_relink();
END
$trg$;

-- 5b. R1-B1: the own-row arm reads the history row's OWN guard_id (20270118130000 section 7 read it from the parent cell, p.guard_id, which follows a re-pointed cell). R2-B1: the same-site arm also requires the cell to still belong to the history row's guard, so a cell re-pointed at the same site does not hand the first guard's history to the new guard. Every other arm is verbatim; ALTER POLICY keeps the name, command and roles.
ALTER POLICY "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit
  USING (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (
        select 1 from public.dtr_entries p
         where p.id = dtr_confirmation_audit.dtr_entry_id and (
               dtr_confirmation_audit.guard_id = any ((select public.viewer_employee_ids())::uuid[])
            or (p.detachment_id = dtr_confirmation_audit.recorded_detachment_id and p.guard_id = dtr_confirmation_audit.guard_id)
            or dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
            or (dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
                and exists (
                  select 1
                    from unnest(
                      (select public.viewer_coverage_window_detachments())::uuid[],
                      (select public.viewer_coverage_window_froms())::date[],
                      (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                   where w.d = dtr_confirmation_audit.recorded_detachment_id and p.work_date between w.f and w.u))))
    )
  );

-- 6. Postconditions: every problem is collected and raised once.
DO $post$
DECLARE
  problems text[] := array[]::text[];
  v_src    text;
  v_sig    text;
  v_def    boolean;
  v_cfg    text[];
  v_n      integer;
BEGIN
  SELECT count(*) INTO v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.dtr_confirmation_audit'::regclass AND c.contype = 'f' AND c.confrelid = 'public.dtr_entries'::regclass AND c.confdeltype = 'n' AND c.convalidated;
  IF v_n <> 1 THEN
    problems := problems || format('the foreign key to dtr_entries is not a single validated ON DELETE SET NULL (%s found)', v_n);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.dtr_confirmation_audit'::regclass AND a.attname = 'dtr_entry_id' AND a.attnotnull) THEN
    problems := problems || 'dtr_confirmation_audit.dtr_entry_id is still NOT NULL'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.dtr_confirmation_audit'::regclass AND a.attname = 'guard_id' AND a.attnotnull) THEN
    problems := problems || 'dtr_confirmation_audit.guard_id is not NOT NULL'::text;
  END IF;
  SELECT count(*) INTO v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.dtr_confirmation_audit'::regclass AND c.contype = 'f' AND c.confrelid = 'public.employees'::regclass AND c.confdeltype = 'c' AND c.convalidated;
  IF v_n <> 1 THEN
    problems := problems || format('guard_id has no single validated foreign key to employees ON DELETE CASCADE (%s found)', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM public.dtr_confirmation_audit WHERE guard_id IS NULL;
  IF v_n <> 0 THEN
    problems := problems || format('%s audit row(s) have no guard_id', v_n);
  END IF;
  IF to_regclass('public.idx_dtr_confirmation_audit_orphans') IS NULL THEN
    problems := problems || 'the re-link index idx_dtr_confirmation_audit_orphans is missing'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.dtr_confirmation_audit'::regclass AND t.tgname = 'trg_dtr_confirmation_audit_fill_guard' AND t.tgenabled = 'A' AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4) THEN
    problems := problems || 'trg_dtr_confirmation_audit_fill_guard is missing, not BEFORE INSERT or not ENABLE ALWAYS'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.dtr_entries'::regclass AND t.tgname = 'trg_dtr_confirmation_history_close' AND t.tgenabled = 'O' AND (t.tgtype & 2) = 0 AND (t.tgtype & 8) = 8) THEN
    problems := problems || 'trg_dtr_confirmation_history_close is missing or not AFTER DELETE'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.dtr_entries'::regclass AND t.tgname = 'trg_dtr_confirmation_history_relink' AND t.tgenabled = 'O' AND (t.tgtype & 2) = 0 AND (t.tgtype & 4) = 4) THEN
    problems := problems || 'trg_dtr_confirmation_history_relink is missing or not AFTER INSERT'::text;
  END IF;
  FOREACH v_sig IN ARRAY array['public.dtr_confirmation_audit_fill_guard()', 'public.dtr_confirmation_history_close()', 'public.dtr_confirmation_history_relink()'] LOOP
    SELECT p.prosecdef, p.proconfig INTO v_def, v_cfg FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
    IF v_def IS NOT TRUE OR v_cfg IS DISTINCT FROM array['search_path=""'] THEN
      problems := problems || format('%s is not SECURITY DEFINER with search_path "" (%s)', v_sig, v_cfg);
    END IF;
    IF has_function_privilege('public', v_sig, 'EXECUTE') OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      problems := problems || format('%s is executable by PUBLIC, anon or authenticated', v_sig);
    END IF;
  END LOOP;
  SELECT p.prosrc, p.prosecdef, p.proconfig INTO v_src, v_def, v_cfg FROM pg_proc p WHERE p.oid = 'public.snapshot_dtr_confirmation()'::regprocedure;
  IF (length(v_src) - length(replace(v_src, 'NEW.guard_id', ''))) / length('NEW.guard_id') <> 2 OR strpos(v_src, 'recorded_detachment_id') = 0 OR v_def IS NOT TRUE OR v_cfg IS DISTINCT FROM array['search_path=public'] THEN
    problems := problems || format('snapshot_dtr_confirmation does not write guard_id on both transitions or lost its definer / search_path (%s)', v_cfg);
  END IF;
  IF has_function_privilege('public', 'public.snapshot_dtr_confirmation()', 'EXECUTE') OR has_function_privilege('anon', 'public.snapshot_dtr_confirmation()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.snapshot_dtr_confirmation()', 'EXECUTE') THEN
    problems := problems || 'snapshot_dtr_confirmation is executable by PUBLIC, anon or authenticated'::text;
  END IF;
  SELECT pg_get_expr(po.polqual, po.polrelid) INTO v_src FROM pg_policy po
   WHERE po.polrelid = 'public.dtr_confirmation_audit'::regclass AND po.polname = 'dtr_confirmation_audit: authenticated read';
  IF v_src IS NULL OR strpos(v_src, 'dtr_confirmation_audit.guard_id = ANY') = 0 OR strpos(v_src, 'p.guard_id = ANY') > 0 OR strpos(v_src, 'p.guard_id = dtr_confirmation_audit.guard_id') = 0 THEN
    problems := problems || 'the dtr_confirmation_audit read policy is missing, its own-row arm does not read the history row''s own guard_id, or its same-site arm does not require the cell to still be that guard''s'::text;
  END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.dtr_confirmation_history_close()'::regprocedure;
  IF strpos(v_src, 'clock_timestamp()') = 0 THEN
    problems := problems || 'dtr_confirmation_history_close does not stamp audited_at with clock_timestamp()'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'dtr_confirmation_history_survives_rebuild: % postcondition(s) not met:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
