-- supabase/migrations/20270307100000_coverup_reviews_survive_rebuild.sql
-- EW #305 (continues #204 / PR #311). Needs 20270118130000 (recorded_detachment_id, the review read policy) and 20270305100000 (the model this copies) live.
--
-- WHY. rederive_dtr_cell (every sound-off trash, restore, retime and hours edit) DELETEs a sound-off cell and replays the sound-offs, which INSERTs a NEW row with a new id. sa_coverup_reviews.dtr_entry_id was the PRIMARY KEY
--   and REFERENCES dtr_entries(id) ON DELETE CASCADE, so each rebuild deleted the SA cover-up review (pay status, note, who wrote it) of that guard-day.
--
-- WHAT.
--   1. sa_coverup_reviews.id (uuid, default gen_random_uuid()) becomes the PRIMARY KEY. dtr_entry_id is NULLable with a plain UNIQUE constraint (setCoverupReview upserts onConflict dtr_entry_id: that needs a non-partial
--      unique constraint on exactly that column, so the upsert keeps working). Its foreign key is ON DELETE SET NULL (looked up in the catalog): removing a cell leaves its review without a cell.
--   2. guard_id (NOT NULL after the backfill, FOREIGN KEY employees(id) ON DELETE CASCADE, like dtr_entries.guard_id) and work_date (NOT NULL), UNIQUE (guard_id, work_date): dtr_entries is unique per guard-day, so a guard-day has at
--      most one review and the re-link below can never collide. They are filled by a BEFORE trigger, ENABLE ALWAYS (a replica-mode writer still gets them; it is a separate trigger from sa_coverup_reviews_guard_worked_cell, which
--      stays an ordinary trigger): an INSERT takes them from its cell (a payload value is ignored), an UPDATE keeps OLD (like recorded_detachment_id).
--   3. AFTER INSERT trigger on dtr_entries (SECURITY DEFINER): a review of that guard-day with no cell is re-attached to the new cell (dtr_entry_id only; recorded_detachment_id is NOT touched, so a cell rebuilt at another site never
--      hands the old site's review to the new site). Every cell INSERT holds the guard-day lock (dar_claim_lock), so re-links of one guard-day serialise.
--      The same function also runs AFTER UPDATE OF guard_id, work_date: a cell re-pointed in place first lets go of its review (which keeps its own guard-day), then takes the review waiting on its new guard-day.
--      Without this the moved cell's review would hold the old guard-day and refuse the next review of it (UNIQUE (guard_id, work_date)). The confirmation history has no such key, so 20270305100000 has no such arm.
--   4. sa_coverup_reviews_guard_worked_cell (patched in place): the "new review on a cell that is no longer worked" refusal is not applied to the re-link UPDATE (OLD.dtr_entry_id IS NULL): the review already exists, and the
--      rebuilt cell may be any status. Without this the re-link would raise and the cell INSERT with it.
--   5. The read policy sa_coverup_reviews_read (ALTER POLICY, every arm verbatim from 20270118130000 section 7) takes its own-row arm from the REVIEW row's own guard_id, and the same-site arm also requires the cell to still be that
--      guard's (the shape of dtr_confirmation_audit in 20270305100000 section 5b), and the coverage window tests the REVIEW row's own work_date. It still reads through the parent cell, so a review with no cell is
--      readable by the admin tier only: fails closed on purpose.
--   6. merge_detachment (patched in place, hot function): the merge record's row_id of a review is coalesce(dtr_entry_id, id) (an orphan review has no cell id), and the review lock order is by id (NULL cells have no order).
--   7. (#368) The read policy "dtr_confirmation_audit: authenticated read" (live, from 20270305100000 section 5b) is re-created with two changes: its coverage window tests the HISTORY row's own work_date, not the parent
--      cell's, and its same-site arm also requires the cell's date to be the history row's (a cell moved to another date keeps its history; without this a coverage viewer of that site reads the earlier date's rows).
--      Name, command (SELECT), role (authenticated) and every other arm are unchanged; table grants are not touched.
--
-- HOW. merge_detachment and the review trigger are patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): read prosrc, skip when the edit is already there, refuse when an anchor is not found
--   exactly once ("nothing changed"), assert the byte delta, re-create with every SET restated. No whole-body md5 pin.
--
-- ORDER. Schema first, applied on the owner's go BEFORE the merge: lib/dmc/placeholder-history-inventory.json names sa_coverup_reviews.guard_id (dmc_claim_free_text_placeholder refuses a p_history pair with no FK into employees),
--   exactly as for 20270305100000. Old app + new database is safe (the upsert, the reads and the writes of the old code are unchanged). The DDL takes brief locks (lock_timeout 5 s: a busy moment refuses and changes nothing; re-run).
--   No review data changes: live holds 0 reviews on 2026-12-23, and any existing row only gains id / guard_id / work_date.
--
-- ROLLBACK (one transaction): drop trg_dtr_coverup_review_relink on dtr_entries and its function; drop trigger sa_coverup_reviews_fill_guard_day and its function; re-run the ALTER POLICY of 20270118130000 section 7 for
--   sa_coverup_reviews (own-row arm p.guard_id; BEFORE dropping guard_id: the policy reads that column); re-run merge_detachment (20270130100100) and sa_coverup_reviews_guard_worked_cell (20270118130000 section 5) verbatim;
--   delete from sa_coverup_reviews where dtr_entry_id is null; drop the dtr_entry_id foreign key, re-add it ON DELETE CASCADE, drop the unique constraints, set dtr_entry_id NOT NULL, drop the primary key on id and make dtr_entry_id
--   the primary key again, drop columns id, guard_id, work_date. The dtr_confirmation_audit read policy: re-run the ALTER POLICY of 20270305100000 section 5b.
-- replay-ok: the guard reads only objects earlier migrations created.

