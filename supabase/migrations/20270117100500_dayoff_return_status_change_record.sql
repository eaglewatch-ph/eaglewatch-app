-- The day-off return proof, part C of #2648: a status written by a movement or by HR, then a request B posted onto it (case 2), and the real undo / cancel of such a B (case 3c).
--
-- BEFORE (20270111100300 installed the dispatcher licence_dayoff_return_grant with licence_dayoff_record_proof as a stub answering false): a guard put on a day-off by a movement
-- (gm_file_movement, gm_commit_transition), by HR (hr_apply_employee_posting), by a bulk undo or a direct admin edit, and then given a request B of the same type, owns no ledger row naming
-- B and no lender: the nightly return of B was held (EWL01, hold + notice) in enforce mode with an expired licence, and so was the real undo-approval or cancel of it
-- (gm_revert_request_restoring_guard answered licence_unprovable): a person had to return the guard by hand.
-- NOW (K3, licence_dayoff_record_proof replaces the stub): an owner-only RECORD of the last status / store change of every employee, stamped by a trigger at write time, and B's
-- posting pins the record that was current when B was posted. K3 accepts only when ALL hold: the record is the pinned one; its writer is a Deployment editor or the system
-- (owner decision C1: a restricted admin's change stays held; R4-1: a service-role session that names a user counts as that user, through auth.uid(), either claim spelling);
-- the change went on_duty -> R's type with no store change; its source is an owner-WITNESSED applied movement (same transaction, tombstones void it for good when it is withdrawn,
-- re-dated, rekeyed or deleted) or an unnoted change with no live ledger row; the calendar order holds and no newer request owns the status (OWN).
--   licence_status_changes (one row per employee) · licence_movement_apply_witness (a day-off movement applied in this txid) · licence_status_source_tombstones (append-only voids)
--   one explicit revoked sequence (licence_status_change_seq) orders records and tombstones; OWNED BY the record table, so dropping the tables drops it (no DROP SEQUENCE).
--   triggers: licence_status_change_mark (AFTER UPDATE on employees, no column list, name sorts before tr_employees_episode_lifecycle), the witness (AFTER INSERT / UPDATE of
--   guard_movement_reports), the tombstones (AFTER UPDATE / DELETE of guard_movement_reports), guard_request_postings_pin_status_change (BEFORE INSERT OR UPDATE of the postings).
-- WRITER INVENTORY (latest bodies at build; a pgTAP catalog test pins the sets, a new member fails the build; scripts/check-status-write-call-sites.mjs pins the app side):
--   user-client (stamped by who signs in): gm_file_movement, gm_commit_transition (and gm_commit_revert_checked, gm_cancel_loan_safely which call it), bulk_apply_guard_movement (never a
--   day-off: its allowlist), bulk_undo_guard_movement_rows (writes a saved prior status from ANY current one: 'unnoted', K3 judges it like an HR change), hr_apply_employee_posting,
--   materialize_one_request (names its request: K0 / K1 judge it), gm_return_borrowed, gm_restore_guard_after_request_revert (out of scope here), a direct UPDATE under
--   "employees: admin_update". verified-system (no user picks the guard or the status): cron_materialize_due_requests (returns to on_duty), cron_return_due_borrowed (pg_cron), the AWOL sweep
--   (apply_awol_unverified, 'awol' only). owner-run (service_role scripts, 'system' by C1): _reseed_employees_run, revert_awol_unverified, merge_detachment (store only: never K3; since 20270123100000 licence_status_change_mark returns early for the merge's own relabel, under its single-use 'relabel' grant bound to the merge record of the transaction, so no status change is written or renewed).
--   Claim-setters (rewrite the identity for the rest of their transaction; none writes status or store): link_account_to_employee, delete_pending_account, mcdo_set_uir_store.
-- STILL HELD on purpose (fail closed, each pinned): an untrusted writer; a withdrawn / re-dated / rekeyed / unverified source, even if edited back; a day-off reached before this
-- migration (no record, pin NULL); status and store changed together; a day-off reached from a non-on_duty status; a movement day-off then a request of the other type; three-step chains;
-- a source dated after R.start_date; a newer request (OWN); a service-role session naming a non-editor.
-- Deviations from the plan note, by design: none that change a rule; the pin and K3 are exactly its section 1.4, the writer inventory is re-taken from the latest bodies (#2683, #2755,
-- #2760 merged; gm_commit_revert_checked added), and the two arms of the plan that need the real gm_file_movement in separate transactions use the same write order by hand (movement
-- INSERT, note, employees UPDATE in one transaction), because the arms world has no gm_file_movement; pgTAP runs the real one.
--
-- ALSO (R4-B1 / R4-B2, section 5b): gm_commit_transition refuses an APPLYING transition (pending / needs_review -> acknowledged / flagged / borrowed) whose employee patch names
-- another guard than the movement's, or a status the movement's type does not set (22023, nothing written). Body = 20270115100300's (#2852, md5 28417572e8e7a29a60929ddf53323bbf) plus step 1b.
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE gm_commit_transition with the body of 20270115100300 (#2852, md5 28417572e8e7a29a60929ddf53323bbf);
-- CREATE OR REPLACE licence_dayoff_record_proof with the stub of 20270111100300 (SELECT false, md5
-- 7d69bbf21ad55293e15c24da50eaaa11);DROP the pin trigger and its function, ALTER TABLE guard_request_postings DROP COLUMN status_change_id; DROP the two tombstone triggers, the two
-- witness triggers, the employees trigger and their three functions; DROP TABLE the three tables only (the sequence goes with licence_status_changes; assert to_regclass of it IS NULL).
-- The accumulated record is discarded; an in-flight case-2 B returns to held.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the replaced function is exactly the body this migration was
-- written against (or the body this file writes: a re-run). Over 300 lines: the owner applies it by script (dry run in BEGIN / ROLLBACK first), never apply_migration.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_status_record$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('licence_dayoff_record_proof', '7d69bbf21ad55293e15c24da50eaaa11', '1de82024116f6b8144a91fdfa658fdbf'),
    ('gm_commit_transition', '28417572e8e7a29a60929ddf53323bbf', 'f56a4350a44c9031035f9d9832497bfb')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_return_status_record: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_return_status_record: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_dayoff_status_record$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the sequence and the three owner-only tables
-- ---------------------------------------------------------------------------------------------------------------------------------
-- table-grant-ok: licence_status_change_seq — server-only: no session role may call nextval or setval (a rewindable sequence would forge the order of records and tombstones); only the SECURITY DEFINER trigger functions below (owner) draw from it.
CREATE SEQUENCE IF NOT EXISTS public.licence_status_change_seq AS bigint;
REVOKE ALL ON SEQUENCE public.licence_status_change_seq FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON SEQUENCE public.licence_status_change_seq IS 'Order of licence_status_changes.change_id and licence_status_source_tombstones.tomb_seq (#2648, K3). Owner-only: no grants; gaps are normal. OWNED BY licence_status_changes.change_id.';

CREATE TABLE IF NOT EXISTS public.licence_status_changes (
  employee_id         uuid        PRIMARY KEY REFERENCES public.employees (id) ON DELETE CASCADE,
  change_id           bigint      NOT NULL UNIQUE,   -- nextval(licence_status_change_seq) on EVERY write (insert or update)
  prior_status        text,
  prior_detachment_id uuid,
  new_status          text,
  new_detachment_id   uuid,
  writer              text        NOT NULL CHECK (writer IN ('deployment_editor', 'system', 'untrusted')),
  changed_by          uuid,                          -- auth.uid() at write; NULL for system
  source_kind         text        NOT NULL CHECK (source_kind IN ('movement', 'unnoted', 'request', 'unverified')),
  source_op_id        bigint,                        -- the ledger row THIS change wrote (no foreign key: the ledger is append-only history)
  source_movement_id  uuid,                          -- the owner-WITNESSED movement (no foreign key: a movement delete must not cascade or wait)
  changed_txid        bigint      NOT NULL,
  changed_on          date        NOT NULL,          -- the Manila date when the trigger runs (clock_timestamp(), after any employee lock wait; now() is the transaction start): K3's date term for an unnoted change
  changed_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.licence_status_changes ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: licence_status_changes — no role holds any privilege and there is no policy; a row is the trust stamp K3 reads, so it is written only by the SECURITY DEFINER trigger licence_status_change_mark (owner) and never edited by a session.
REVOKE ALL ON public.licence_status_changes FROM PUBLIC, anon, authenticated, service_role;
ALTER SEQUENCE public.licence_status_change_seq OWNED BY public.licence_status_changes.change_id;
COMMENT ON TABLE public.licence_status_changes IS 'Owner-only (#2648, K3): the last status / store change of each employee, stamped at write time by licence_status_change_mark with who wrote it (deployment_editor | system | untrusted) and where it came from (movement | unnoted | request | unverified). One row per employee; change_id is renewed on every write.';

CREATE TABLE IF NOT EXISTS public.licence_movement_apply_witness (
  movement_id   uuid   PRIMARY KEY,   -- no foreign key / cascade on purpose
  guard_id      uuid   NOT NULL,
  movement_type text   NOT NULL,
  applied_txid  bigint NOT NULL,
  ineligible    boolean NOT NULL DEFAULT false   -- the movement was a duplicate (duplicate_of set) when it was applied: a permanent flag, never a source (R2-B1)
);
ALTER TABLE public.licence_movement_apply_witness ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: licence_movement_apply_witness — no role holds any privilege and there is no policy; a row is the owner's witness that a day-off movement was applied in a given transaction, written only by the SECURITY DEFINER trigger function (owner).
REVOKE ALL ON public.licence_movement_apply_witness FROM PUBLIC, anon, authenticated, service_role;
-- the unnoted-change fallback lookup of licence_status_change_mark (guard, this transaction) runs under the employee row lock on every status / store change with no ledger row; the table is never pruned
CREATE INDEX IF NOT EXISTS licence_movement_apply_witness_guard_txid_idx ON public.licence_movement_apply_witness (guard_id, applied_txid);
COMMENT ON TABLE public.licence_movement_apply_witness IS 'Owner-only (#2648, K3): "this day-off movement of this guard was applied in this top-level transaction", written by an AFTER trigger on guard_movement_reports. licence_status_change_mark takes a movement as the SOURCE of a status change only when it is witnessed in the same transaction (a wrapper-written note alone is not trusted). ineligible is set when the movement was applied while marked a duplicate and is never cleared: such an application is recorded unverified, with or without a ledger note.';

CREATE TABLE IF NOT EXISTS public.licence_status_source_tombstones (
  movement_id uuid   PRIMARY KEY,   -- no foreign key / cascade on purpose
  tomb_seq    bigint NOT NULL
);
ALTER TABLE public.licence_status_source_tombstones ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: licence_status_source_tombstones — no role holds any privilege and there is no policy; append-only voids of a source movement, written only by the SECURITY DEFINER trigger function (owner).
REVOKE ALL ON public.licence_status_source_tombstones FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.licence_status_source_tombstones IS 'Owner-only (#2648, K3): a day-off movement that was ever withdrawn, cancelled, un-applied, duplicated, re-assigned, re-typed, re-dated, rekeyed or deleted gets a tombstone (keyed by OLD.id and, on a rekey, NEW.id). K3 refuses a source whose tomb_seq is newer than the record, so editing it back restores nothing.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the owner witness of an applied day-off movement, and the tombstones of a withdrawn one (triggers on guard_movement_reports; AFTER, they never modify the row)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_movement_apply_witness_mark()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- both day-off appliers write the movement BEFORE the employees UPDATE in one transaction (gm_file_movement, gm_commit_transition); txid_current() is the top-level id.
  -- A movement applied while it is a duplicate (duplicate_of set) is witnessed as INELIGIBLE, a permanent flag: clearing the link later (the original deleted) creates no tombstone, so an ever-duplicated
  -- source must never become a source, and the writer must not fall to 'unnoted' for want of a witness (a session with no user identity writes no ledger note: R2-B1).
  INSERT INTO public.licence_movement_apply_witness (movement_id, guard_id, movement_type, applied_txid, ineligible)
  VALUES (NEW.id, NEW.guard_id, NEW.movement_type, txid_current(), NEW.duplicate_of IS NOT NULL)
  ON CONFLICT (movement_id) DO UPDATE SET guard_id = EXCLUDED.guard_id, movement_type = EXCLUDED.movement_type, applied_txid = EXCLUDED.applied_txid,
    ineligible = public.licence_movement_apply_witness.ineligible OR EXCLUDED.ineligible;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS licence_movement_apply_witness_ins ON public.guard_movement_reports;
CREATE TRIGGER licence_movement_apply_witness_ins
  AFTER INSERT ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (NEW.applied_to_status IS TRUE AND NEW.movement_type IN ('swap_day_off', 'consecutive_day_off'))
  EXECUTE FUNCTION public.licence_movement_apply_witness_mark();
DROP TRIGGER IF EXISTS licence_movement_apply_witness_upd ON public.guard_movement_reports;
CREATE TRIGGER licence_movement_apply_witness_upd
  AFTER UPDATE ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (NEW.applied_to_status IS TRUE AND NEW.movement_type IN ('swap_day_off', 'consecutive_day_off') AND OLD.applied_to_status IS DISTINCT FROM TRUE)
  EXECUTE FUNCTION public.licence_movement_apply_witness_mark();

CREATE OR REPLACE FUNCTION public.licence_status_source_tombstone()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- keyed by the OLD id and, on a rekey, the NEW id too; the movement's row lock is held, so the sequence order is the real order against any record taken in the same movement's lifetime
  INSERT INTO public.licence_status_source_tombstones (movement_id, tomb_seq) VALUES (OLD.id, nextval('public.licence_status_change_seq'))
  ON CONFLICT (movement_id) DO UPDATE SET tomb_seq = EXCLUDED.tomb_seq;
  IF TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN
    INSERT INTO public.licence_status_source_tombstones (movement_id, tomb_seq) VALUES (NEW.id, nextval('public.licence_status_change_seq'))
    ON CONFLICT (movement_id) DO UPDATE SET tomb_seq = EXCLUDED.tomb_seq;
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS licence_status_source_tombstone_upd ON public.guard_movement_reports;
CREATE TRIGGER licence_status_source_tombstone_upd
  AFTER UPDATE ON public.guard_movement_reports
  FOR EACH ROW
  WHEN ((OLD.movement_type IN ('swap_day_off', 'consecutive_day_off') OR NEW.movement_type IN ('swap_day_off', 'consecutive_day_off'))
        AND (OLD.id IS DISTINCT FROM NEW.id
             OR NEW.review_status IN ('cancelled', 'withdrawn')
             OR NEW.applied_to_status IS NOT TRUE
             OR NEW.duplicate_of IS NOT NULL
             OR OLD.guard_id IS DISTINCT FROM NEW.guard_id
             OR OLD.movement_type IS DISTINCT FROM NEW.movement_type
             OR OLD.effective_date IS DISTINCT FROM NEW.effective_date))
  EXECUTE FUNCTION public.licence_status_source_tombstone();
DROP TRIGGER IF EXISTS licence_status_source_tombstone_del ON public.guard_movement_reports;
CREATE TRIGGER licence_status_source_tombstone_del
  AFTER DELETE ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (OLD.movement_type IN ('swap_day_off', 'consecutive_day_off'))
  EXECUTE FUNCTION public.licence_status_source_tombstone();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. the writer trigger on employees: the trust stamp and the source of every status / store change
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The stamp reads identity through auth.uid() (the legacy request.jwt.claim.sub first, then claims ->> 'sub'): the SAME identity licence_can_override() judges. 'system' = no
-- identity AND (no JWT claims at all, or role service_role): pg_cron, migrations, owner SQL, the service key itself. A service-role session that names a user counts as that user
-- (R4-1); an authenticated session with claims but no sub, and a non-uuid sub, are 'untrusted' (the status write still commits).
CREATE OR REPLACE FUNCTION public.licence_status_change_mark()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_claims text;
  v_role   text;
  v_uid    uuid;
  v_bad    boolean := false;
  v_writer text;
  v_op     record;
  v_n      int;
  v_inel   boolean;
  v_wmv    uuid;
  v_kind   text;
  v_src_op bigint;
  v_src_mv uuid;
BEGIN
  BEGIN
    v_claims := nullif(current_setting('request.jwt.claims', true), '');
    v_role := coalesce(v_claims::json ->> 'role', '');
    v_uid := auth.uid();
  EXCEPTION WHEN invalid_text_representation THEN
    v_uid := NULL;
    v_bad := true;
  END;
  v_writer := CASE
    WHEN v_bad THEN 'untrusted'
    WHEN v_uid IS NULL AND (v_claims IS NULL OR v_role = 'service_role') THEN 'system'
    WHEN public.licence_can_override() THEN 'deployment_editor'
    ELSE 'untrusted' END;

  -- the source. v_op = the rule-1 ledger row of THIS change (written by the BEFORE trigger of this transaction, tuples equal OLD / NEW)
  SELECT l.id, l.movement_id, l.request_id INTO v_op
  FROM   public.licence_applied_ops l
  WHERE  l.employee_id = NEW.id AND l.superseded_at IS NULL AND l.applied_txid = txid_current()
  AND    l.prior_status IS NOT DISTINCT FROM OLD.status AND l.prior_detachment_id IS NOT DISTINCT FROM OLD.detachment_id
  AND    l.applied_status IS NOT DISTINCT FROM NEW.status AND l.applied_detachment_id IS NOT DISTINCT FROM NEW.detachment_id;
  IF FOUND THEN
    IF v_op.request_id IS NOT NULL THEN
      v_kind := 'request'; v_src_op := v_op.id;                                   -- K3 never applies; K0 / K1 judge it
    ELSIF v_op.movement_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.licence_movement_apply_witness w
            WHERE w.movement_id = v_op.movement_id AND w.guard_id = NEW.id AND w.movement_type = NEW.status AND w.applied_txid = txid_current() AND NOT w.ineligible) THEN
      v_kind := 'movement'; v_src_op := v_op.id; v_src_mv := v_op.movement_id;
    ELSE
      v_kind := 'unverified'; v_src_op := v_op.id;                                -- a note naming a movement nobody witnessed applied here
    END IF;
  ELSE
    -- every witness of this guard in this transaction is judged, whatever its type: an ineligible one, or one of another type than the status written (a duplicate retyped, then applied under the
    -- other status), is never the trusted 'unnoted' (R3-B1)
    SELECT count(*), min(w.movement_id::text)::uuid, coalesce(bool_or(w.ineligible OR w.movement_type IS DISTINCT FROM NEW.status), false) INTO v_n, v_wmv, v_inel
    FROM   public.licence_movement_apply_witness w
    WHERE  w.guard_id = NEW.id AND w.applied_txid = txid_current();
    IF v_inel THEN
      v_kind := 'unverified';                                                     -- an ineligible or other-typed movement was applied here: never trusted, with or without a ledger note
    ELSIF v_n = 1 THEN
      v_kind := 'movement'; v_src_mv := v_wmv;
    ELSIF v_n > 1 THEN
      v_kind := 'unverified';
    ELSE
      v_kind := 'unnoted';                                                        -- HR, reseed status grant, bare admin edit, bulk undo
    END IF;
  END IF;

  INSERT INTO public.licence_status_changes AS c (employee_id, change_id, prior_status, prior_detachment_id, new_status, new_detachment_id, writer, changed_by,
                                                  source_kind, source_op_id, source_movement_id, changed_txid, changed_on, changed_at)
  VALUES (NEW.id, nextval('public.licence_status_change_seq'), OLD.status, OLD.detachment_id, NEW.status, NEW.detachment_id, v_writer, v_uid,
          v_kind, v_src_op, v_src_mv, txid_current(), (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date, now())
  ON CONFLICT (employee_id) DO UPDATE SET
    change_id = EXCLUDED.change_id, prior_status = EXCLUDED.prior_status, prior_detachment_id = EXCLUDED.prior_detachment_id, new_status = EXCLUDED.new_status,
    new_detachment_id = EXCLUDED.new_detachment_id, writer = EXCLUDED.writer, changed_by = EXCLUDED.changed_by, source_kind = EXCLUDED.source_kind,
    source_op_id = EXCLUDED.source_op_id, source_movement_id = EXCLUDED.source_movement_id, changed_txid = EXCLUDED.changed_txid, changed_on = EXCLUDED.changed_on,
    changed_at = EXCLUDED.changed_at;
  RETURN NULL;
END;
$function$;

-- no column list: a status or store set by a BEFORE trigger in an UPDATE that names neither is still recorded; the WHEN clause keeps the cost to real changes. The name sorts before
-- tr_employees_episode_lifecycle, so for an exit the lifecycle trigger's nested store clearing writes the LAST row (K3 also re-checks the record against the employee row).
DROP TRIGGER IF EXISTS licence_status_change_mark ON public.employees;
CREATE TRIGGER licence_status_change_mark
  AFTER UPDATE ON public.employees
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id)
  EXECUTE FUNCTION public.licence_status_change_mark();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. the pin: a posting remembers the record that was current when it was written
-- ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.guard_request_postings ADD COLUMN IF NOT EXISTS status_change_id bigint;
COMMENT ON COLUMN public.guard_request_postings.status_change_id IS 'licence_status_changes.change_id of the guard when materialize_one_request wrote this posting (#2648, K3); set by the owner trigger, a supplied value is ignored. NULL: no record then (a day-off reached before the record existed), K3 refuses.';

CREATE OR REPLACE FUNCTION public.guard_request_postings_pin_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- runs inside materialize_one_request's posting upsert, under the guard's row lock: the record cannot move while it reads
  NEW.status_change_id := (SELECT c.change_id FROM public.licence_status_changes c WHERE c.employee_id = NEW.employee_id);
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS guard_request_postings_pin_status_change ON public.guard_request_postings;
CREATE TRIGGER guard_request_postings_pin_status_change
  BEFORE INSERT OR UPDATE ON public.guard_request_postings
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_request_postings_pin_status_change();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. K3: licence_dayoff_record_proof (replaces the stub)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- p = R's posting (every check of the lender join of #2658); c = the employee's record, the one p pinned. Every term must hold.
CREATE OR REPLACE FUNCTION public.licence_dayoff_record_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM   public.employees e
    JOIN   public.guard_request_postings p  ON p.request_id = p_request_id AND p.employee_id = e.id
    JOIN   public.guard_requests m          ON m.id = p.request_id
    JOIN   public.guard_movement_reports mv ON mv.id = p.movement_id
    JOIN   public.licence_status_changes c  ON c.employee_id = e.id
    WHERE  e.id = p_employee_id
    -- p: R's own posting, as the lender join of #2658 reads it
    AND    m.subject_guard_id = e.id AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
    AND    m.request_type IN ('swap_day_off', 'consecutive_day_off')
    AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
    -- B's own movement still stands as an independent day-off of B's type (a retype or a duplicate mark after posting leaves the pin intact)
    AND    mv.movement_type = m.request_type AND mv.duplicate_of IS NULL
    -- the record is the one the posting pinned, written by a Deployment editor or the system (C1), and it describes the guard's CURRENT state
    AND    c.change_id = p.status_change_id
    AND    c.writer IN ('deployment_editor', 'system')
    AND    c.new_status = m.request_type AND c.new_status = e.status AND c.prior_status = 'on_duty'
    -- all stores equal, null-safe: a simultaneous status-and-store change stays held, also on the direct undo call
    AND    c.prior_detachment_id IS NOT DISTINCT FROM c.new_detachment_id
    AND    c.new_detachment_id IS NOT DISTINCT FROM e.detachment_id
    AND    e.detachment_id IS NOT DISTINCT FROM p_new_det
    AND    p.ledger_op_id IS NOT DISTINCT FROM c.source_op_id
    AND    c.source_kind IN ('movement', 'unnoted')
    AND (
         -- a movement the owner witnessed being applied in the writing transaction: the live row is exactly its row (or there is none), the movement is valid now,
         -- dated on or before R, and was never withdrawn since (no newer tombstone)
         (c.source_kind = 'movement'
          AND (   (c.source_op_id IS NOT NULL AND EXISTS (
                     SELECT 1 FROM public.licence_applied_ops l
                     WHERE  l.id = c.source_op_id AND l.employee_id = e.id AND l.superseded_at IS NULL AND l.request_id IS NULL
                     AND    l.movement_id IS NOT DISTINCT FROM c.source_movement_id
                     AND    l.prior_status IS NOT DISTINCT FROM c.prior_status AND l.prior_detachment_id IS NOT DISTINCT FROM c.prior_detachment_id
                     AND    l.applied_status IS NOT DISTINCT FROM c.new_status AND l.applied_detachment_id IS NOT DISTINCT FROM c.new_detachment_id))
               OR (c.source_op_id IS NULL AND NOT EXISTS (
                     SELECT 1 FROM public.licence_applied_ops l WHERE l.employee_id = e.id AND l.superseded_at IS NULL)))
          AND EXISTS (
                SELECT 1 FROM public.guard_movement_reports sm
                WHERE  sm.id = c.source_movement_id AND sm.guard_id = e.id AND sm.movement_type = c.new_status
                AND    sm.applied_to_status AND sm.review_status NOT IN ('cancelled', 'withdrawn') AND sm.duplicate_of IS NULL
                AND    sm.effective_date <= m.start_date)
          AND NOT EXISTS (
                SELECT 1 FROM public.licence_status_source_tombstones t WHERE t.movement_id = c.source_movement_id AND t.tomb_seq > c.change_id))
         -- an unnoted change (HR, reseed, a bare edit, a bulk undo): nothing can withdraw it but a later change, which overwrites c; the guard has no live ledger row
         OR (c.source_kind = 'unnoted'
          AND NOT EXISTS (SELECT 1 FROM public.licence_applied_ops l WHERE l.employee_id = e.id AND l.superseded_at IS NULL)
          AND c.changed_on <= m.start_date)
        )
    -- nothing newer owns the status
    AND    public.licence_dayoff_owns_status(p_request_id, p_employee_id, COALESCE(p_undo, false))
  );
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5b. R4-B1 / R4-B2: gm_commit_transition ties an applying employee patch to the movement (body of 20270115100300 (#2852) plus step 1b; signature, SET clauses, grants unchanged)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
  v_reverting  boolean := false;
  v_lreason    text;
  v_lstate     text;
  v_ldate      date;
  v_lres       text;
  v_lover      boolean := false;
  v_fstatus    text;
  v_fdet       uuid;
  v_mguard     uuid;
  v_mtype      text;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- R4-B2: a linked back-to-duty walk-back the caller may not write must fail the WHOLE call, before the parent is written --------
  -- "gmv: rbtd update needs deployment edit" filters a back-to-duty row out of an admin-tier caller's UPDATE when they lack the Deployment edit
  -- right; step 3 below reads that 0-row result as linked = 'not_found' and returns 'committed', leaving the parent order cancelled while the
  -- request still points at it. So: a linked row that exists as a back-to-duty request in the state step 3 would update, and a caller the policy
  -- will refuse -> raise 42501 here (nothing written, the transaction rolls back). A link that really does not exist stays 'not_found'.
  IF v_linked IS NOT NULL AND public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;
  -- ---- R11-B1: the refusal does not depend on the caller-supplied link --------------------------------------------------------------
  -- The app looks the link up before calling, and the editor links the completed request to the order (resulting_movement_id) only after filing it, so a caller can send
  -- linked = null, or a wrong id, while a request in the database already points at the order. For an admin-tier caller without Deployment edit the database decides:
  -- on a transition that undoes the order (target cancelled / pending / withdrawn: every reverting edge ends in one of them) or that carries a linked walk-back, a
  -- back_to_duty request pointing at this order that is not the supplied linked id (any, when none is supplied) raises 42501 (nothing written). Plain read, no lock.
  IF public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND (v_linked IS NOT NULL OR p->'update'->>'review_status' IN ('cancelled', 'pending', 'withdrawn'))
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.resulting_movement_id = v_id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty'
                    AND r.id IS DISTINCT FROM v_lid) THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
    -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
    -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
    v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
    v_to := p->'update'->>'review_status';
    -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
    -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
    v_reverting := COALESCE((v_from, v_to) IN (
      ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
      ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
      ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
    v_unassign := v_unassign AND v_reverting;
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
      CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
      CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
    IF v_conf IS NOT NULL THEN
      IF NOT v_unassign THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
    END IF;

    -- ---- 0c. expired-licence duty block (plan 2026-11-17). The FINAL tuple is known here (after the closed-store handling), nothing is written yet.
    -- A reverting edge is a reversal: the issuer checks the provenance ledger (never this movement row, which an admin can write) and, with no
    -- provenance, lets a Deployment editor complete it with a reason. Any other edge that posts the guard is judged like a fresh filing.
    v_lreason := btrim(v_emp->>'licence_override_reason');
    v_fstatus := CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END;
    v_fdet    := CASE WHEN v_unassigned IS NOT NULL THEN NULL
                      WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END;
    IF v_reverting THEN
      v_lres := public.licence_grant_reversal(v_id, NULL, (v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      IF v_lres = 'refused' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
      v_lover := v_lres = 'override';
    ELSIF public.licence_is_posting(v_cur_status, v_cur_det, v_fstatus, v_fdet, false) THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
      IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
        v_lres := public.licence_grant_override((v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      END IF;
      IF v_lstate IN ('expired', 'missing') THEN
        IF v_lres = 'override' THEN
          v_lover := true;
        ELSIF public.licence_posting_mode() = 'enforce' THEN
          SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
        END IF;
      END IF;
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 1b. (R4-B1 / R4-B2, #2834) an APPLYING transition writes only the movement's OWN guard, and only the status its type sets -------------
  -- The employee patch is prepared by the caller from a read of the movement; the movement UPDATE above locked the row, and neither guard_id nor movement_type
  -- is updatable, so what is read here is what the patch must match. A movement re-assigned to another guard, or re-typed, since the patch was prepared is refused (22023,
  -- everything above rolls back). The type -> status map is statusForMovement (lib/movements/status-transitions.ts) and _movement_target_status (owner-only, so inlined here):
  -- assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> no status (a patch with a status is refused), every other type is its own status.
  -- Reverting edges (pending / needs_review cannot be among them) carry a saved prior_status, never the type's: they are not judged here.
  IF v_emp IS NOT NULL AND v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed') THEN
    SELECT r.guard_id, r.movement_type INTO v_mguard, v_mtype FROM public.guard_movement_reports r WHERE r.id = v_id;
    IF v_mguard IS DISTINCT FROM (v_emp->>'id')::uuid THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee patch is for another guard than the movement''s' USING ERRCODE = '22023';
    END IF;
    IF v_emp ? 'status' AND (v_emp->>'status') IS DISTINCT FROM (CASE v_mtype
         WHEN 'request_back_to_duty' THEN NULL
         WHEN 'assignment_order'     THEN 'on_duty'
         WHEN 'on_duty_borrowed'     THEN 'borrowed'
         ELSE v_mtype END) THEN   -- parenthesised: the plpgsql IF scanner would otherwise end the condition at the first THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee status is not the one this movement type sets' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  IF v_emp IS NOT NULL THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    IF NOT v_reverting THEN
      PERFORM public.licence_note_applied_op(v_id, NULL, (v_emp->>'id')::uuid);   -- provenance ledger: which operation made the change
    END IF;
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      -- R10-B1: the precheck above reads the linked row unlocked, so an editor can move it to back_to_duty after that check. For a caller the
      -- policy refuses (admin tier without Deployment edit), a 0-row result for a row that still exists as a back-to-duty request is that refusal,
      -- not a missing link: raise (rolls the parent back). A plain read, no lock (an RLS-filtered FOR UPDATE would skip the row).
      IF public.is_admin_tier() AND NOT public.can_edit_deployment_section() AND EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty') THEN
        RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
      END IF;
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role',
          CASE WHEN v_lover AND v_reverting THEN concat_ws(' ', v_audit->>'reason', 'Licence override: ' || v_lreason) ELSE v_audit->>'reason' END);
  IF v_lover AND NOT v_reverting THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lreason, licence_override_by = auth.uid(), licence_override_at = now() WHERE id = v_id;   -- display only (D7)
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid, v_audit->>'actor_role', 'Licence override: ' || v_lreason);
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO service_role, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. grants and comments (the owner-only functions: no EXECUTE for anyone; trigger functions are not callable anyway)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.licence_movement_apply_witness_mark() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_status_source_tombstone() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_status_change_mark() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_request_postings_pin_status_change() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_record_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_movement_apply_witness_mark() IS 'AFTER trigger function on guard_movement_reports (#2648, K3): records that a swap / consecutive day-off movement was applied in this top-level transaction (insert applied, or an update to applied). SECURITY DEFINER: the callers cannot write the owner-only table.';
COMMENT ON FUNCTION public.licence_status_source_tombstone() IS 'AFTER trigger function on guard_movement_reports (#2648, K3): a day-off movement that is withdrawn, cancelled, un-applied, duplicated, moved to another guard, re-typed, re-dated, rekeyed or deleted gets a tombstone keyed by OLD.id (and NEW.id on a rekey); the record table is never touched, so a movement edit cannot wait on or deadlock with a status write.';
COMMENT ON FUNCTION public.licence_status_change_mark() IS 'AFTER UPDATE trigger function on employees (#2648, K3): upserts licence_status_changes for every real status / store change with the writer stamp (deployment_editor | system | untrusted, read through auth.uid(), either claim spelling) and the source (request | movement | unverified | unnoted). Fires before tr_employees_episode_lifecycle so the final row of an exit is the one recorded.';
COMMENT ON FUNCTION public.guard_request_postings_pin_status_change() IS 'BEFORE INSERT OR UPDATE trigger function on guard_request_postings (#2648, K3): sets status_change_id to the guard''s current licence_status_changes.change_id; any supplied value is ignored.';
COMMENT ON FUNCTION public.licence_dayoff_record_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K3): true when the status-change record the request''s posting pinned proves the return: written by a Deployment editor or the system, on_duty -> the request''s type with no store change, from a movement the owner witnessed (never withdrawn since) or an unnoted change with no live ledger row, dated on or before the request, and no newer request owns the status.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_status_record$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  v_role text;
  v_rel  text;
  r record;
  v_src text;
BEGIN
  FOREACH v_rel IN ARRAY ARRAY['licence_status_changes', 'licence_movement_apply_witness', 'licence_status_source_tombstones'] LOOP
    IF to_regclass('public.' || v_rel) IS NULL THEN
      v_bad := v_bad || v_rel || ' is missing; ';
      CONTINUE;
    END IF;
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = ('public.' || v_rel)::regclass) THEN v_bad := v_bad || v_rel || ' has no RLS; '; END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = ('public.' || v_rel)::regclass) <> 0 THEN v_bad := v_bad || v_rel || ' has a policy; '; END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_table_privilege(v_role, 'public.' || v_rel, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN v_bad := v_bad || v_role || ' holds a privilege on ' || v_rel || '; '; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = ('public.' || v_rel)::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on ' || v_rel || '; '; END IF;
    IF (SELECT c.relowner FROM pg_class c WHERE c.oid = ('public.' || v_rel)::regclass) <> v_me THEN v_bad := v_bad || v_rel || ' is not owned by the migration role; '; END IF;
  END LOOP;
  IF to_regclass('public.licence_status_change_seq') IS NULL THEN
    v_bad := v_bad || 'licence_status_change_seq is missing; ';
  ELSE
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_sequence_privilege(v_role, 'public.licence_status_change_seq', 'USAGE,SELECT,UPDATE') THEN v_bad := v_bad || v_role || ' holds a privilege on licence_status_change_seq; '; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.licence_status_change_seq'::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on licence_status_change_seq; '; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = 'public.licence_status_change_seq'::regclass
                     AND d.refobjid = 'public.licence_status_changes'::regclass AND d.deptype = 'a') THEN
      v_bad := v_bad || 'licence_status_change_seq is not OWNED BY licence_status_changes; ';
    END IF;
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgname IN (
        'licence_movement_apply_witness_ins', 'licence_movement_apply_witness_upd', 'licence_status_source_tombstone_upd', 'licence_status_source_tombstone_del',
        'licence_status_change_mark', 'guard_request_postings_pin_status_change')) <> 6 THEN
    v_bad := v_bad || 'one of the six triggers is missing or not enabled; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.licence_movement_apply_witness'::regclass AND attname = 'ineligible' AND NOT attisdropped) THEN v_bad := v_bad || 'the witness ineligible column is missing; '; END IF;
  IF to_regclass('public.licence_movement_apply_witness_guard_txid_idx') IS NULL THEN v_bad := v_bad || 'the witness lookup index is missing; '; END IF;
  IF NOT ('licence_status_change_mark' COLLATE "C" < 'tr_employees_episode_lifecycle' COLLATE "C") THEN v_bad := v_bad || 'trigger name order; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_request_postings'::regclass AND attname = 'status_change_id' AND NOT attisdropped) THEN
    v_bad := v_bad || 'guard_request_postings.status_change_id is missing; ';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('licence_movement_apply_witness_mark', 'licence_status_source_tombstone', 'licence_status_change_mark',
                                'guard_request_postings_pin_status_change', 'licence_dayoff_record_proof') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon, authenticated or service_role; ';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('licence_movement_apply_witness_mark', 'licence_status_source_tombstone',
        'licence_status_change_mark', 'guard_request_postings_pin_status_change', 'licence_dayoff_record_proof')) <> 5 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_record_proof';
  IF v_src NOT LIKE '%licence_status_changes%' OR v_src NOT LIKE '%licence_status_source_tombstones%' OR v_src NOT LIKE '%licence_dayoff_owns_status%' OR v_src NOT LIKE '%status_change_id%' THEN
    v_bad := v_bad || 'licence_dayoff_record_proof is not the new body; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_return_status_record postcondition failed: %', v_bad;
  END IF;
END
$post_dayoff_status_record$;
