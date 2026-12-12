-- supabase/migrations/20260911180000_dar_dtr_orphan_and_negative_hours.sql
--
-- DAR → DTR payroll integrity, part 1 of 2 (spec §5.2; the §5.3 duplicate-guard
-- half is enforced in the application — see the bottom of this header).
--
-- THE DEFECT (§5.2 — "guard swap after signing = double pay").
-- `upsert_dtr_from_dar()` reads NEW and never OLD. `dtr_entries` is
-- UNIQUE(guard_id, work_date), so the row it writes is keyed on the guard the
-- DAR row names RIGHT NOW. Change the guard on an already-signed row and the
-- trigger happily creates the new guard's payroll row — and leaves the old
-- guard's behind, because nothing ever looks at the guard the row used to name.
-- Both are paid. Three shapes of the same hole:
--
--   1. guard A → guard B on a submitted row      → A and B both paid.
--   2. guard A → NULL (post un-manned after      → the early return on
--      signing)                                     `NEW.guard_id IS NULL`
--                                                   fires first; A stays paid.
--   3. a submitted row DELETEd, or demoted back  → the trigger was AFTER INSERT
--      to 'draft'                                   OR UPDATE only, and the
--                                                   draft branch returns early;
--                                                   the payroll row survives its
--                                                   own source.
--
-- All three are reachable from shipped UI. `amendDAR`
-- (app/dashboard/admin/manhour/dar/[detachment_id]/[date]/actions.ts) writes a
-- generic `{ [field]: newValue }` patch, so an admin can swap `guard_id` on a
-- signed row with one click, and `saveDarEntry` → `dar_save_entry_locked` does
-- the same from the supervisor's card on the amendment path. THAT is why the
-- fix belongs here and not in the actions: the trigger is the only place every
-- writer passes through.
--
-- THE FIX. Three functions instead of one:
--
--   dar_apply_entry_to_dtr(dar_entries)   the propagation body, lifted verbatim
--                                         out of the trigger (NEW. → d.) so it
--                                         can be replayed for a row that is not
--                                         the one being written.
--   dar_reconcile_orphan_dtr(guard, date, exclude)
--                                         what to do with a guard the DAR has
--                                         stopped asserting. NOT a bare DELETE
--                                         — see below.
--   upsert_dtr_from_dar()                 now INSERT/UPDATE/DELETE, and
--                                         reconciles the OLD guard before
--                                         propagating the NEW one.
--
-- WHY THE ORPHAN IS RECONCILED AND NOT DELETED. `source = 'dar'` does not mean
-- "the DAR created this row". The DAR upsert OVERWRITES a sound-off row and
-- stamps `source = 'dar'` over it (§5.5, unfixed, PR5), so the original is gone
-- and a blind delete would erase a guard's real, device-evidenced attendance —
-- turning a double-pay bug into a no-pay bug, which is worse. The reconcile
-- therefore rebuilds from whatever evidence is left, in order:
--
--   1. another signed DAR row still names this guard on this date  → re-propagate
--      from it (two posts, one guard: removing one must not unpay the other);
--   2. otherwise drop the DAR-written row — never one carrying
--      `manually_edited_at`, which is a human's deliberate value — and hand the
--      cell to `rederive_dtr_cell(guard, date)`, the existing canonical
--      "rebuild this cell from guard_soundoffs" routine (it replays every
--      sound-off for the date through `apply_soundoff_to_dtr`);
--   3. no DAR row and no sound-off ⇒ `rederive_dtr_cell` writes nothing and the
--      cell is correctly empty.
--
-- Step 2's DELETE cascades `dtr_confirmation_audit` / `sa_coverup_reviews` rows
-- (both FK ON DELETE CASCADE). That is the same trade `rederive_dtr_cell`
-- already makes for sound-off rows, and the alternative is a payroll row whose
-- stated source asserts something no DAR says any more.
--
-- THE SECOND CHANGE: a hours_worked / hours_rendered CHECK.
-- PR1 (#1117) found `upsert_dtr_from_dar` writing `hours_worked = -12.00` on
-- every night-shift row at Inoza Tower, flagged `is_undertime`, because the
-- 19:00→07:00 pre-fill anchored both ends to the work date. `normalizeShiftTimesForSave`
-- fixed the pre-fill and `performDarSubmit` refuses a typed pair that still ends
-- before it starts, but the COLUMN still accepted it — there is no CHECK on
-- `dtr_entries` at all, which is why it went to production unnoticed. This adds
-- the floor. Measured immediately before writing: 23,501 dtr_entries rows,
-- `min(hours_worked) = 0.00`, zero negatives in either column, so it validates
-- against live data without a repair.
--
-- WHAT IS DELIBERATELY *NOT* HERE: a unique index for §5.3.
-- The duplicate-guard collapse (same guard on DS and NS, or on two posts, →
-- one payroll row, last writer wins) wants
-- `UNIQUE (work_date, guard_id) WHERE guard_id IS NOT NULL AND draft_or_submitted <> 'draft'`.
-- It cannot be written safely:
--   * it has to be PARTIAL (a draft roster legitimately holds anything, and
--     NULL guards are the unmanned posts), and Postgres has no partial
--     DEFERRABLE unique constraint — partial requires an INDEX, deferrable
--     requires a CONSTRAINT;
--   * an IMMEDIATE unique index fires mid-statement, so swapping two guards
--     between two posts inside ONE `performDarSubmit` upsert — the single most
--     ordinary edit a supervisor makes — would raise a spurious 23505 on the
--     transient state. A deferred CONSTRAINT TRIGGER would avoid that, at the
--     cost of raising at COMMIT with a SQLSTATE the caller has to decode.
-- Every write path that can set `guard_id` on a non-draft row is application
-- code (`performDarSubmit`, `saveDarEntry`, `amendDAR`), and all three now share
-- `lib/dar/duplicate-guard.ts`, which refuses the write by name before it is
-- attempted. If a fourth writer ever appears outside the app, revisit the
-- deferred constraint trigger.

-- ── 1. The floor on computed hours ────────────────────────────────────────────
-- NULL stays legal: a time_in-only row (DAR mid-shift, or a sound-off Start with
-- no End yet) has no span to measure.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.dtr_entries'::regclass
       and conname  = 'dtr_entries_hours_worked_nonnegative'
  ) then
    alter table public.dtr_entries
      add constraint dtr_entries_hours_worked_nonnegative
      check (hours_worked is null or hours_worked >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.dtr_entries'::regclass
       and conname  = 'dtr_entries_hours_rendered_nonnegative'
  ) then
    alter table public.dtr_entries
      add constraint dtr_entries_hours_rendered_nonnegative
      check (hours_rendered is null or hours_rendered >= 0);
  end if;