-- 0. Guard.
DO $pre$
BEGIN
  IF to_regclass('public.sa_coverup_reviews') IS NULL OR to_regclass('public.dtr_entries') IS NULL OR to_regclass('public.employees') IS NULL
     OR to_regprocedure('public.sa_coverup_reviews_guard_worked_cell()') IS NULL OR to_regprocedure('public.merge_detachment(uuid, uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sa_coverup_reviews' AND column_name = 'recorded_detachment_id')
     OR to_regprocedure('public.dtr_confirmation_history_relink()') IS NULL THEN
    RAISE EXCEPTION 'coverup_reviews_survive_rebuild: 20270118130000 / 20270305100000 or a table or function this file changes is missing; nothing changed';
  END IF;
END
$pre$;

-- 1. The trigger function that fills guard_id / work_date (the trigger itself is created inside the DDL block, after the columns exist).
CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_fill_guard_day() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- a payload value is ignored: the review belongs to the guard-day of its cell (no cell: both stay NULL and the NOT NULL refuses the row).
    -- FOR SHARE, as sa_coverup_reviews_guard_worked_cell locks the same row next: an uncommitted guard / date change is waited for, so the stamp is never the old guard-day.
    SELECT d.guard_id, d.work_date INTO NEW.guard_id, NEW.work_date FROM public.dtr_entries d WHERE d.id = NEW.dtr_entry_id FOR SHARE;
  ELSE
    -- an edit never moves a review to another guard-day (the re-link changes dtr_entry_id only)
    NEW.guard_id := OLD.guard_id;
    NEW.work_date := OLD.work_date;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.sa_coverup_reviews_fill_guard_day() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.sa_coverup_reviews_fill_guard_day() IS
  '#305: BEFORE INSERT OR UPDATE on sa_coverup_reviews (ENABLE ALWAYS). INSERT: guard_id / work_date come from the cell (a payload value is ignored). UPDATE: they keep OLD. DEFINER: it reads dtr_entries whatever the writer''s own RLS says.';

