-- supabase/migrations/20270116210000_dar_payroll_claims.sql
--
-- ONE SITE'S DAR PER GUARD PER DAY (DAR-vs-DAR double claim). Owner decision 2026-12-02 (design 2026-12-02-dar-double-claim-design); "Count at B waits for B's
-- line" amendment owner 2026-12-03 (plan Rev 7.1).
--
-- THE PROBLEM. Payroll keeps one attendance row per guard per day (dtr_entries UNIQUE(guard_id, work_date)). At a DAR site the signed DAR line
-- writes that row (upsert_dtr_from_dar_trg -> dar_apply_entry_to_dtr). When two sites' signed DARs name the same guard on one day, the second write
-- silently overwrites the first: the guard is paid at the wrong site, the right client is not billed, and nothing records that it happened. Until now
-- only an app-side read-then-write pre-check stopped it (two saves at the same moment both passed it).
--
-- THE RULE. A side table dar_payroll_claims holds ONE row per payroll-claiming DAR line, with UNIQUE (guard_id, work_date) DEFERRABLE INITIALLY
-- DEFERRED. A line claims payroll iff guard_id IS NOT NULL AND draft_or_submitted <> 'draft' AND dar_code_propagates_to_dtr(status_code)
-- (the same test upsert_dtr_from_dar uses; BORROWED claims nothing). The unique key is checked at COMMIT, so an in-report swap (X post 1->2, Y post
-- 2->1, one upsert) passes, and a second site's save fails with SQLSTATE 23505 on dar_payroll_claims_guard_day_key and rolls the WHOLE report back.
--
-- COUNT AT B WAITS FOR B'S LINE (owner 2026-12-03). The office's decision "Count at B" changes no pay: it is recorded (dar_claim_clashes, resolution
-- 'count_at_attempt', moved_at NULL = PENDING) and B's supervisor is told. A keeps the hours until B's supervisor files the guard on B's report; inside THAT
-- save the claims trigger moves the claim A -> B in the same transaction: A's line becomes BORROWED + amended, A's claim goes, B's claim is added and B's
-- line writes the DTR cell. All of it or none of it. The database never predicts whether B can file (no roster / slot / post guesses). If a payroll period
-- that the move would change is closed (A, B or a third site whose DTR cell the move overwrites) every save that would move the guard is refused (EWT04)
-- until an admin presses "Allow the move" (closed_ok_sites). A move whose line has no times is refused (EWT05). A deferred constraint trigger re-checks
-- the FINAL state at commit (zz_dar_claim_move_final_trg): claim at B on a live line, a complete line, and a DTR cell at B (or a hand-corrected cell kept,
-- flagged cell_kept with one admin bell).
--
-- LOCKING. One lock order for every writer: DAR row(s) -> guard-day advisory lock -> clash row -> A's line (NOWAIT) -> DTR cell FOR UPDATE ->
-- each move site's detachments row FOR SHARE (sorted) -> pay-membership advisory lock SHARED. The claims trigger takes
-- pg_advisory_xact_lock(dar_claim_lock_key(guard, date)) BEFORE it writes the claim, so a competing writer waits there (not on the claim row, and not on
-- the DTR row the next trigger writes: no lock cycle) and then fails cleanly with 23505 at commit. An UPDATE that keeps the claim's identity (guard, date,
-- site, post, shift) touches nothing and takes no lock, so holder-side edits (times, photo, notes) never deadlock an open attempt. Every other change
-- takes the lock of EVERY key it touches (the old key if the old line claimed, the new key if the new line claims; two keys in sorted order) before it
-- deletes or inserts. A BEFORE DELETE trigger takes the lock first, because the ON DELETE CASCADE that removes the claim fires before an AFTER trigger
-- could. Writers that cross (reciprocal swaps, SQL writers touching two guards in opposite orders) can still deadlock: Postgres aborts exactly one with
-- 40P01 (or 55P03 on the NOWAIT) and the data stays correct (the app retries the whole write once).
-- A payroll_periods write takes the pay-membership advisory lock EXCLUSIVE (statement-level trigger) before it touches a row; the move holds it SHARED, so a
-- period cannot be inserted, closed, re-ranged or deleted while a move is deciding which sites are closed.
--
-- THE STATUS-CODE FLAG IS FROZEN. A BEFORE UPDATE OF propagates_to_dtr trigger on dar_status_codes refuses any change, because flipping the flag would
-- leave existing lines with no claim (or a claim with no line). A future migration that must change a code: DROP TRIGGER dar_status_codes_flag_frozen_trg,
-- change the flag, rebuild the claims (TRUNCATE public.dar_payroll_claims; re-run the backfill INSERT of this file), re-create the trigger, all in
-- one transaction. That also keeps BORROWED non-claiming for good.
--
-- NO CLIENT ACCESS. RLS on, no policies; REVOKE ALL from PUBLIC, anon, authenticated AND service_role, then SELECT to service_role (the app reads the
-- claim holder with the service role; nothing writes the list but the trigger).
--
-- TRUNCATE public.dar_entries now needs CASCADE (the claims reference it); that empties the claims, which is correct.
--
-- APPLY. LOCKs dar_entries and dar_status_codes (SHARE ROW EXCLUSIVE) so no line can change between the duplicate check and the backfill. If ANY
-- guard-day is already claimed twice (all history) the migration RAISEs and changes nothing: it never picks a winner. 2026-12-02: 0 duplicates in all
-- history on production (197 DAR rows since 2026-05-29).
--
-- ROLLBACK (two variants; no data of dar_entries is touched either way; a rollback never reverses pay: pending decisions and sent notices stay as
-- history, completed moves stay: A's line BORROWED, B's cell):
--   Before any clash has been resolved:
--     DROP TRIGGER IF EXISTS zz_dar_claim_move_final_trg ON public.dar_entries; DROP TRIGGER IF EXISTS payroll_periods_pay_membership_trg ON public.payroll_periods;
--     DROP TRIGGER IF EXISTS dtr_entries_hand_insert_lock_trg ON public.dtr_entries;
--     DROP FUNCTION IF EXISTS public.dar_open_claim_clashes(), public.dar_resolve_claim_clash(uuid, text, integer, uuid, uuid[]),
--       public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text), public.dar_pending_claim_moves(uuid, date, uuid[]),
--       public.dar_claim_move_final(), public.dar__pay_membership_lock(), public.dar__hand_cell_lock(), public.dar__send_decided_notice(uuid, uuid, date, uuid, text, uuid),
--       public.dar__line_needs(text, timestamptz, timestamptz, uuid, date), public.dar__closed_sites(uuid[], date, boolean), public.dar__move_sites(uuid, date, uuid),
--       public.dar__claim_decision(uuid, date), public.dar__can_edit_manhour();
--     DROP TABLE public.dar_claim_clashes;   -- cascades its auto-close trigger from dar_payroll_claims first (below)
--     DROP TRIGGER IF EXISTS dar_claim_clash_autoclose_trg ON public.dar_payroll_claims; DROP FUNCTION IF EXISTS public.dar_claim_clash_autoclose();
--     DROP TRIGGER dar_payroll_claims_sync_trg ON public.dar_entries; DROP TRIGGER dar_payroll_claims_predelete_trg ON public.dar_entries;
--     DROP TRIGGER dar_status_codes_flag_frozen_trg ON public.dar_status_codes;
--     DROP TABLE public.dar_payroll_claims;
--     DROP FUNCTION public.dar_payroll_claims_sync(), public.dar_payroll_claims_predelete(), public.dar_status_codes_flag_frozen(),
--       public.dar_line_claims_payroll(uuid, text, text), public.dar_claim_lock(uuid, date), public.dar_claim_lock_key(uuid, date);
--     DELETE FROM public.notification_registry WHERE (source, key) IN (('admin','dar.claim_clash'), ('personal','dar.claim_clash_decided'));
--   After a clash was resolved: the same, but KEEP public.dar_claim_clashes (its rows are the audit history; it has no foreign keys) and skip its DROP.
--
-- replay-ok: the postcondition block asserts only objects this file creates plus parity with the (empty-on-replay) dar_entries.

SET LOCAL lock_timeout = '10s';

-- 1. Freeze the quiet inputs, then refuse to start on existing duplicates ---------------------------------------------------------------------
-- The LOCK is inside the DO block: the Supabase CLI (3.1.0) runs each top-level statement in its own transaction, where a bare LOCK TABLE is refused
-- (25P01) and replay-from-zero dies; inside a DO block it works under every runner. Under apply_migration (one transaction) the lock holds to the end.
DO $dup$
DECLARE
  v_dups integer;