end $$;

comment on constraint dtr_entries_hours_worked_nonnegative on public.dtr_entries is
  'A negative span is never a real shift. upsert_dtr_from_dar() wrote -12.00 on '
  'four night-shift rows at Inoza Tower on 2026-09-08 (see 20260911180000) '
  'because nothing on this table said it could not.';

-- ── 2. The propagation body, extracted ────────────────────────────────────────
-- Lifted VERBATIM from the live upsert_dtr_from_dar() (md5(prosrc) =
-- 0172ad3f31f76c0d58275950f5f2095e, read off production before writing), with
-- `NEW.` rewritten to `d.` and the draft / null-guard early returns kept at the
-- caller. No behavioural change: the same three branches, the same columns, the
-- same dar_status_codes.dtr_status lookup from 20260907190000.
create or replace function public.dar_apply_entry_to_dtr(d public.dar_entries)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN
    RETURN;
  END IF;

  SELECT counts_as_present, dtr_status
    INTO v_counts_as_present, v_dtr_status
  FROM public.dar_status_codes
  WHERE code = d.status_code;

  IF v_counts_as_present IS NULL THEN
    RETURN;
  END IF;

  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date,
       v_dtr_status,
       0, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = EXCLUDED.status,
      detachment_id  = EXCLUDED.detachment_id,
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN;
  END IF;

  IF d.time_in IS NOT NULL AND d.time_out IS NOT NULL THEN
    v_hours := ROUND(EXTRACT(EPOCH FROM (d.time_out - d.time_in)) / 3600.0, 2);
    v_prescribed := public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift);
    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date, d.time_in, d.time_out,
       'present', d.shift, v_hours, v_hours,
       public.dtr_is_extension(v_hours, v_prescribed, d.time_in, d.time_out, v_duty_end),
       (v_prescribed IS NOT NULL AND v_hours < v_prescribed),
       'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in        = EXCLUDED.time_in,
      time_out       = EXCLUDED.time_out,
      status         = 'present',
      detachment_id  = EXCLUDED.detachment_id,
      shift          = EXCLUDED.shift,
      hours_worked   = EXCLUDED.hours_worked,
      hours_rendered = EXCLUDED.hours_rendered,
      is_extension   = EXCLUDED.is_extension,
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN;
  END IF;

  IF d.time_in IS NOT NULL THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date, d.time_in,
       'present', d.shift, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      detachment_id = EXCLUDED.detachment_id,
      shift         = EXCLUDED.shift,
      source        = 'dar',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();
  END IF;