-- 2. Columns, backfill, keys and foreign keys: ONE DO block = one transaction on every apply path (a top-level DROP is refused by the Supabase MCP, hence DROP only inside this block).
DO $ddl$
DECLARE
  v_name text;
  v_del  "char";
  v_pk   text;
  v_cols text;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.sa_coverup_reviews ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid();
  ALTER TABLE public.sa_coverup_reviews ADD COLUMN IF NOT EXISTS guard_id uuid;
  ALTER TABLE public.sa_coverup_reviews ADD COLUMN IF NOT EXISTS work_date date;

  -- every existing review has a cell (dtr_entry_id was the primary key of a cascading foreign key): the guard-day is that cell's
  UPDATE public.sa_coverup_reviews r
     SET guard_id = d.guard_id, work_date = d.work_date
    FROM public.dtr_entries d
   WHERE d.id = r.dtr_entry_id AND (r.guard_id IS NULL OR r.work_date IS NULL);
  ALTER TABLE public.sa_coverup_reviews ALTER COLUMN guard_id SET NOT NULL;
  ALTER TABLE public.sa_coverup_reviews ALTER COLUMN work_date SET NOT NULL;

  -- the primary key moves from dtr_entry_id to id; dtr_entry_id keeps a plain (non-partial) unique constraint for the app's ON CONFLICT (dtr_entry_id)
  SELECT c.conname, (SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))
    INTO v_pk, v_cols
    FROM pg_constraint c WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'p';
  IF v_pk IS NOT NULL AND v_cols <> 'id' THEN
    EXECUTE format('ALTER TABLE public.sa_coverup_reviews DROP CONSTRAINT %I', v_pk);
    v_pk := NULL;
  END IF;
  IF v_pk IS NULL THEN
    ALTER TABLE public.sa_coverup_reviews ADD CONSTRAINT sa_coverup_reviews_pkey PRIMARY KEY (id);
  END IF;
  ALTER TABLE public.sa_coverup_reviews ALTER COLUMN dtr_entry_id DROP NOT NULL;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'u'
                    AND (SELECT string_agg(a.attname, ',') FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = 'dtr_entry_id') THEN
    ALTER TABLE public.sa_coverup_reviews ADD CONSTRAINT sa_coverup_reviews_dtr_entry_id_key UNIQUE (dtr_entry_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'u'
                    AND (SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = 'guard_id,work_date') THEN
    ALTER TABLE public.sa_coverup_reviews ADD CONSTRAINT sa_coverup_reviews_guard_day_key UNIQUE (guard_id, work_date);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'f' AND c.confrelid = 'public.employees'::regclass) THEN
    ALTER TABLE public.sa_coverup_reviews
      ADD CONSTRAINT sa_coverup_reviews_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE NOT VALID;
  END IF;
  ALTER TABLE public.sa_coverup_reviews VALIDATE CONSTRAINT sa_coverup_reviews_guard_id_fkey;

  -- the cell foreign key: looked up by the catalog, never by an assumed name; CASCADE becomes SET NULL (the review stays, without a cell)
  SELECT c.conname, c.confdeltype INTO v_name, v_del
    FROM pg_constraint c
   WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'f' AND c.confrelid = 'public.dtr_entries'::regclass;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'coverup_reviews_survive_rebuild: no foreign key from sa_coverup_reviews to dtr_entries was found; nothing changed';
  END IF;
  IF v_del <> 'n' THEN
    EXECUTE format('ALTER TABLE public.sa_coverup_reviews DROP CONSTRAINT %I', v_name);
    EXECUTE format('ALTER TABLE public.sa_coverup_reviews ADD CONSTRAINT %I FOREIGN KEY (dtr_entry_id) REFERENCES public.dtr_entries(id) ON DELETE SET NULL NOT VALID', v_name);
    EXECUTE format('ALTER TABLE public.sa_coverup_reviews VALIDATE CONSTRAINT %I', v_name);
  END IF;

  DROP TRIGGER IF EXISTS sa_coverup_reviews_fill_guard_day ON public.sa_coverup_reviews;
  CREATE TRIGGER sa_coverup_reviews_fill_guard_day
    BEFORE INSERT OR UPDATE ON public.sa_coverup_reviews
    FOR EACH ROW EXECUTE FUNCTION public.sa_coverup_reviews_fill_guard_day();
  ALTER TABLE public.sa_coverup_reviews ENABLE ALWAYS TRIGGER sa_coverup_reviews_fill_guard_day;
