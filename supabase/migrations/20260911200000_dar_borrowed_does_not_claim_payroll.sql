-- supabase/migrations/20260911200000_dar_borrowed_does_not_claim_payroll.sql
--
-- A borrowed guard is filed on their HOME site's DAR as `BORROWED`, and that
-- row claims no payroll. Owner ruling, 2026-09-11.
--
-- THE PROBLEM IT ANSWERS. `dtr_entries` is UNIQUE(guard_id, work_date), so one
-- guard gets one attendance row per day no matter how many DARs name them.
-- 20260911180000 (PR2) made that rule visible instead of silent: a guard signed
-- for at two sites on one date is now refused by name. But the ordinary way a
-- guard IS at two sites on one date is a LOAN — they are borrowed out, and the
-- home supervisor still has to account for the post. `BORROWED` carried
-- `counts_as_present = true`, so the home site's row claimed payroll and raced
-- the host site's for the same (guard, date). One of the two was always lost.
--
-- THE MODEL. The home DAR names the guard and marks them `BORROWED`, exactly
-- the way it marks someone `VL` — a roster fact, not an attendance claim. The
-- HOST site's DAR, where they actually stood a post, is the one that writes the
-- payroll row and bills the right client. So `BORROWED` has to be a third kind
-- of status code, and the table only had two:
--
--   counts_as_present = true    -> writes a `present` dtr row from time_in/out
--   counts_as_present = false   -> writes a dtr row with dtr_status + 0 hours
--   NEW: propagates_to_dtr = false -> writes NOTHING
--
-- Writing *nothing* is the point, and neither existing kind can express it.
-- `present` collides with the host site. Any of `absent` / `leave` / `day_off`
-- is worse than a collision: it is a claim that the guard did not work, and
-- last-writer-wins would let the home site overwrite the host site's real hours
-- with a zero. A borrowed guard is not absent. They are not this site's payroll.
--
-- `dtr_status` therefore becomes NULL for a non-propagating code rather than
-- carrying an inert value nothing reads — an inert value is a loaded gun if the
-- flag is ever flipped back. The old pair of CHECKs (`dtr_status IN (…)` and
-- `counts_as_present = (dtr_status = 'present')`) both pass silently on NULL,
-- so they are replaced by one TOTAL check that states both cases.
--
-- SAFE TO APPLY: measured immediately before writing — 0 `dar_entries` rows
-- with status_code 'BORROWED', 0 non-draft dar_entries, 0 dtr_entries from the
-- DAR, 0 active loans. Nothing to migrate.
--
-- WHAT ELSE FOLLOWS FROM counts_as_present GOING FALSE, all of it wanted:
--   * `performDarSubmit`'s "a present row needs a time in" gate (PR1) stops
--     demanding times for a guard who is not at this site;
--   * `lib/biometrics/reconcile-dar-run.ts` stops expecting a scan on the home
--     site's device for a guard standing a post somewhere else;
--   * `coverageSnapshot`'s `mdbddoPresent` stops counting them as present at
--     home, which is the whole point of that fact.

-- ── 1. The third kind ─────────────────────────────────────────────────────────
alter table public.dar_status_codes
  add column if not exists propagates_to_dtr boolean not null default true;

-- Order matters: the agreement CHECK and the NOT NULL both refuse the UPDATE
-- below, so they come off first.
alter table public.dar_status_codes
  drop constraint if exists dar_status_codes_present_agrees_with_dtr_status;
alter table public.dar_status_codes
  drop constraint if exists dar_status_codes_dtr_status_check;
alter table public.dar_status_codes
  alter column dtr_status drop not null;

-- The seed label ('Borrowed (covering)', 20260520020100) described the HOST
-- side. This code is filed by the LENDING site, on the roster the guard has
-- left, so it is relabelled here and in lib/dar/status-codes.ts together.
update public.dar_status_codes
   set propagates_to_dtr = false,
       counts_as_present = false,
       dtr_status        = null,
       label             = 'Borrowed out (at another site)'
 where code = 'BORROWED';