END;
$function$;

comment on function public.dar_apply_entry_to_dtr(public.dar_entries) is
  'Write one signed dar_entries row into dtr_entries. Internal to '
  'upsert_dtr_from_dar() and dar_reconcile_orphan_dtr(); not callable by anon '
  'or authenticated.';

-- ── 3. What to do with a guard the DAR has stopped asserting ──────────────────
create or replace function public.dar_reconcile_orphan_dtr(
  p_guard_id         uuid,
  p_work_date        date,
  p_exclude_entry_id uuid
)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_other public.dar_entries%ROWTYPE;
BEGIN
  IF p_guard_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- 1. Another signed DAR row still names this guard on this date. The cell is
  --    still DAR-owned — re-derive it from that row rather than removing it.
  --    (Two posts / two shifts for one guard is the §5.3 collapse the
  --    application refuses; this branch is what keeps legacy rows honest.)
  SELECT * INTO v_other
    FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id
     AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND (p_exclude_entry_id IS NULL OR e.id <> p_exclude_entry_id)
   ORDER BY e.updated_at DESC
   LIMIT 1;

  IF FOUND THEN
    PERFORM public.dar_apply_entry_to_dtr(v_other);
    RETURN;
  END IF;

  -- 2. Nothing in the DAR claims this guard on this date any more. Remove the
  --    row the DAR wrote — but never one a human has hand-edited — and let the
  --    canonical re-derive rebuild it from sound-off evidence if any exists.
  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id
     AND work_date = p_work_date
     AND source = 'dar'
     AND manually_edited_at IS NULL;

  PERFORM public.rederive_dtr_cell(p_guard_id, p_work_date);
END;
$function$;

comment on function public.dar_reconcile_orphan_dtr(uuid, date, uuid) is
  'Re-derive one guard-day after a DAR row stopped naming that guard (swap, '
  'un-man, delete, or demotion to draft). Falls back to another signed DAR row, '
  'then to guard_soundoffs, then to nothing. Internal to upsert_dtr_from_dar().';