END
$ddl$;
COMMENT ON COLUMN public.sa_coverup_reviews.id IS '#305: the primary key (dtr_entry_id is NULL while the guard-day has no cell).';
COMMENT ON COLUMN public.sa_coverup_reviews.guard_id IS
  '#305: the guard the review is about (employees.id; ON DELETE CASCADE like dtr_entries.guard_id). Filled from the cell by sa_coverup_reviews_fill_guard_day; with work_date it names the guard-day whose review survives a rebuilt cell. The read policy trusts it.';
COMMENT ON COLUMN public.sa_coverup_reviews.work_date IS '#305: the work date of the review''s guard-day (see guard_id).';
COMMENT ON COLUMN public.sa_coverup_reviews.dtr_entry_id IS
  '#305: the cell the review is about, or NULL while the guard-day has no cell (the cell was removed, re-pointed to another guard-day or is being rebuilt). ON DELETE SET NULL; the trigger on dtr_entries re-attaches the review of a guard-day to its next cell. A review with no cell is readable by the admin tier only (the read policy reads through the cell).';

-- 3. The re-link: the review of this guard-day with no cell is attached to the new cell. A cell re-pointed in place (guard or date) first lets go of its review.
CREATE OR REPLACE FUNCTION public.dtr_coverup_review_relink() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.guard_id IS NOT DISTINCT FROM OLD.guard_id AND NEW.work_date IS NOT DISTINCT FROM OLD.work_date THEN
      RETURN NULL;
    END IF;
    -- the review is about the OLD guard-day: it keeps guard_id / work_date and waits for that day's next cell
    UPDATE public.sa_coverup_reviews r SET dtr_entry_id = NULL WHERE r.dtr_entry_id = NEW.id;
  END IF;
  -- dtr_entry_id only: recorded_detachment_id stays the site the review was written at (#2968), so a cell rebuilt at another site does not inherit the old site's review for its readers.
  UPDATE public.sa_coverup_reviews r
     SET dtr_entry_id = NEW.id
   WHERE r.dtr_entry_id IS NULL AND r.guard_id = NEW.guard_id AND r.work_date = NEW.work_date;
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_coverup_review_relink() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_coverup_review_relink() IS
  '#305: AFTER INSERT on dtr_entries, and AFTER UPDATE OF guard_id, work_date. A re-pointed cell lets go of its review; the review of the cell''s guard-day with no cell is attached to it. DEFINER: sessions have no write path to it here.';
DO $trg$
BEGIN
  DROP TRIGGER IF EXISTS trg_dtr_coverup_review_relink ON public.dtr_entries;
  CREATE TRIGGER trg_dtr_coverup_review_relink
    AFTER INSERT OR UPDATE OF guard_id, work_date ON public.dtr_entries
    FOR EACH ROW EXECUTE FUNCTION public.dtr_coverup_review_relink();
END
$trg$;

-- 4. The review trigger and 6. merge_detachment: patched in place on the live body.
DO $patch$
DECLARE
  v_src   text;
  v_out   text;
  v_cnt   integer;
  v_a1    text := $a$       AND NOT EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = NEW.dtr_entry_id) THEN$a$;
  v_n1    text := $a$       AND NOT (TG_OP = 'UPDATE' AND OLD.dtr_entry_id IS NULL)   -- #305: a review re-attached to its rebuilt cell by the dtr_entries trigger is an existing review, whatever the new cell's status
       AND NOT EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = NEW.dtr_entry_id) THEN$a$;
  v_a2    text := $a$perform 1 from sa_coverup_reviews where recorded_detachment_id = src order by dtr_entry_id for update;$a$;
  v_n2    text := $a$perform 1 from sa_coverup_reviews where recorded_detachment_id = src order by id for update;$a$;
  v_a3    text := $a$select v_merge, 'sa_coverup_reviews', 'before_update', r.dtr_entry_id::text, to_jsonb(r) from sa_coverup_reviews r where r.recorded_detachment_id = src;$a$;
  v_n3    text := $a$select v_merge, 'sa_coverup_reviews', 'before_update', coalesce(r.dtr_entry_id::text, r.id::text), to_jsonb(r) from sa_coverup_reviews r where r.recorded_detachment_id = src;$a$;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.sa_coverup_reviews_guard_worked_cell()');
  IF strpos(v_src, 'OLD.dtr_entry_id IS NULL') > 0 THEN
    RAISE NOTICE 'coverup_reviews_survive_rebuild: sa_coverup_reviews_guard_worked_cell already patched, skipped';
  ELSE
    v_cnt := (length(v_src) - length(replace(v_src, v_a1, ''))) / length(v_a1);
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'coverup_reviews_survive_rebuild: the review-trigger anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
    END IF;
    v_out := replace(v_src, v_a1, v_n1);
    IF length(v_out) <> length(v_src) + length(v_n1) - length(v_a1) THEN
      RAISE EXCEPTION 'coverup_reviews_survive_rebuild: unexpected byte delta on the review trigger; nothing changed';
    END IF;
    EXECUTE format($f$create or replace function public.sa_coverup_reviews_guard_worked_cell() returns trigger language plpgsql security definer set search_path = public, pg_temp as %L$f$, v_out);
  END IF;

  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.merge_detachment(uuid, uuid)');
  IF strpos(v_src, 'coalesce(r.dtr_entry_id::text, r.id::text)') > 0 THEN
    RAISE NOTICE 'coverup_reviews_survive_rebuild: merge_detachment already patched, skipped';
  ELSE
    v_cnt := (length(v_src) - length(replace(v_src, v_a2, ''))) / length(v_a2);
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'coverup_reviews_survive_rebuild: the merge_detachment lock anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
    END IF;
    v_cnt := (length(v_src) - length(replace(v_src, v_a3, ''))) / length(v_a3);
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'coverup_reviews_survive_rebuild: the merge_detachment record anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
    END IF;
    v_out := replace(replace(v_src, v_a2, v_n2), v_a3, v_n3);
    IF length(v_out) <> length(v_src) + (length(v_n2) - length(v_a2)) + (length(v_n3) - length(v_a3)) THEN
      RAISE EXCEPTION 'coverup_reviews_survive_rebuild: unexpected byte delta on merge_detachment; nothing changed';
    END IF;
    EXECUTE format($f$create or replace function public.merge_detachment(src uuid, dst uuid) returns void language plpgsql security definer set search_path to 'public', 'extensions', 'pg_temp' set lock_timeout to '15s' as %L$f$, v_out);
  END IF;