BEGIN
  LOCK TABLE public.dar_entries, public.dar_status_codes IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*) INTO v_dups FROM (
    SELECT e.guard_id, e.work_date
      FROM public.dar_entries e
      JOIN public.dar_status_codes c ON c.code = e.status_code
     WHERE e.guard_id IS NOT NULL AND e.draft_or_submitted <> 'draft' AND c.propagates_to_dtr
     GROUP BY e.guard_id, e.work_date
    HAVING count(*) > 1
  ) d;
  IF v_dups > 0 THEN
    RAISE EXCEPTION 'dar_payroll_claims: % guard-day(s) already claimed twice; resolve them before applying', v_dups USING ERRCODE = '23505';
  END IF;
END
$dup$;

-- 2. The claim predicate and the lock key (one definition each) ---------------------------------------------------------------------------------
-- definer-grant-ok: dar_line_claims_payroll, dar_claim_lock_key, dar_claim_lock: internal helpers; REVOKEd from every session role below (the
--   trigger functions and the definer RPCs run as the owner and call them).
CREATE OR REPLACE FUNCTION public.dar_line_claims_payroll(p_guard uuid, p_draft text, p_code text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(p_guard IS NOT NULL AND p_draft IS DISTINCT FROM 'draft' AND p_draft IS NOT NULL AND public.dar_code_propagates_to_dtr(p_code), false)
$fn$;

CREATE OR REPLACE FUNCTION public.dar_claim_lock_key(p_guard uuid, p_date date)
RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
  SELECT pg_catalog.hashtextextended('dar_claim:' || p_guard::text || ':' || pg_catalog.to_char(p_date, 'YYYY-MM-DD'), 0)
$fn$;

CREATE OR REPLACE FUNCTION public.dar_claim_lock(p_guard uuid, p_date date)
RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $fn$
  SELECT pg_catalog.pg_advisory_xact_lock(public.dar_claim_lock_key(p_guard, p_date))
$fn$;

-- 3. The claim list -----------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.dar_payroll_claims (
  dar_entry_id  uuid        PRIMARY KEY REFERENCES public.dar_entries(id) ON DELETE CASCADE,
  guard_id      uuid        NOT NULL,
  work_date     date        NOT NULL,
  detachment_id uuid        NOT NULL,
  post_id       uuid        NOT NULL,
  shift         text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dar_payroll_claims_guard_day_key UNIQUE (guard_id, work_date) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX dar_payroll_claims_detachment_date_idx ON public.dar_payroll_claims (detachment_id, work_date);

ALTER TABLE public.dar_payroll_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dar_payroll_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.dar_payroll_claims TO service_role;

COMMENT ON TABLE public.dar_payroll_claims IS
  'One row per payroll-claiming DAR line (guard set, not draft, status propagates to the DTR). UNIQUE(guard_id, work_date) DEFERRABLE INITIALLY DEFERRED = one site''s DAR per guard per day. Maintained only by dar_payroll_claims_sync_trg on dar_entries; read by the app with the service role. See 20270116210000.';

-- 4. Backfill from all history (the duplicate check above guarantees it cannot collide) ------------------------------------------------------------
INSERT INTO public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id, post_id, shift)
SELECT e.id, e.guard_id, e.work_date, e.detachment_id, e.post_id, e.shift
  FROM public.dar_entries e
 WHERE public.dar_line_claims_payroll(e.guard_id, e.draft_or_submitted, e.status_code);

-- 5. The clash record, the decision helpers ------------------------------------------------------------------------------------------------------
-- A refused attempt is recorded AFTER the refusal (the refused transaction rolled back, so it cannot be written inside it) by the app, through the
-- service-role-only dar_record_claim_clash. dar_claim_clashes has NO foreign keys (history must survive deletes; names are LEFT JOINed). Admins read it
-- only through dar_open_claim_clashes() (admin tier AND Manhour view) and resolve with dar_resolve_claim_clash (admin tier AND Manhour edit).
-- A DECISION is a row with resolution 'count_at_holder' or 'count_at_attempt'; only the NEWEST decision of a guard-day governs (dar__claim_decision).
-- count_at_attempt with moved_at NULL = PENDING (B has not filed the guard yet); moved_at set = the claim moved to B.
-- EWT01 = "changed while you were looking", EWT03 = the office decided this guard-day counts at another site, EWT04 = a payroll period the move would
-- change is closed and not allowed yet, EWT05 = the moving line has no times, P0001 = already sorted.

CREATE TABLE public.dar_claim_clashes (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id               uuid        NOT NULL,
  work_date              date        NOT NULL,
  holder_entry_id        uuid        NOT NULL,
  holder_detachment_id   uuid        NOT NULL,
  holder_post_id         uuid        NOT NULL,
  holder_shift           text        NOT NULL,
  attempt_detachment_id  uuid        NOT NULL,
  attempt_post_id        uuid,
  attempt_shift          text,
  attempt_status_code    text,
  attempt_time_in        timestamptz,
  attempt_time_out       timestamptz,
  attempted_by           uuid,
  attempted_via          text        NOT NULL,
  attempt_count          integer     NOT NULL DEFAULT 1,
  first_attempt_at       timestamptz NOT NULL DEFAULT now(),
  last_attempt_at        timestamptz NOT NULL DEFAULT now(),
  version                integer     NOT NULL DEFAULT 1,
  resolved_at            timestamptz,
  resolved_by            uuid,
  resolution             text,
  -- the move (C1/C7): set by the claims trigger in the transaction that files B's line; moved_by = the filer (NULL for a service-role write)
  moved_at               timestamptz,
  moved_by               uuid,
  moved_entry_id         uuid,
  moved_xid              bigint,
  -- closed payroll the admin allowed (C15): the sites whose closed period the move may change
  closed_ok_sites        uuid[]      NOT NULL DEFAULT '{}',
  closed_ok_at           timestamptz,
  closed_ok_by           uuid,
  -- the DTR cell was hand-corrected and still shows another site (C13/C17); the "seen" stamp serves both moved row kinds (C19)
  cell_kept              boolean     NOT NULL DEFAULT false,
  cell_kept_seen_at      timestamptz,
  cell_kept_seen_by      uuid,
  CONSTRAINT dar_claim_clashes_via_check CHECK (attempted_via IN ('submit', 'card', 'admin_amend')),
  CONSTRAINT dar_claim_clashes_resolution_check CHECK (resolution IN ('count_at_holder', 'count_at_attempt', 'closed_stale')),
  CONSTRAINT dar_claim_clashes_resolved_pair CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  CONSTRAINT dar_claim_clashes_moved_xid_pair CHECK ((moved_xid IS NOT NULL) = (moved_at IS NOT NULL)),
  CONSTRAINT dar_claim_clashes_moved_only_attempt CHECK (
    (moved_at IS NULL AND moved_by IS NULL AND moved_entry_id IS NULL AND closed_ok_at IS NULL AND closed_ok_by IS NULL AND cardinality(closed_ok_sites) = 0)
    OR resolution = 'count_at_attempt'),
  CONSTRAINT dar_claim_clashes_closed_ok_pair CHECK ((cardinality(closed_ok_sites) > 0) = (closed_ok_at IS NOT NULL)),
  CONSTRAINT dar_claim_clashes_cell_kept_moved CHECK (NOT cell_kept OR moved_at IS NOT NULL),
  CONSTRAINT dar_claim_clashes_seen_moved CHECK (cell_kept_seen_at IS NULL OR moved_at IS NOT NULL)
);
CREATE UNIQUE INDEX dar_claim_clashes_open_key ON public.dar_claim_clashes (guard_id, work_date, attempt_detachment_id) WHERE resolved_at IS NULL;
CREATE INDEX dar_claim_clashes_guard_day_idx ON public.dar_claim_clashes (guard_id, work_date);
ALTER TABLE public.dar_claim_clashes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dar_claim_clashes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.dar_claim_clashes TO service_role;
COMMENT ON TABLE public.dar_claim_clashes IS
  'Refused double-claim attempts (a second site tried to claim a guard-day another site holds) and how the office sorted them. No foreign keys: history survives deletes. Written by dar_record_claim_clash / dar_resolve_claim_clash / the claims trigger / the auto-close trigger; read through dar_open_claim_clashes. See 20270116210000.';

-- definer-grant-ok: dar__can_edit_manhour, dar__claim_decision, dar__move_sites, dar__closed_sites, dar__line_needs, dar__send_decided_notice, dar_claim_clash_autoclose,
--   dar__pay_membership_lock, dar__hand_cell_lock, dar_claim_move_final: internal; REVOKEd from every session role below (the definer RPCs and triggers call them as owner).

-- Mirror of canEditSection(access, 'manhour') (same rule as beyond12__can_edit_section with the 'manhour' section).
CREATE OR REPLACE FUNCTION public.dar__can_edit_manhour() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'write'))
         )
       )
  )
$fn$;