-- One total constraint in place of the two that passed on NULL. Every row must
-- say which of the three kinds it is, and a code added later still cannot
-- silently inherit a rest day — the whole point of 20260907190000's NOT NULL,
-- which this migration had to relax for the third kind.
--
-- 🚨 `dtr_status IS NOT NULL` FIRST, and it is load-bearing. A CHECK fails only
-- on FALSE, never on NULL, and with dtr_status NULL the rest of the propagating
-- arm evaluates to NULL, not FALSE: `NULL IN (…)` is NULL and
-- `counts_as_present = (NULL = 'present')` is NULL. The first draft of this
-- constraint read exactly like the one below minus this line, and a verification
-- arm on production accepted `UPDATE … SET dtr_status = NULL WHERE code =
-- 'present'` — the precise hole the constraint exists to close. `false AND
-- anything` is FALSE, so leading with the IS NOT NULL makes the arm total.
--
-- The DROP is for re-application, not for replay: on a fresh database it is a
-- no-op, and it is what let production be corrected in place after that arm
-- caught the hole.
alter table public.dar_status_codes
  drop constraint if exists dar_status_codes_kind_is_total;
alter table public.dar_status_codes
  add constraint dar_status_codes_kind_is_total
  check (
    case when propagates_to_dtr
         then dtr_status is not null
              and dtr_status in ('present', 'absent', 'day_off', 'leave', 'holiday')
              and counts_as_present = (dtr_status = 'present')
         else dtr_status is null
              and counts_as_present = false
    end
  );

comment on column public.dar_status_codes.propagates_to_dtr is
  'false = this status writes NOTHING to dtr_entries. Only BORROWED: the guard '
  'is standing a post at another detachment that day, and THAT site''s DAR owns '
  'their one dtr_entries row (UNIQUE(guard_id, work_date)). Not the same as '
  'counts_as_present = false, which still writes a row with 0 hours. See '
  '20260911200000.';