END
$patch$;
REVOKE EXECUTE ON FUNCTION public.sa_coverup_reviews_guard_worked_cell() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) TO service_role;

-- 5. The read policy: 20270118130000 section 7 verbatim except the own-row arm (the review row's own guard_id), the same-site arm (also requires the cell to still be that guard's) and the coverage window (the review row's own work_date, never the cell's). ALTER POLICY keeps the name, command and roles.
ALTER POLICY "sa_coverup_reviews_read" ON public.sa_coverup_reviews
  USING (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (
        select 1 from public.dtr_entries p
         where p.id = sa_coverup_reviews.dtr_entry_id and (
               sa_coverup_reviews.guard_id = any ((select public.viewer_employee_ids())::uuid[])
            or (p.detachment_id = sa_coverup_reviews.recorded_detachment_id and p.guard_id = sa_coverup_reviews.guard_id)
            or sa_coverup_reviews.recorded_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
            or (sa_coverup_reviews.recorded_detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
                and exists (
                  select 1
                    from unnest(
                      (select public.viewer_coverage_window_detachments())::uuid[],
                      (select public.viewer_coverage_window_froms())::date[],
                      (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                   where w.d = sa_coverup_reviews.recorded_detachment_id and sa_coverup_reviews.work_date between w.f and w.u))))
    )
  );

-- 5b. (#368) The confirmation history read policy: 20270305100000 section 5b verbatim except the coverage window (the history row's own work_date) and the same-site arm (also requires the cell's date to be the history row's).
--     DROP + CREATE in one DO block = one transaction.
DO $conf$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  DROP POLICY IF EXISTS "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit;
  CREATE POLICY "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit
    FOR SELECT TO authenticated
    USING (
      (select public.is_active_user()) and (
        (select public.is_admin_tier())
        or exists (
          select 1 from public.dtr_entries p
           where p.id = dtr_confirmation_audit.dtr_entry_id and (
                 dtr_confirmation_audit.guard_id = any ((select public.viewer_employee_ids())::uuid[])
              or (p.detachment_id = dtr_confirmation_audit.recorded_detachment_id and p.guard_id = dtr_confirmation_audit.guard_id and p.work_date = dtr_confirmation_audit.work_date)
              or dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
              or (dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
                  and exists (
                    select 1
                      from unnest(
                        (select public.viewer_coverage_window_detachments())::uuid[],
                        (select public.viewer_coverage_window_froms())::date[],
                        (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                     where w.d = dtr_confirmation_audit.recorded_detachment_id and dtr_confirmation_audit.work_date between w.f and w.u))))
      )
    );
END
$conf$;

-- 7. Postconditions: every problem is collected and raised once.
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
   WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'f' AND c.confrelid = 'public.dtr_entries'::regclass AND c.confdeltype = 'n' AND c.convalidated;
  IF v_n <> 1 THEN
    problems := problems || format('the foreign key to dtr_entries is not a single validated ON DELETE SET NULL (%s found)', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'f' AND c.confrelid = 'public.employees'::regclass AND c.confdeltype = 'c' AND c.convalidated;
  IF v_n <> 1 THEN
    problems := problems || format('guard_id has no single validated foreign key to employees ON DELETE CASCADE (%s found)', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.sa_coverup_reviews'::regclass AND c.contype = 'p'
     AND (SELECT string_agg(a.attname, ',') FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = 'id';
  IF v_n <> 1 THEN
    problems := problems || format('the primary key is not on id alone (%s found)', v_n);
  END IF;
  -- the app's ON CONFLICT (dtr_entry_id) needs a non-partial unique index on exactly that column
  SELECT count(*) INTO v_n FROM pg_index i
   WHERE i.indrelid = 'public.sa_coverup_reviews'::regclass AND i.indisunique AND i.indpred IS NULL AND i.indnkeyatts = 1
     AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) = 'dtr_entry_id';
  IF v_n < 1 THEN
    problems := problems || 'no non-partial unique index on dtr_entry_id: the setCoverupReview upsert (ON CONFLICT (dtr_entry_id)) would fail'::text;
  END IF;
  SELECT count(*) INTO v_n FROM pg_index i
   WHERE i.indrelid = 'public.sa_coverup_reviews'::regclass AND i.indisunique AND i.indpred IS NULL AND i.indnkeyatts = 2
     AND (SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::smallint[])) = 'guard_id,work_date';
  IF v_n < 1 THEN
    problems := problems || 'no unique index on (guard_id, work_date)'::text;
  END IF;
  FOR v_sig IN SELECT unnest(array['id', 'guard_id', 'work_date']) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.sa_coverup_reviews'::regclass AND a.attname = v_sig AND a.attnotnull) THEN
      problems := problems || format('sa_coverup_reviews.%s is not NOT NULL', v_sig);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.sa_coverup_reviews'::regclass AND a.attname = 'dtr_entry_id' AND a.attnotnull) THEN
    problems := problems || 'sa_coverup_reviews.dtr_entry_id is still NOT NULL'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.sa_coverup_reviews'::regclass AND t.tgname = 'sa_coverup_reviews_fill_guard_day' AND t.tgenabled = 'A' AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16) THEN
    problems := problems || 'sa_coverup_reviews_fill_guard_day is missing, not BEFORE INSERT OR UPDATE or not ENABLE ALWAYS'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.dtr_entries'::regclass AND t.tgname = 'trg_dtr_coverup_review_relink' AND t.tgenabled = 'O' AND (t.tgtype & 2) = 0 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16) THEN
    problems := problems || 'trg_dtr_coverup_review_relink is missing or not AFTER INSERT OR UPDATE'::text;
  END IF;
  FOREACH v_sig IN ARRAY array['public.sa_coverup_reviews_fill_guard_day()', 'public.dtr_coverup_review_relink()'] LOOP
    SELECT p.prosecdef, p.proconfig INTO v_def, v_cfg FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
    IF v_def IS NOT TRUE OR v_cfg IS DISTINCT FROM array['search_path=""'] THEN
      problems := problems || format('%s is not SECURITY DEFINER with search_path "" (%s)', v_sig, v_cfg);
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY array['public.sa_coverup_reviews_fill_guard_day()', 'public.dtr_coverup_review_relink()', 'public.sa_coverup_reviews_guard_worked_cell()', 'public.merge_detachment(uuid, uuid)'] LOOP
    IF has_function_privilege('public', v_sig, 'EXECUTE') OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      problems := problems || format('%s is executable by PUBLIC, anon or authenticated', v_sig);
    END IF;
  END LOOP;
  SELECT p.prosrc, p.prosecdef, p.proconfig INTO v_src, v_def, v_cfg FROM pg_proc p WHERE p.oid = 'public.sa_coverup_reviews_guard_worked_cell()'::regprocedure;
  IF strpos(v_src, 'OLD.dtr_entry_id IS NULL') = 0 OR strpos(v_src, 'recorded_detachment_id') = 0 OR v_def IS NOT TRUE OR v_cfg IS DISTINCT FROM array['search_path=public, pg_temp'] THEN
    problems := problems || format('sa_coverup_reviews_guard_worked_cell lost the re-link exemption, the site stamp or its definer / search_path (%s)', v_cfg);
  END IF;
  SELECT p.prosrc, p.prosecdef, p.proconfig INTO v_src, v_def, v_cfg FROM pg_proc p WHERE p.oid = 'public.merge_detachment(uuid, uuid)'::regprocedure;
  IF strpos(v_src, 'coalesce(r.dtr_entry_id::text, r.id::text)') = 0 OR strpos(v_src, 'order by id for update') = 0 OR v_def IS NOT TRUE
     OR v_cfg IS DISTINCT FROM array['search_path=public, extensions, pg_temp', 'lock_timeout=15s']
     OR NOT has_function_privilege('service_role', 'public.merge_detachment(uuid, uuid)', 'EXECUTE') THEN
    problems := problems || format('merge_detachment lost the orphan-review key, its definer / SET lines or the service_role grant (%s)', v_cfg);
  END IF;
  SELECT pg_get_expr(po.polqual, po.polrelid) INTO v_src FROM pg_policy po
   WHERE po.polrelid = 'public.sa_coverup_reviews'::regclass AND po.polname = 'sa_coverup_reviews_read';
  IF v_src IS NULL OR strpos(v_src, 'sa_coverup_reviews.guard_id = ANY') = 0 OR strpos(v_src, 'p.guard_id = ANY') > 0 OR strpos(v_src, 'p.guard_id = sa_coverup_reviews.guard_id') = 0 OR strpos(v_src, 'p.work_date') > 0 THEN
    problems := problems || 'the sa_coverup_reviews read policy is missing, its own-row arm does not read the review row''s own guard_id, its same-site arm does not require the cell to still be that guard''s, or its coverage window reads the cell''s date'::text;
  END IF;
  SELECT pg_get_expr(po.polqual, po.polrelid) INTO v_src FROM pg_policy po
   WHERE po.polrelid = 'public.dtr_confirmation_audit'::regclass AND po.polname = 'dtr_confirmation_audit: authenticated read' AND po.polcmd = 'r'
     AND po.polpermissive AND po.polroles = array['authenticated'::regrole::oid];
  -- the cell's date may appear once only, as the same-site equality: the coverage window reads the history row's own date
  IF v_src IS NULL OR strpos(v_src, 'p.work_date = dtr_confirmation_audit.work_date') = 0 OR strpos(v_src, 'dtr_confirmation_audit.work_date >= w.f') = 0
     OR strpos(replace(v_src, 'p.work_date = dtr_confirmation_audit.work_date', ''), 'p.work_date') > 0 THEN
    problems := problems || 'the dtr_confirmation_audit read policy is missing, is not SELECT for authenticated only, its same-site arm does not require the history row''s date, or its coverage window reads the cell''s date'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'coverup_reviews_survive_rebuild: % postcondition(s) not met:%', cardinality(problems), chr(10) || '  - ' || array_to_string(problems, chr(10) || '  - ');
  END IF;
END
$post$;