-- The ONE definition of "the office's decision for this guard-day": the newest count_at_holder / count_at_attempt row. pending = count_at_attempt AND moved_at IS NULL.
CREATE OR REPLACE FUNCTION public.dar__claim_decision(p_guard uuid, p_date date)
RETURNS TABLE (clash_id uuid, resolution text, holder_detachment_id uuid, attempt_detachment_id uuid, moved_at timestamptz, moved_xid bigint, closed_ok_sites uuid[], attempted_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT c.id, c.resolution, c.holder_detachment_id, c.attempt_detachment_id, c.moved_at, c.moved_xid, c.closed_ok_sites, c.attempted_by
    FROM public.dar_claim_clashes c
   WHERE c.guard_id = p_guard AND c.work_date = p_date AND c.resolution IN ('count_at_holder', 'count_at_attempt')
   ORDER BY c.resolved_at DESC, c.id DESC
   LIMIT 1
$fn$;

-- The sites whose pay the move changes (C3): the live claim's site, the guard-day DTR cell's site (unless the cell is hand-edited) and the attempt site. Sorted, distinct.
CREATE OR REPLACE FUNCTION public.dar__move_sites(p_guard uuid, p_date date, p_attempt uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(array_agg(q.s ORDER BY q.s), '{}'::uuid[]) FROM (
    SELECT p_attempt AS s WHERE p_attempt IS NOT NULL
    UNION
    SELECT k.detachment_id FROM public.dar_payroll_claims k WHERE k.guard_id = p_guard AND k.work_date = p_date
    UNION
    SELECT t.detachment_id FROM public.dtr_entries t WHERE t.guard_id = p_guard AND t.work_date = p_date AND t.manually_edited_at IS NULL AND t.detachment_id IS NOT NULL
  ) q
$fn$;

-- The sites of p_sites whose batch has a closed payroll period covering p_date (same rule as periodLockState in lib/dtr-scope.ts). With p_lock: each site's detachments
-- row FOR SHARE (sorted, so a batch change waits for the move), then the pay-membership advisory lock SHARED (a period write waits for the move); the period read is
-- a SEPARATE statement afterwards (VOLATILE: a fresh snapshot sees a period committed while the locks waited).
CREATE OR REPLACE FUNCTION public.dar__closed_sites(p_sites uuid[], p_date date, p_lock boolean) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_out uuid[];
BEGIN
  IF p_lock THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = ANY (p_sites) ORDER BY d.id FOR SHARE;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('dar_pay_membership', 0));
  END IF;
  SELECT coalesce(array_agg(d.id ORDER BY d.id), '{}'::uuid[]) INTO v_out
    FROM public.detachments d
   WHERE d.id = ANY (p_sites) AND d.batch_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.payroll_periods pp WHERE pp.batch_id = d.batch_id AND pp.start_date <= p_date AND pp.end_date >= p_date AND pp.status = 'closed');
  RETURN v_out;
END
$fn$;