-- ── 2. "Does this code claim a payroll row?" ─────────────────────────────────
-- One predicate, three call sites (the propagation, the trigger's asserts
-- computation, the reconcile's fallback). An UNKNOWN code answers false, which
-- matches what the propagation has always done with one.
create or replace function public.dar_code_propagates_to_dtr(p_code text)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  SELECT coalesce(
    (SELECT c.propagates_to_dtr FROM public.dar_status_codes c WHERE c.code = p_code),
    false)
$function$;

revoke execute on function public.dar_code_propagates_to_dtr(text) from public;
revoke execute on function public.dar_code_propagates_to_dtr(text) from anon;
revoke execute on function public.dar_code_propagates_to_dtr(text) from authenticated;
grant  execute on function public.dar_code_propagates_to_dtr(text) to service_role;

-- ── 3. The propagation writes nothing for a non-propagating code ─────────────
-- definer-grant-ok: dar_apply_entry_to_dtr — CREATE OR REPLACE of a function
--   20260911180000 already locked to {postgres, service_role}. A replace
--   preserves the ACL; only a DROP + CREATE resets it. Verified on prod after
--   applying: proacl is still postgres=X,service_role=X.
-- definer-grant-ok: dar_reconcile_orphan_dtr — same, locked by 20260911180000.
-- definer-grant-ok: upsert_dtr_from_dar — trigger function; Postgres refuses a
--   direct call to one regardless of privilege (0A000).
-- Body is 20260911180000's verbatim, plus the v_propagates guard. The
-- `v_propagates IS NULL` arm also absorbs the old `v_counts_as_present IS NULL`
-- unknown-code check, which is kept below it for a code row that somehow has
-- a NULL there.
create or replace function public.dar_apply_entry_to_dtr(d public.dar_entries)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_propagates        boolean;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN
    RETURN;
  END IF;

  SELECT counts_as_present, dtr_status, propagates_to_dtr
    INTO v_counts_as_present, v_dtr_status, v_propagates
  FROM public.dar_status_codes
  WHERE code = d.status_code;

  -- BORROWED: the guard is at another detachment today and THAT site's DAR owns
  -- their dtr_entries row. Writing anything here would overwrite real hours with
  -- this site's guess. Also the unknown-code path (no row -> NULL).
  IF v_propagates IS NULL OR NOT v_propagates THEN
    RETURN;
  END IF;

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

-- ── 4. A non-propagating row asserts nothing ─────────────────────────────────
-- This is the half that makes the transition work. Marking an already-signed
-- `present` row as `BORROWED` — the guard got pulled to another site after the
-- DAR was filed — must REMOVE the payroll row this site wrote, the same way
-- swapping the guard away does. Without it the home site keeps a row the host
-- site's DAR then has to fight for.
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
  -- asserts nothing (the propagation has always early-returned on one); neither
  -- does an unmanned row, nor one whose status writes no dtr row at all
  -- (BORROWED). All three collapse to NULL here.
  --
  -- Written as explicit branches rather than one `TG_OP <> 'INSERT' AND OLD…`
  -- expression on purpose: Postgres does not promise to short-circuit AND, and
  -- touching OLD on an INSERT (or NEW on a DELETE) is "record is not assigned
  -- yet" at runtime — a failure no test outside a real INSERT would show.
  IF TG_OP = 'INSERT' THEN
    v_old_guard := NULL;
  ELSIF OLD.draft_or_submitted <> 'draft'
        AND public.dar_code_propagates_to_dtr(OLD.status_code) THEN
    v_old_guard := OLD.guard_id;
  ELSE
    v_old_guard := NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_new_guard := NULL;
  ELSIF NEW.draft_or_submitted <> 'draft'
        AND public.dar_code_propagates_to_dtr(NEW.status_code) THEN
    v_new_guard := NEW.guard_id;
  ELSE
    v_new_guard := NULL;
  END IF;

  -- A guard this row used to assert and no longer does. One condition, five
  -- shapes: swapped to another guard, set to NULL, demoted to draft, deleted,
  -- or re-statused to one that claims no payroll.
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

-- ── 5. …and it cannot be the row that "still names" a guard either ───────────
-- Branch 1 of the reconcile hands the cell to another signed DAR row rather
-- than removing it. A BORROWED row must not qualify: it would re-derive the
-- cell from a row that writes nothing, leaving the stale value in place.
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

  -- 1. Another signed DAR row still names this guard on this date AND claims a
  --    payroll row for them. The cell is still DAR-owned — re-derive it from
  --    that row rather than removing it. (Two posts / two shifts for one guard
  --    is the §5.3 collapse the application refuses; this branch is what keeps
  --    legacy rows honest.)
  SELECT * INTO v_other
    FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id
     AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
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

-- ── 6. Assert the result rather than trusting it ─────────────────────────────
-- replay-ok: every count below is a POSTCONDITION of this migration's own
--   UPDATE, not a prod-keyed pre-flight. `dar_status_codes` is a 16-row
--   reference table seeded by 20260520020100 (which replays from zero ahead of
--   this file), so on a fresh database the BORROWED row exists and the UPDATE
--   above has just set it — a count of 0 here would mean this migration did
--   not take, which is exactly what should fail the replay rather than be
--   skipped past.
do $$
DECLARE
  v_acl text;
  v_n   int;
  v_b   record;
BEGIN
  SELECT counts_as_present, dtr_status, propagates_to_dtr INTO v_b
    FROM public.dar_status_codes WHERE code = 'BORROWED';
  IF v_b IS NULL THEN
    RAISE EXCEPTION 'BORROWED status code is missing';
  END IF;
  IF v_b.propagates_to_dtr OR v_b.counts_as_present OR v_b.dtr_status IS NOT NULL THEN
    RAISE EXCEPTION 'BORROWED still claims payroll: propagates=% present=% dtr_status=%',
      v_b.propagates_to_dtr, v_b.counts_as_present, v_b.dtr_status;
  END IF;

  -- Exactly one non-propagating code today. More than one means somebody added
  -- a second without reading this file; zero means the UPDATE above missed.
  SELECT count(*) INTO v_n FROM public.dar_status_codes WHERE NOT propagates_to_dtr;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 non-propagating status code, found %', v_n;
  END IF;

  -- Every propagating code still states its dtr_status (the 20260907190000
  -- invariant), so a new code cannot inherit a rest day from an ELSE branch.
  SELECT count(*) INTO v_n
    FROM public.dar_status_codes WHERE propagates_to_dtr AND dtr_status IS NULL;
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% propagating status code(s) have no dtr_status', v_n;
  END IF;

  SELECT coalesce(array_to_string(p.proacl, ','), '(default)') INTO v_acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'dar_code_propagates_to_dtr';
  IF v_acl IS NULL OR v_acl = '(default)' OR v_acl LIKE '%anon=%'
     OR v_acl LIKE '%authenticated=%' OR v_acl LIKE '{=X/%' OR v_acl LIKE '%,=X/%' THEN
    RAISE EXCEPTION 'dar_code_propagates_to_dtr still reachable from a browser session: %', v_acl;
  END IF;
END $$;