-- ── 4. The trigger ────────────────────────────────────────────────────────────
-- CREATE OR REPLACE, not DROP + CREATE: a replace preserves the ACL this
-- function already carries. Trigger functions cannot be called directly
-- regardless of privilege ("0A000: trigger functions can only be called as
-- triggers"), so the grants on it expose nothing either way.
create or replace function public.upsert_dtr_from_dar()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_old_guard uuid;
  v_new_guard uuid;
BEGIN
  -- The guard this row ASSERTS to payroll, before and after the write. A draft
  -- asserts nothing (the propagation has always early-returned on one) and
  -- neither does an unmanned row, so both collapse to NULL here.
  --
  -- Written as explicit branches rather than one `TG_OP <> 'INSERT' AND OLD…`
  -- expression on purpose: Postgres does not promise to short-circuit AND, and
  -- touching OLD on an INSERT (or NEW on a DELETE) is "record is not assigned
  -- yet" at runtime — a failure no test outside a real INSERT would show.
  IF TG_OP = 'INSERT' THEN
    v_old_guard := NULL;
  ELSIF OLD.draft_or_submitted <> 'draft' THEN
    v_old_guard := OLD.guard_id;
  ELSE
    v_old_guard := NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_new_guard := NULL;
  ELSIF NEW.draft_or_submitted <> 'draft' THEN
    v_new_guard := NEW.guard_id;
  ELSE
    v_new_guard := NULL;
  END IF;

  -- A guard this row used to assert and no longer does. One condition, all four
  -- shapes: swapped to another guard, set to NULL, demoted to draft, deleted.
  IF v_old_guard IS NOT NULL AND v_old_guard IS DISTINCT FROM v_new_guard THEN
    PERFORM public.dar_reconcile_orphan_dtr(v_old_guard, OLD.work_date, OLD.id);
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  PERFORM public.dar_apply_entry_to_dtr(NEW);
  RETURN NEW;
END;
$function$;

drop trigger if exists upsert_dtr_from_dar_trg on public.dar_entries;
create trigger upsert_dtr_from_dar_trg
  after insert or update or delete on public.dar_entries
  for each row execute function public.upsert_dtr_from_dar();

-- ── 5. Privileges on the two new functions ───────────────────────────────────
-- Both are SECURITY DEFINER and both WRITE dtr_entries, so neither may be
-- reachable from a browser session. A new function in this schema is born with
-- EXECUTE to PUBLIC (acldefault merges ahead of pg_default_acl — see
-- 20260911090000's header), so the REVOKE is load-bearing. Target state matches
-- rederive_dtr_cell / apply_soundoff_to_dtr: {postgres=X, service_role=X}.
revoke execute on function public.dar_apply_entry_to_dtr(public.dar_entries) from public;
revoke execute on function public.dar_apply_entry_to_dtr(public.dar_entries) from anon;
revoke execute on function public.dar_apply_entry_to_dtr(public.dar_entries) from authenticated;
grant  execute on function public.dar_apply_entry_to_dtr(public.dar_entries) to service_role;

revoke execute on function public.dar_reconcile_orphan_dtr(uuid, date, uuid) from public;
revoke execute on function public.dar_reconcile_orphan_dtr(uuid, date, uuid) from anon;
revoke execute on function public.dar_reconcile_orphan_dtr(uuid, date, uuid) from authenticated;
grant  execute on function public.dar_reconcile_orphan_dtr(uuid, date, uuid) to service_role;

-- ── 6. Assert the result rather than trusting it ──────────────────────────────
do $$
DECLARE
  v_acl    text;
  v_n      int;
  v_tgtype int2;
BEGIN
  v_n := 0;
  FOR v_acl IN
    SELECT coalesce(array_to_string(p.proacl, ','), '(default)')
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('dar_apply_entry_to_dtr', 'dar_reconcile_orphan_dtr')
  LOOP
    v_n := v_n + 1;
    IF v_acl = '(default)' OR v_acl LIKE '%anon=%' OR v_acl LIKE '%authenticated=%'
       OR v_acl LIKE '{=X/%' OR v_acl LIKE '%,=X/%' THEN
      RAISE EXCEPTION 'dar dtr helper still reachable from a browser session: %', v_acl;
    END IF;
  END LOOP;
  -- The loop passing vacuously would be the failure mode that matters most.
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'expected 2 dar dtr helper functions, found %', v_n;
  END IF;

  SELECT t.tgtype INTO v_tgtype
    FROM pg_trigger t
   WHERE t.tgrelid = 'public.dar_entries'::regclass
     AND t.tgname = 'upsert_dtr_from_dar_trg';
  IF v_tgtype IS NULL THEN
    RAISE EXCEPTION 'upsert_dtr_from_dar_trg is missing';
  END IF;
  -- tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE.
  IF (v_tgtype & 8) = 0 THEN
    RAISE EXCEPTION 'upsert_dtr_from_dar_trg does not fire on DELETE — the orphan arm is dead';
  END IF;
  IF (v_tgtype & 4) = 0 OR (v_tgtype & 16) = 0 OR (v_tgtype & 1) = 0 THEN
    RAISE EXCEPTION 'upsert_dtr_from_dar_trg lost a row-level INSERT/UPDATE arm (tgtype %)', v_tgtype;
  END IF;
END $$;