-- What a line that takes the claim in a move still has to enter (C12): NULL = complete (or a status that is not a present one).
CREATE OR REPLACE FUNCTION public.dar__line_needs(p_status text, p_in timestamptz, p_out timestamptz, p_detachment uuid, p_date date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT CASE WHEN NOT coalesce((SELECT s.counts_as_present FROM public.dar_status_codes s WHERE s.code = p_status), false) THEN NULL
              WHEN p_in IS NULL THEN 'time_in'
              WHEN p_out IS NULL AND NOT public.dar_owns_hours(p_detachment, p_date) THEN 'time_out'
              ELSE NULL END
$fn$;

-- The blocked supervisor's personal notice (C18), same transaction; skipped (FALSE) when there is no recipient or that user is gone. related_guard_id /
-- related_detachment_id are FKs: NULL when that guard / site no longer exists (R7-B5).
-- outcome: count_at_attempt (p_site = the site that keeps the hours until B files) | counts_elsewhere (p_site = where the guard counts) | nobody_counts.
CREATE OR REPLACE FUNCTION public.dar__send_decided_notice(p_to uuid, p_guard uuid, p_date date, p_attempt_site uuid, p_outcome text, p_site uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
BEGIN
  INSERT INTO public.notifications (recipient_id, kind, payload, related_guard_id, related_detachment_id)
  SELECT p_to, 'dar.claim_clash_decided',
         jsonb_strip_nulls(jsonb_build_object(
           'guard_id', p_guard, 'guard_name', (SELECT g.full_name FROM public.employees g WHERE g.id = p_guard), 'work_date', p_date,
           'attempt_detachment_id', p_attempt_site, 'attempt_detachment_name', (SELECT d.name FROM public.detachments d WHERE d.id = p_attempt_site),
           'outcome', p_outcome, 'site_name', (SELECT d.name FROM public.detachments d WHERE d.id = p_site))),
         (SELECT g.id FROM public.employees g WHERE g.id = p_guard),            -- the two FK columns take a live row or NULL: a guard or site deleted since the clash
         (SELECT d.id FROM public.detachments d WHERE d.id = p_attempt_site)    -- must not stop the notice (and with it the Close); the ids stay in the payload
   WHERE p_to IS NOT NULL AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_to);
  RETURN FOUND;
END
$fn$;

-- 6. The triggers --------------------------------------------------------------------------------------------------------------------------------
-- definer-grant-ok: dar_payroll_claims_sync, dar_payroll_claims_predelete, dar_status_codes_flag_frozen: trigger functions (Postgres refuses a direct
--   call, 0A000); REVOKEd from every session role below anyway.
CREATE OR REPLACE FUNCTION public.dar_payroll_claims_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_old boolean := false;
  v_new boolean := false;
  k_old bigint;
  k_new bigint;
  d record;
  d_found boolean := false;
  d_pending boolean := false;
  v_override boolean := false;
  p public.dar_payroll_claims%ROWTYPE;
  k public.dar_payroll_claims%ROWTYPE;
  v_locked uuid;
  v_chosen uuid;
  v_decided_site text;
  v_site_exists boolean;
  v_needs text;
  v_sites uuid[];
  v_closed uuid[];
  v_borrow boolean;
  v_first uuid;
BEGIN
  -- explicit nested branches: Postgres does not promise to short-circuit AND, and OLD (on INSERT) / NEW (on DELETE) are unassigned
  IF TG_OP <> 'INSERT' THEN
    v_old := public.dar_line_claims_payroll(OLD.guard_id, OLD.draft_or_submitted, OLD.status_code);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_new := public.dar_line_claims_payroll(NEW.guard_id, NEW.draft_or_submitted, NEW.status_code);
  END IF;

  -- (a) the claim's identity is unchanged: touch nothing, take no lock (a holder-side edit must never wait behind, or deadlock with, an open attempt)
  IF TG_OP = 'UPDATE' AND v_old AND v_new THEN
    IF OLD.guard_id = NEW.guard_id AND OLD.work_date = NEW.work_date AND OLD.detachment_id = NEW.detachment_id
       AND OLD.post_id = NEW.post_id AND OLD.shift = NEW.shift THEN
      RETURN NULL;
    END IF;
  END IF;

  -- the peek (no guard-day lock yet): when this line is about to MOVE the claim from A, lock A's line first, BLOCKING. A filer that is changing A's line right now
  -- holds that row; waiting on the ROW (before any advisory lock) means the two can never wait on each other through the guard-day lock.
  IF v_new THEN
    SELECT * INTO d FROM public.dar__claim_decision(NEW.guard_id, NEW.work_date);
    IF FOUND AND d.resolution = 'count_at_attempt' AND d.moved_at IS NULL AND d.attempt_detachment_id = NEW.detachment_id THEN
      SELECT * INTO p FROM public.dar_payroll_claims x WHERE x.guard_id = NEW.guard_id AND x.work_date = NEW.work_date;
      IF FOUND AND p.detachment_id = d.holder_detachment_id AND p.dar_entry_id <> NEW.id THEN
        PERFORM 1 FROM public.dar_entries a WHERE a.id = p.dar_entry_id FOR UPDATE;
        v_locked := p.dar_entry_id;
      END IF;
    END IF;
  END IF;

  -- (b) lock EVERY guard-day key this change touches, in sorted order, BEFORE deleting or inserting anything
  IF v_old THEN k_old := public.dar_claim_lock_key(OLD.guard_id, OLD.work_date); END IF;
  IF v_new THEN k_new := public.dar_claim_lock_key(NEW.guard_id, NEW.work_date); END IF;
  IF k_old IS NOT NULL AND k_new IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(least(k_old, k_new));
    IF k_old <> k_new THEN PERFORM pg_catalog.pg_advisory_xact_lock(greatest(k_old, k_new)); END IF;
  ELSIF k_old IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(k_old);
  ELSIF k_new IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(k_new);
  END IF;

  IF v_old THEN
    DELETE FROM public.dar_payroll_claims WHERE dar_entry_id = OLD.id;
  END IF;
  IF v_new THEN
    -- the office's decision stands (R2-B1/B2/F1): ONLY the newest decision of this guard-day governs. Allowed sites: count_at_holder -> the holder; count_at_attempt
    -- moved -> the attempt site; PENDING -> the holder AND the attempt site (A still holds and must be able to edit; B files). Every other site is refused (EWT03).
    -- Read under the guard-day lock taken above. An admin AMEND overrides it (R2-F1, owner 2026-12-02; admin tier AND Manhour edit, R3-B1; only
    -- draft_or_submitted = 'amended', R4-B1) and the override is recorded as the newest decision (R3-F1); a supervisor, the service role and plain SQL do not.
    SELECT * INTO d FROM public.dar__claim_decision(NEW.guard_id, NEW.work_date);
    d_found := FOUND;
    IF d_found THEN
      d_pending := d.resolution = 'count_at_attempt' AND d.moved_at IS NULL;
      v_chosen := CASE WHEN d.resolution = 'count_at_attempt' THEN d.attempt_detachment_id ELSE d.holder_detachment_id END;
      SELECT s.name INTO v_decided_site FROM public.detachments s WHERE s.id = v_chosen;
      v_site_exists := FOUND;
      IF v_site_exists AND NEW.detachment_id <> v_chosen AND NOT (d_pending AND NEW.detachment_id = d.holder_detachment_id) THEN
        IF NOT (NEW.draft_or_submitted = 'amended' AND public.is_admin_tier() AND public.dar__can_edit_manhour()) THEN
          RAISE EXCEPTION 'dar_claim_decided: the office moved this guard-day to another site' USING ERRCODE = 'EWT03',
            DETAIL = jsonb_build_object('guard_name', (SELECT g.full_name FROM public.employees g WHERE g.id = NEW.guard_id), 'site_name', v_decided_site,
                                        'work_date', NEW.work_date)::text;
        END IF;
        INSERT INTO public.dar_claim_clashes
          (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempted_by, attempted_via,
           resolved_at, resolved_by, resolution)
        VALUES (NEW.guard_id, NEW.work_date, NEW.id, NEW.detachment_id, NEW.post_id, NEW.shift, v_chosen, auth.uid(), 'admin_amend',
                clock_timestamp(), auth.uid(), 'count_at_holder');
        v_override := true;
        -- the override replaced a pending decision for another site: that site's supervisor is told (C18)
        IF d_pending THEN
          PERFORM public.dar__send_decided_notice(d.attempted_by, NEW.guard_id, NEW.work_date, d.attempt_detachment_id, 'counts_elsewhere', NEW.detachment_id);
        END IF;
      END IF;
    END IF;

    -- a replacement line at the attempt site after the move in THIS transaction must be complete too (C12 b: delete + re-add cannot slip past the final check)
    IF d_found AND NOT v_override AND d.moved_at IS NOT NULL AND d.moved_xid = pg_catalog.txid_current() AND NEW.detachment_id = d.attempt_detachment_id THEN
      v_needs := public.dar__line_needs(NEW.status_code, NEW.time_in, NEW.time_out, NEW.detachment_id, NEW.work_date);
      IF v_needs IS NOT NULL THEN
        RAISE EXCEPTION 'dar_claim_move: the line needs its times' USING ERRCODE = 'EWT05',
          DETAIL = jsonb_build_object('guard_name', (SELECT g.full_name FROM public.employees g WHERE g.id = NEW.guard_id),
                                      'holder_site_name', (SELECT s.name FROM public.detachments s WHERE s.id = d.holder_detachment_id),
                                      'work_date', NEW.work_date, 'needs', v_needs)::text;
      END IF;
    END IF;

    -- THE MOVE: B files the guard the office decided counts at B (pending). Everything below is in this transaction: any refusal undoes all of it.
    IF d_found AND NOT v_override AND d_pending AND NEW.detachment_id = d.attempt_detachment_id THEN
      PERFORM 1 FROM public.dar_claim_clashes cc WHERE cc.id = d.clash_id FOR UPDATE;
      v_needs := public.dar__line_needs(NEW.status_code, NEW.time_in, NEW.time_out, NEW.detachment_id, NEW.work_date);
      IF v_needs IS NOT NULL THEN
        RAISE EXCEPTION 'dar_claim_move: the line needs its times' USING ERRCODE = 'EWT05',
          DETAIL = jsonb_build_object('guard_name', (SELECT g.full_name FROM public.employees g WHERE g.id = NEW.guard_id),
                                      'holder_site_name', (SELECT s.name FROM public.detachments s WHERE s.id = d.holder_detachment_id),
                                      'work_date', NEW.work_date, 'needs', v_needs)::text;
      END IF;
      SELECT * INTO k FROM public.dar_payroll_claims x WHERE x.guard_id = NEW.guard_id AND x.work_date = NEW.work_date;
      v_borrow := FOUND AND k.detachment_id = d.holder_detachment_id AND k.dar_entry_id <> NEW.id;
      IF v_borrow AND k.dar_entry_id IS DISTINCT FROM v_locked THEN
        PERFORM 1 FROM public.dar_entries a WHERE a.id = k.dar_entry_id FOR UPDATE NOWAIT;   -- busy -> 55P03 (the app retries once)
      END IF;
      PERFORM 1 FROM public.dtr_entries t WHERE t.guard_id = NEW.guard_id AND t.work_date = NEW.work_date FOR UPDATE;   -- C24: the cell cannot change before commit
      v_sites := public.dar__move_sites(NEW.guard_id, NEW.work_date, NEW.detachment_id);
      v_closed := public.dar__closed_sites(v_sites, NEW.work_date, true);
      IF NOT (v_closed <@ d.closed_ok_sites) THEN
        SELECT x INTO v_first FROM unnest(v_closed) AS x WHERE NOT (x = ANY (d.closed_ok_sites)) ORDER BY x LIMIT 1;
        RAISE EXCEPTION 'dar_claim_move: a payroll period that the move changes is closed' USING ERRCODE = 'EWT04',
          DETAIL = jsonb_build_object('guard_name', (SELECT g.full_name FROM public.employees g WHERE g.id = NEW.guard_id),
                                      'closed_site_name', (SELECT s.name FROM public.detachments s WHERE s.id = v_first),
                                      'work_date', NEW.work_date, 'clash_id', d.clash_id)::text;
      END IF;
      IF v_borrow THEN
        UPDATE public.dar_entries SET status_code = 'BORROWED', draft_or_submitted = 'amended', updated_by_user_id = auth.uid()
         WHERE id = k.dar_entry_id AND guard_id = NEW.guard_id;
        IF NOT FOUND OR EXISTS (SELECT 1 FROM public.dar_payroll_claims x WHERE x.dar_entry_id = k.dar_entry_id) THEN
          RAISE EXCEPTION 'dar_claim_move: the holder line still claims after BORROWED' USING ERRCODE = 'XX000';
        END IF;
      END IF;
    END IF;

    INSERT INTO public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id, post_id, shift)
    VALUES (NEW.id, NEW.guard_id, NEW.work_date, NEW.detachment_id, NEW.post_id, NEW.shift);

    -- the clash is stamped AFTER B's claim exists (C13 ordering: the final check queued by the nested borrow above finds no moved_xid yet and passes through)
    IF d_found AND NOT v_override AND d_pending AND NEW.detachment_id = d.attempt_detachment_id THEN
      UPDATE public.dar_claim_clashes SET moved_at = clock_timestamp(), moved_by = auth.uid(), moved_entry_id = NEW.id, moved_xid = pg_catalog.txid_current()
       WHERE id = d.clash_id;
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;

-- BEFORE DELETE: the FK's ON DELETE CASCADE removes the claim before any AFTER trigger of ours runs, so the lock has to come first.
CREATE OR REPLACE FUNCTION public.dar_payroll_claims_predelete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF public.dar_line_claims_payroll(OLD.guard_id, OLD.draft_or_submitted, OLD.status_code) THEN
    PERFORM public.dar_claim_lock(OLD.guard_id, OLD.work_date);
  END IF;
  RETURN OLD;
END
$fn$;

-- 'dar_payroll_claims_sync_trg' sorts before 'upsert_dtr_from_dar_trg': same-event AFTER triggers fire in name order, so the lock is taken before
-- the DTR row is written (the postcondition below and the pgTAP test trigger_order assert it).
CREATE TRIGGER dar_payroll_claims_predelete_trg
  BEFORE DELETE ON public.dar_entries
  FOR EACH ROW EXECUTE FUNCTION public.dar_payroll_claims_predelete();
CREATE TRIGGER dar_payroll_claims_sync_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.dar_entries
  FOR EACH ROW EXECUTE FUNCTION public.dar_payroll_claims_sync();

-- The final check at commit (C13). Every line change queues its own check (so an early SET CONSTRAINTS ... IMMEDIATE flush followed by a delete still checks
-- the delete); it looks at the guard-days the event touches (INSERT: NEW's, DELETE: OLD's, UPDATE: OLD's AND NEW's when they differ) and returns at once unless
-- that guard-day has a decision moved in THIS transaction. Then, on the FINAL state: a claim at B on a live line, that line complete, and the DTR cell at B (a hand
-- corrected cell elsewhere is kept: cell_kept + ONE admin bell); anything else is 23514 and the whole transaction (A unborrowed, decision pending) rolls back.
-- Sorts after upsert_dtr_from_dar_trg, so in IMMEDIATE mode B's check runs after B's DTR write.
CREATE OR REPLACE FUNCTION public.dar_claim_move_final()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  i integer;
  v_g uuid;
  v_d date;
  c public.dar_claim_clashes%ROWTYPE;
  k public.dar_payroll_claims%ROWTYPE;
  t public.dtr_entries%ROWTYPE;
  l public.dar_entries%ROWTYPE;
  v_kept boolean;
BEGIN
  FOR i IN 1..2 LOOP
    v_g := NULL; v_d := NULL;
    IF i = 1 THEN
      IF TG_OP <> 'DELETE' THEN v_g := NEW.guard_id; v_d := NEW.work_date; END IF;
    ELSE
      IF TG_OP = 'DELETE' THEN
        v_g := OLD.guard_id; v_d := OLD.work_date;
      ELSIF TG_OP = 'UPDATE' THEN
        IF OLD.guard_id IS DISTINCT FROM NEW.guard_id OR OLD.work_date IS DISTINCT FROM NEW.work_date THEN v_g := OLD.guard_id; v_d := OLD.work_date; END IF;
      END IF;
    END IF;
    IF v_g IS NULL OR v_d IS NULL THEN CONTINUE; END IF;

    SELECT * INTO c FROM public.dar_claim_clashes x
     WHERE x.guard_id = v_g AND x.work_date = v_d AND x.moved_xid = pg_catalog.txid_current()
     ORDER BY x.resolved_at DESC, x.id DESC LIMIT 1;
    IF NOT FOUND THEN CONTINUE; END IF;

    SELECT * INTO k FROM public.dar_payroll_claims x WHERE x.guard_id = v_g AND x.work_date = v_d;
    IF NOT FOUND OR k.detachment_id <> c.attempt_detachment_id THEN
      RAISE EXCEPTION 'dar_claim_move: after the move the attempt site must hold the claim' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO l FROM public.dar_entries x WHERE x.id = k.dar_entry_id;
    IF NOT FOUND OR public.dar__line_needs(l.status_code, l.time_in, l.time_out, l.detachment_id, l.work_date) IS NOT NULL THEN
      RAISE EXCEPTION 'dar_claim_move: the line that holds the claim needs its times' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO t FROM public.dtr_entries x WHERE x.guard_id = v_g AND x.work_date = v_d;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'dar_claim_move: the move left no time record' USING ERRCODE = '23514';
    ELSIF t.detachment_id IS NOT DISTINCT FROM c.attempt_detachment_id THEN
      v_kept := false;
    ELSIF t.manually_edited_at IS NOT NULL THEN
      v_kept := true;
    ELSE
      RAISE EXCEPTION 'dar_claim_move: the time record still belongs to another site' USING ERRCODE = '23514';
    END IF;
    IF c.cell_kept IS DISTINCT FROM v_kept OR c.moved_entry_id IS DISTINCT FROM k.dar_entry_id THEN
      UPDATE public.dar_claim_clashes SET cell_kept = v_kept, moved_entry_id = k.dar_entry_id WHERE id = c.id;
    END IF;
    IF v_kept AND NOT c.cell_kept THEN
      INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, payload)
      VALUES ('dar.claim_clash', 'high', 'Time record needs a check',
              'A guard moved between sites, but the time record was corrected by hand and still shows the old site. Open the DAR dashboard.',
              'dar_claim_clashes', c.id, '{}'::jsonb);
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER zz_dar_claim_move_final_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.dar_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.dar_claim_move_final();

-- The pay-membership lock (C23): a period write (insert / close / reopen / range edit / delete) takes it EXCLUSIVE before it touches a row; the move holds it SHARED.
CREATE OR REPLACE FUNCTION public.dar__pay_membership_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dar_pay_membership', 0));
  RETURN NULL;
END
$fn$;
CREATE TRIGGER payroll_periods_pay_membership_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.payroll_periods
  FOR EACH STATEMENT EXECUTE FUNCTION public.dar__pay_membership_lock();

-- The DTR cell insert lock (C24): EVERY INSERT of a DTR cell (a hand-made cell and an automatic sound-off one alike; R7-B4) takes the guard-day lock, so it either commits
-- before a move takes the lock (the move then locks, sees the cell's site and checks its period) or waits for the move and then fails 23505. The trigger keeps its
-- name: it was first created for hand inserts only.
CREATE OR REPLACE FUNCTION public.dar__hand_cell_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  PERFORM public.dar_claim_lock(NEW.guard_id, NEW.work_date);
  RETURN NEW;
END
$fn$;
CREATE TRIGGER dtr_entries_hand_insert_lock_trg
  BEFORE INSERT ON public.dtr_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.dar__hand_cell_lock();

-- 7. The frozen flag ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dar_status_codes_flag_frozen()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF OLD.propagates_to_dtr IS DISTINCT FROM NEW.propagates_to_dtr THEN
    RAISE EXCEPTION 'dar_status_codes.propagates_to_dtr is frozen: dar_payroll_claims would go stale. To change a code, drop dar_status_codes_flag_frozen_trg, change the flag, rebuild dar_payroll_claims from dar_entries, and re-create the trigger in one migration (see 20270116210000).'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER dar_status_codes_flag_frozen_trg
  BEFORE UPDATE OF propagates_to_dtr ON public.dar_status_codes
  FOR EACH ROW EXECUTE FUNCTION public.dar_status_codes_flag_frozen();


-- 8. The recorder, the office list, the resolver ---------------------------------------------------------------------------------------------------
-- The recorder (service role only) ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dar_record_claim_clash(
  p_guard uuid, p_work_date date, p_attempt_detachment uuid, p_attempt_post uuid, p_attempt_shift text, p_attempt_status text,
  p_attempt_time_in timestamptz, p_attempt_time_out timestamptz, p_attempted_by uuid, p_attempted_via text)
RETURNS TABLE (clash_id uuid, is_new boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
DECLARE
  k public.dar_payroll_claims%ROWTYPE;
  d record;
BEGIN
  IF p_guard IS NULL OR p_work_date IS NULL OR p_attempt_detachment IS NULL OR p_attempted_via IS NULL THEN
    RAISE EXCEPTION 'dar_record_claim_clash: guard, date, attempt site and via are required' USING ERRCODE = '22023';
  END IF;
  -- a missing post or shift, a shift a DAR cannot hold (dar_entries accepts only DS and NS), or a post that is not the attempt site's own, is no attempt
  -- (dar_entries.post_id and shift are NOT NULL; R1-B5, R2-B3, R3-B2)
  IF p_attempt_post IS NULL OR p_attempt_shift IS NULL OR p_attempt_shift NOT IN ('DS', 'NS')
     OR NOT EXISTS (SELECT 1 FROM public.detachment_posts dp WHERE dp.id = p_attempt_post AND dp.detachment_id = p_attempt_detachment) THEN RETURN; END IF;
  PERFORM public.dar_claim_lock(p_guard, p_work_date);   -- advisory -> clash row: the one lock order
  -- the office already decided this guard-day counts at the attempt site and is waiting for its filing: a refusal now is an EWT04/EWT05 or a pre-check read failure, not a new clash (C8)
  SELECT * INTO d FROM public.dar__claim_decision(p_guard, p_work_date);
  IF FOUND AND d.resolution = 'count_at_attempt' AND d.moved_at IS NULL AND d.attempt_detachment_id = p_attempt_detachment THEN RETURN; END IF;
  SELECT * INTO k FROM public.dar_payroll_claims c WHERE c.guard_id = p_guard AND c.work_date = p_work_date;
  IF NOT FOUND OR k.detachment_id = p_attempt_detachment THEN RETURN; END IF;   -- nobody holds it, or the holder is this site itself: not a cross-site clash
  RETURN QUERY
  INSERT INTO public.dar_claim_clashes AS x
    (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempt_post_id, attempt_shift,
     attempt_status_code, attempt_time_in, attempt_time_out, attempted_by, attempted_via)
  VALUES (p_guard, p_work_date, k.dar_entry_id, k.detachment_id, k.post_id, k.shift, p_attempt_detachment, p_attempt_post, p_attempt_shift,
          p_attempt_status, p_attempt_time_in, p_attempt_time_out, p_attempted_by, p_attempted_via)
  ON CONFLICT (guard_id, work_date, attempt_detachment_id) WHERE resolved_at IS NULL DO UPDATE SET
    attempt_count = x.attempt_count + 1, last_attempt_at = now(), version = x.version + 1,
    holder_entry_id = EXCLUDED.holder_entry_id, holder_detachment_id = EXCLUDED.holder_detachment_id, holder_post_id = EXCLUDED.holder_post_id,
    holder_shift = EXCLUDED.holder_shift, attempt_post_id = EXCLUDED.attempt_post_id, attempt_shift = EXCLUDED.attempt_shift,
    attempt_status_code = EXCLUDED.attempt_status_code, attempt_time_in = EXCLUDED.attempt_time_in, attempt_time_out = EXCLUDED.attempt_time_out,
    attempted_by = EXCLUDED.attempted_by, attempted_via = EXCLUDED.attempted_via
  RETURNING x.id, (x.xmax = 0);
END
$fn$;

-- Pending moves for the app's pre-check (C9): the guards of p_guards whose newest decision for that date is PENDING to p_detachment. Service role only.
CREATE OR REPLACE FUNCTION public.dar_pending_claim_moves(p_detachment uuid, p_date date, p_guards uuid[])
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT g FROM unnest(p_guards) AS g
   WHERE EXISTS (SELECT 1 FROM public.dar__claim_decision(g, p_date) d
                  WHERE d.resolution = 'count_at_attempt' AND d.moved_at IS NULL AND d.attempt_detachment_id = p_detachment)
$fn$;

-- The office list (admin tier AND Manhour view). Four row kinds: open (as before), pending (Count at B waits for B's line), moved_cell_kept (moved, but the hand-corrected
-- time record still shows the old site) and moved_unclaimed (moved, then B took the guard off). move_sites (open and pending rows) lists every site whose pay a move changes.
CREATE OR REPLACE FUNCTION public.dar_open_claim_clashes()
RETURNS TABLE (
  id uuid, guard_id uuid, guard_name text, work_date date,
  holder_entry_id uuid, holder_detachment_id uuid, holder_detachment_name text, holder_post_name text, holder_shift text,
  attempt_detachment_id uuid, attempt_detachment_name text, attempt_post_name text, attempt_shift text, attempt_status_code text,
  attempt_time_in timestamptz, attempt_time_out timestamptz, attempted_by uuid, attempted_by_name text, attempted_via text,
  attempt_count integer, first_attempt_at timestamptz, last_attempt_at timestamptz, version integer,
  still_clashing boolean, current_holder_entry_id uuid, current_holder_detachment_id uuid, current_holder_detachment_name text, current_holder_post_name text, current_holder_shift text,
  can_edit boolean,
  row_kind text, nobody_counts boolean, decided_site_id uuid, decided_site_name text, decided_pending boolean, closed_ok_by_name text, move_sites jsonb,
  cell_detachment_id uuid, cell_detachment_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin_tier() OR NOT public.doc201_admin_can_view_section(auth.uid(), 'manhour') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT q.* FROM (
    SELECT c.id, c.guard_id, g.full_name::text, c.work_date,
           c.holder_entry_id, c.holder_detachment_id, hd.name::text, hp.post_name::text, c.holder_shift,
           c.attempt_detachment_id, ad.name::text, ap.post_name::text, c.attempt_shift, c.attempt_status_code,
           c.attempt_time_in, c.attempt_time_out, c.attempted_by, pr.full_name::text, c.attempted_via,
           c.attempt_count, c.first_attempt_at, c.last_attempt_at, c.version,
           (k.dar_entry_id IS NOT NULL AND k.detachment_id <> c.attempt_detachment_id),
           k.dar_entry_id, k.detachment_id, kd.name::text, kp.post_name::text, k.shift,
           public.dar__can_edit_manhour(),
           CASE WHEN c.resolved_at IS NULL THEN 'open'
                WHEN c.moved_at IS NULL AND c.resolution = 'count_at_attempt' AND nd.clash_id = c.id THEN 'pending'
                WHEN c.moved_at IS NOT NULL AND c.cell_kept AND c.cell_kept_seen_at IS NULL THEN 'moved_cell_kept'
                WHEN c.moved_at IS NOT NULL AND nd.clash_id = c.id AND k.dar_entry_id IS NULL AND c.cell_kept_seen_at IS NULL THEN 'moved_unclaimed'
           END AS row_kind,
           (k.dar_entry_id IS NULL),
           CASE WHEN nd.clash_id IS NULL THEN NULL WHEN nd.resolution = 'count_at_attempt' THEN nd.attempt_detachment_id ELSE nd.holder_detachment_id END,
           (SELECT s.name::text FROM public.detachments s
             WHERE s.id = CASE WHEN nd.clash_id IS NULL THEN NULL WHEN nd.resolution = 'count_at_attempt' THEN nd.attempt_detachment_id ELSE nd.holder_detachment_id END),
           (nd.clash_id IS NOT NULL AND nd.resolution = 'count_at_attempt' AND nd.moved_at IS NULL),
           cb.full_name::text,
           CASE WHEN c.moved_at IS NULL THEN
             (SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'site_id', s.s, 'site_name', sd.name,
                        'role', CASE WHEN s.s = c.attempt_detachment_id THEN 'attempt' WHEN s.s = k.detachment_id THEN 'holder' ELSE 'cell' END,
                        'closed', s.s = ANY (public.dar__closed_sites(ms.ms, c.work_date, false)),
                        'allowed', s.s = ANY (c.closed_ok_sites)) ORDER BY s.s), '[]'::jsonb)
                FROM unnest(ms.ms) AS s(s) LEFT JOIN public.detachments sd ON sd.id = s.s)
           END,
           -- moved_cell_kept: the site the kept hand-corrected time record sits at (any site but B, not always the snapshot's A)
           dc.detachment_id, cd.name::text
      FROM public.dar_claim_clashes c
      LEFT JOIN LATERAL public.dar__claim_decision(c.guard_id, c.work_date) nd ON true
      LEFT JOIN LATERAL (SELECT public.dar__move_sites(c.guard_id, c.work_date, c.attempt_detachment_id) AS ms) ms ON c.moved_at IS NULL
      LEFT JOIN public.employees g ON g.id = c.guard_id
      LEFT JOIN public.detachments hd ON hd.id = c.holder_detachment_id
      LEFT JOIN public.detachment_posts hp ON hp.id = c.holder_post_id
      LEFT JOIN public.detachments ad ON ad.id = c.attempt_detachment_id
      LEFT JOIN public.detachment_posts ap ON ap.id = c.attempt_post_id
      LEFT JOIN public.profiles pr ON pr.id = c.attempted_by
      LEFT JOIN public.profiles cb ON cb.id = c.closed_ok_by
      LEFT JOIN public.dar_payroll_claims k ON k.guard_id = c.guard_id AND k.work_date = c.work_date
      LEFT JOIN public.detachments kd ON kd.id = k.detachment_id
      LEFT JOIN public.detachment_posts kp ON kp.id = k.post_id
      LEFT JOIN public.dtr_entries dc ON dc.guard_id = c.guard_id AND dc.work_date = c.work_date AND c.moved_at IS NOT NULL AND c.cell_kept
      LEFT JOIN public.detachments cd ON cd.id = dc.detachment_id
     WHERE c.resolved_at IS NULL OR c.moved_at IS NOT NULL OR c.resolution = 'count_at_attempt'
  ) q
  WHERE q.row_kind IS NOT NULL
  ORDER BY q.first_attempt_at, q.id;
END
$fn$;

-- The resolver (admin tier AND Manhour edit) -----------------------------------------------------------------------------------------------------
-- p_action: holder (Count at A / Keep at A) | attempt (Count at B: a recorded decision, no pay change) | allow_closed (Allow the move) | seen (Done / Close on a moved row).
-- Order: gate (42501) -> args (22023) -> read (P0002) -> guard-day lock -> clash row FOR UPDATE -> version (EWT01) -> by row state:
--   moved -> seen | history -> P0001 | pending -> holder (Keep at A, C4) / allow_closed (C15) | open -> the choice.
-- Returns jsonb { resolution, notified, unchanged }: resolution = count_at_holder | count_at_attempt | closed_stale | already_filed | holder_changed | allow_closed | seen.
CREATE OR REPLACE FUNCTION public.dar_resolve_claim_clash(
  p_clash_id uuid, p_action text, p_expected_version integer, p_expected_holder_entry uuid, p_expected_closed_sites uuid[])
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_uid uuid := auth.uid();
  c public.dar_claim_clashes%ROWTYPE;
  k public.dar_payroll_claims%ROWTYPE;
  nd record;
  v_has_k boolean;
  v_has_nd boolean;
  v_newest boolean;
  v_pending boolean;
  v_nd_site uuid;
  v_nd_pending boolean;
  v_res text;
  v_notified boolean := false;
  v_sites uuid[];
  v_live uuid[];
  v_new_site uuid;
BEGIN
  IF v_uid IS NULL OR NOT public.is_admin_tier() OR NOT public.dar__can_edit_manhour() THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_clash_id IS NULL OR p_action IS NULL OR p_expected_version IS NULL OR p_action NOT IN ('holder', 'attempt', 'allow_closed', 'seen')
     OR (p_action = 'allow_closed' AND (p_expected_closed_sites IS NULL OR cardinality(p_expected_closed_sites) = 0))
     OR (p_action <> 'allow_closed' AND p_expected_closed_sites IS NOT NULL) THEN
    RAISE EXCEPTION 'dar_resolve_claim_clash: invalid argument' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO c FROM public.dar_claim_clashes WHERE id = p_clash_id;   -- no lock yet
  IF NOT FOUND THEN RAISE EXCEPTION 'clash not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM public.dar_claim_lock(c.guard_id, c.work_date);                          -- the guard-day lock ...
  SELECT * INTO c FROM public.dar_claim_clashes WHERE id = p_clash_id FOR UPDATE;  -- ... then the clash row
  IF NOT FOUND THEN RAISE EXCEPTION 'clash not found' USING ERRCODE = 'P0002'; END IF;
  IF c.version IS DISTINCT FROM p_expected_version THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;

  SELECT * INTO nd FROM public.dar__claim_decision(c.guard_id, c.work_date);
  v_has_nd := FOUND;
  v_newest := v_has_nd AND nd.clash_id = c.id;
  v_nd_pending := v_has_nd AND nd.resolution = 'count_at_attempt' AND nd.moved_at IS NULL;
  v_nd_site := CASE WHEN NOT v_has_nd THEN NULL WHEN nd.resolution = 'count_at_attempt' THEN nd.attempt_detachment_id ELSE nd.holder_detachment_id END;
  SELECT * INTO k FROM public.dar_payroll_claims x WHERE x.guard_id = c.guard_id AND x.work_date = c.work_date;
  v_has_k := FOUND;

  -- moved: the only action left is Done / Close
  IF c.moved_at IS NOT NULL THEN
    IF p_action = 'seen' AND c.cell_kept_seen_at IS NULL AND (c.cell_kept OR (v_newest AND NOT v_has_k)) THEN
      UPDATE public.dar_claim_clashes SET cell_kept_seen_at = clock_timestamp(), cell_kept_seen_by = v_uid, version = version + 1 WHERE id = c.id;
      RETURN jsonb_build_object('resolution', 'seen', 'notified', false, 'unchanged', false);
    END IF;
    RAISE EXCEPTION 'clash already resolved' USING ERRCODE = 'P0001';
  END IF;

  v_pending := c.resolved_at IS NOT NULL AND c.resolution = 'count_at_attempt' AND v_newest;
  IF c.resolved_at IS NOT NULL AND NOT v_pending THEN   -- history: count_at_holder, closed_stale, a superseded count_at_attempt
    RAISE EXCEPTION 'clash already resolved' USING ERRCODE = 'P0001';
  END IF;

  IF v_pending THEN
    IF p_action = 'holder' THEN
      -- Keep at A (C4): valid while the dialog's expected holder matches the live state under the guard-day lock
      IF NOT ((p_expected_holder_entry IS NULL AND NOT v_has_k)
              OR (v_has_k AND p_expected_holder_entry IS NOT DISTINCT FROM k.dar_entry_id AND k.detachment_id = c.holder_detachment_id)) THEN
        RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01';
      END IF;
      UPDATE public.dar_claim_clashes SET resolution = 'count_at_holder', resolved_at = clock_timestamp(), resolved_by = v_uid, version = version + 1,
             closed_ok_sites = '{}', closed_ok_at = NULL, closed_ok_by = NULL WHERE id = c.id;
      v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'counts_elsewhere', c.holder_detachment_id);
      RETURN jsonb_build_object('resolution', 'count_at_holder', 'notified', v_notified, 'unchanged', false);
    ELSIF p_action = 'allow_closed' THEN
      -- Allow the move (C15): bound to the closed sites the admin saw; transition only
      v_sites := public.dar__move_sites(c.guard_id, c.work_date, c.attempt_detachment_id);
      v_live := public.dar__closed_sites(v_sites, c.work_date, true);
      IF cardinality(v_live) = 0 OR NOT (v_live <@ p_expected_closed_sites AND v_live @> p_expected_closed_sites) THEN
        RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01';
      END IF;
      IF v_live <@ c.closed_ok_sites THEN
        RETURN jsonb_build_object('resolution', 'allow_closed', 'notified', false, 'unchanged', true);
      END IF;
      UPDATE public.dar_claim_clashes SET closed_ok_sites = (SELECT array_agg(DISTINCT s ORDER BY s) FROM unnest(c.closed_ok_sites || v_live) AS s),
             closed_ok_at = clock_timestamp(), closed_ok_by = v_uid, version = version + 1 WHERE id = c.id;
      IF NOT (c.attempt_detachment_id = ANY (v_live)) THEN   -- B's own day open: "you can submit now" (a closed B day is filed by an admin)
        v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'count_at_attempt', c.holder_detachment_id);
      END IF;
      RETURN jsonb_build_object('resolution', 'allow_closed', 'notified', v_notified, 'unchanged', false, 'attempt_closed', c.attempt_detachment_id = ANY (v_live));
    END IF;
    RAISE EXCEPTION 'clash already resolved' USING ERRCODE = 'P0001';
  END IF;

  -- open
  IF p_action IN ('allow_closed', 'seen') THEN RAISE EXCEPTION 'clash is still open' USING ERRCODE = 'P0001'; END IF;
  IF NOT v_has_k THEN
    -- nobody holds the guard-day any more: close it. The blocked supervisor hears whether B may file (no decision, or one that allows B) or where the guard counts.
    UPDATE public.dar_claim_clashes SET resolved_at = clock_timestamp(), resolved_by = v_uid, resolution = 'closed_stale' WHERE id = c.id;
    IF NOT v_has_nd OR v_nd_site = c.attempt_detachment_id OR (v_nd_pending AND c.attempt_detachment_id = nd.holder_detachment_id) THEN
      v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'nobody_counts', NULL);
    ELSE
      v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'counts_elsewhere', v_nd_site);
    END IF;
    RETURN jsonb_build_object('resolution', 'closed_stale', 'notified', v_notified, 'unchanged', false);
  END IF;
  IF k.detachment_id = c.attempt_detachment_id THEN
    UPDATE public.dar_claim_clashes SET resolved_at = clock_timestamp(), resolved_by = v_uid, resolution = 'closed_stale' WHERE id = c.id;
    RETURN jsonb_build_object('resolution', 'already_filed', 'notified', false, 'unchanged', false);
  END IF;
  -- the admin confirmed against THIS holder line (the one the list showed; NULL = the dialog showed none, which a live holder never matches); a holder that changed and changed back
  -- (A -> C -> A) keeps the clash's version, so the live line is compared with what the dialog named, under the guard-day lock
  IF k.dar_entry_id IS DISTINCT FROM p_expected_holder_entry THEN RAISE EXCEPTION 'This changed while you were looking.' USING ERRCODE = 'EWT01'; END IF;
  IF k.dar_entry_id <> c.holder_entry_id THEN
    UPDATE public.dar_claim_clashes SET holder_entry_id = k.dar_entry_id, holder_detachment_id = k.detachment_id, holder_post_id = k.post_id,
           holder_shift = k.shift, version = version + 1 WHERE id = c.id;
    RETURN jsonb_build_object('resolution', 'holder_changed', 'notified', false, 'unchanged', false);
  END IF;

  IF p_action = 'holder' THEN
    v_res := 'count_at_holder';
    v_new_site := c.holder_detachment_id;
    v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'counts_elsewhere', c.holder_detachment_id);
  ELSE
    v_res := 'count_at_attempt';
    v_new_site := c.attempt_detachment_id;
    v_notified := public.dar__send_decided_notice(c.attempted_by, c.guard_id, c.work_date, c.attempt_detachment_id, 'count_at_attempt', c.holder_detachment_id);
  END IF;
  -- this decision replaces a PENDING one for another site: that site's supervisor is told where the guard counts now (C18)
  IF v_nd_pending AND nd.attempt_detachment_id <> c.attempt_detachment_id THEN
    PERFORM public.dar__send_decided_notice(nd.attempted_by, c.guard_id, c.work_date, nd.attempt_detachment_id, 'counts_elsewhere', v_new_site);
  END IF;
  -- clock_timestamp(), not now(): "the newest decision governs" (the claims trigger) orders by this, and a resolve that waited behind another must be newer
  UPDATE public.dar_claim_clashes SET resolved_at = clock_timestamp(), resolved_by = v_uid, resolution = v_res, version = version + 1 WHERE id = c.id;
  RETURN jsonb_build_object('resolution', v_res, 'notified', v_notified, 'unchanged', false);
END
$fn$;

-- Auto-close at COMMIT: the attempt site later saved cleanly (it holds the guard-day) -> its open clash is closed_stale, but only if that claim row
-- still exists then (a claim added and removed in one transaction, or replaced, closes nothing).
CREATE OR REPLACE FUNCTION public.dar_claim_clash_autoclose() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
BEGIN
  UPDATE public.dar_claim_clashes c SET resolved_at = now(), resolution = 'closed_stale'
   WHERE c.resolved_at IS NULL AND c.guard_id = NEW.guard_id AND c.work_date = NEW.work_date AND c.attempt_detachment_id = NEW.detachment_id
     AND EXISTS (SELECT 1 FROM public.dar_payroll_claims k WHERE k.dar_entry_id = NEW.dar_entry_id AND k.guard_id = NEW.guard_id
                    AND k.work_date = NEW.work_date AND k.detachment_id = NEW.detachment_id);
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER dar_claim_clash_autoclose_trg
  AFTER INSERT ON public.dar_payroll_claims
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.dar_claim_clash_autoclose();

-- Registry rows (admin bell; personal in-app notice) -------------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'dar.claim_clash', 'Guard on two reports',
   'A site tried to file a daily report for a guard that another site already counts for that day. The office has to choose which site the guard counts at.',
   'DAR & Coverage', 'high', true, true, ARRAY['in_app', 'email']::text[], true,
   '[{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]'::jsonb, false, '2026-12-02'),
  ('personal', 'dar.claim_clash_decided', 'The office decided about a guard on your report',
   'Tells the supervisor whose report was blocked what the office decided: the guard counts at your site once you submit your report, counts at another site, or counts nowhere yet.',
   'DAR & Coverage', 'high', true, true, ARRAY['in_app']::text[], true,
   '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-12-03')
ON CONFLICT (source, key) DO NOTHING;

-- 9. Privileges: nothing here is for a session role (except the office list, the resolver and the service-role RPCs) ----------------------------------
REVOKE ALL ON FUNCTION public.dar_line_claims_payroll(uuid, text, text)   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_claim_lock_key(uuid, date)              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_claim_lock(uuid, date)                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_payroll_claims_sync()                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_payroll_claims_predelete()              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_status_codes_flag_frozen()              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__can_edit_manhour()                     FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__claim_decision(uuid, date)             FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__move_sites(uuid, date, uuid)           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__closed_sites(uuid[], date, boolean)    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__line_needs(text, timestamptz, timestamptz, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__send_decided_notice(uuid, uuid, date, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_claim_move_final()                      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__pay_membership_lock()                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar__hand_cell_lock()                       FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_claim_clash_autoclose()                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.dar_pending_claim_moves(uuid, date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_pending_claim_moves(uuid, date, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.dar_open_claim_clashes()                    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dar_open_claim_clashes()                 TO authenticated;
REVOKE ALL ON FUNCTION public.dar_resolve_claim_clash(uuid, text, integer, uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dar_resolve_claim_clash(uuid, text, integer, uuid, uuid[]) TO authenticated;

-- 10. Postconditions ------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  v_fn text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.dar_entries e
              WHERE public.dar_line_claims_payroll(e.guard_id, e.draft_or_submitted, e.status_code)
                AND NOT EXISTS (SELECT 1 FROM public.dar_payroll_claims c WHERE c.dar_entry_id = e.id AND c.guard_id = e.guard_id AND c.work_date = e.work_date
                                   AND c.detachment_id = e.detachment_id AND c.post_id = e.post_id AND c.shift = e.shift)) THEN
    RAISE EXCEPTION 'dar_payroll_claims postcondition: a claiming line has no claim';
  END IF;
  IF EXISTS (SELECT 1 FROM public.dar_payroll_claims c
              WHERE NOT EXISTS (SELECT 1 FROM public.dar_entries e WHERE e.id = c.dar_entry_id AND e.guard_id = c.guard_id AND e.work_date = c.work_date
                                   AND public.dar_line_claims_payroll(e.guard_id, e.draft_or_submitted, e.status_code))) THEN
    RAISE EXCEPTION 'dar_payroll_claims postcondition: a claim has no claiming line';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.dar_status_codes'::regclass AND tgname = 'dar_status_codes_flag_frozen_trg' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'dar_payroll_claims postcondition: the status-code flag guard is missing';
  END IF;
  IF NOT (SELECT 'dar_payroll_claims_sync_trg' < 'upsert_dtr_from_dar_trg' AND 'upsert_dtr_from_dar_trg' < 'zz_dar_claim_move_final_trg'
             AND count(*) = 3
            FROM pg_trigger WHERE tgrelid = 'public.dar_entries'::regclass AND NOT tgisinternal
             AND tgname IN ('dar_payroll_claims_sync_trg', 'upsert_dtr_from_dar_trg', 'zz_dar_claim_move_final_trg')) THEN
    RAISE EXCEPTION 'dar_payroll_claims postcondition: the claims trigger must sort before upsert_dtr_from_dar_trg and the final check after it';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dar_payroll_claims_guard_day_key' AND condeferrable AND condeferred) THEN
    RAISE EXCEPTION 'dar_payroll_claims postcondition: the unique key must be DEFERRABLE INITIALLY DEFERRED';
  END IF;
  -- the final check is a deferred constraint trigger on dar_entries
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.dar_entries'::regclass AND tgname = 'zz_dar_claim_move_final_trg' AND tgconstraint <> 0 AND tgdeferrable AND tginitdeferred) THEN
    RAISE EXCEPTION 'dar_claims postcondition: zz_dar_claim_move_final_trg must be a deferred constraint trigger on dar_entries';
  END IF;
  -- the period write takes the pay-membership lock: statement-level BEFORE INSERT OR UPDATE OR DELETE
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.payroll_periods'::regclass AND tgname = 'payroll_periods_pay_membership_trg' AND NOT tgisinternal
                    AND (tgtype & 1) = 0 AND (tgtype & 2) = 2 AND (tgtype & 4) = 4 AND (tgtype & 8) = 8 AND (tgtype & 16) = 16) THEN
    RAISE EXCEPTION 'dar_claims postcondition: payroll_periods_pay_membership_trg must be a statement-level BEFORE INSERT OR UPDATE OR DELETE trigger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.dtr_entries'::regclass AND tgname = 'dtr_entries_hand_insert_lock_trg' AND NOT tgisinternal
                    AND (tgtype & 1) = 1 AND (tgtype & 2) = 2 AND (tgtype & 4) = 4 AND pg_get_triggerdef(oid) NOT LIKE '% WHEN %') THEN
    RAISE EXCEPTION 'dar_claims postcondition: the DTR cell insert lock trigger is missing or no longer fires for every row insert';
  END IF;
  -- the sync trigger contains the move, the NOWAIT on A's line and the DTR cell lock
  v_fn := (SELECT prosrc FROM pg_proc WHERE oid = 'public.dar_payroll_claims_sync()'::regprocedure);
  IF position('moved_at' IN v_fn) = 0 OR position('FOR UPDATE NOWAIT' IN v_fn) = 0 OR position('FROM public.dtr_entries t' IN v_fn) = 0
     OR position('dar__can_edit_manhour' IN v_fn) = 0 OR position('NEW.draft_or_submitted = ''amended''' IN v_fn) = 0 THEN
    RAISE EXCEPTION 'dar_claims postcondition: the claims trigger lacks the move, the NOWAIT, the cell lock or the Manhour-edit amend gate of the office-decision override';
  END IF;
  -- no slot lock survives
  IF to_regprocedure('public.dar_slot_lock_key(uuid, date, uuid, text)') IS NOT NULL OR to_regprocedure('public.dar_slot_occupant_value(uuid, text)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'dar_claim_clashes' AND column_name = 'attempt_slot_occupant') THEN
    RAISE EXCEPTION 'dar_claims postcondition: the slot lock helpers or the slot snapshot column are still there';
  END IF;
  -- no PR D function takes a payroll_periods row lock (the pay-membership lock replaces it: a row lock under the advisory lock would deadlock against a close)
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
               AND proname IN ('dar_payroll_claims_sync', 'dar_payroll_claims_predelete', 'dar__closed_sites', 'dar__move_sites', 'dar_resolve_claim_clash', 'dar_open_claim_clashes', 'dar_claim_move_final')
               AND prosrc ~ 'payroll_periods[^;]*FOR SHARE') THEN
    RAISE EXCEPTION 'dar_claims postcondition: a PR D function still locks payroll_periods rows FOR SHARE';
  END IF;
  IF (SELECT count(*) FROM public.notification_registry WHERE (source, key) IN (('admin', 'dar.claim_clash'), ('personal', 'dar.claim_clash_decided')) AND enabled) <> 2 THEN
    RAISE EXCEPTION 'dar_claim_clashes postcondition: the two registry rows are missing';
  END IF;
  IF has_function_privilege('anon', 'public.dar_resolve_claim_clash(uuid, text, integer, uuid, uuid[])', 'execute')
     OR has_function_privilege('authenticated', 'public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text)', 'execute')
     OR has_function_privilege('authenticated', 'public.dar_pending_claim_moves(uuid, date, uuid[])', 'execute')
     OR NOT has_function_privilege('service_role', 'public.dar_pending_claim_moves(uuid, date, uuid[])', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.dar_resolve_claim_clash(uuid, text, integer, uuid, uuid[])', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.dar_open_claim_clashes()', 'execute') THEN
    RAISE EXCEPTION 'dar_claim_clashes postcondition: function privileges are wrong';
  END IF;
END
$post$;
