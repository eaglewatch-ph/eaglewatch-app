// scripts/sql-arms/20270118130000-dtr-lock-order.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// #2968 PR 1a (supabase/migrations/20270118130000_dtr_lock_order_history_scope.sql): the CROSS-SESSION proof of the lock order and the SQL proof of the backfills. One session cannot show a deadlock or WHAT a writer waits on.
// THE WORLD is a mini-schema (dtr_entries, guard_soundoffs, dar_entries, the history tables, the tables merge_detachment moves, stubs of the helpers the functions call) plus the REAL dar_claim_lock /
// dar_claim_lock_key of 20270116210000 and the REAL dtr_record_source_conflict of 20260914170100. The functions under test are the migration's REAL rederive_dtr_cell, resolve_dtr_conflict,
// dar_apply_entry_to_dtr, snapshot_dtr_confirmation, sa_coverup_reviews_guard_worked_cell, merge_detachment and the backfill statements (sliced by marker). Stand-ins, named so a reader knows what is NOT the production body:
//   * dtr_entries_hand_insert_lock_trg: takes the guard-day lock before every cell INSERT (what #2923's dar__hand_cell_lock does for every insert incl. ON CONFLICT);
//   * apply_soundoff_to_dtr: INSERT ... ON CONFLICT DO NOTHING of the cell (the production body is larger; its lock shape, guard-day lock then cell, is the trigger above);
//   * the sound-off soft-delete trigger: AFTER UPDATE OF deleted_at calls rederive_dtr_cell (production: rederive_dtr_from_soundoff_change);
//   * the DAR writer is a real UPDATE of the dar_entries line (times added, claim unchanged): an AFTER UPDATE trigger runs the REAL dar_apply_entry_to_dtr (production: upsert_dtr_from_dar_trg), with its
//     helpers stubbed. prescribed_hours_for_shift is also the test GATE: it takes the shared advisory lock 999, so a session holding 999 exclusively stalls the apply right after its source-conflict UPDATE
//     and before its upsert, the spot where production timing can stop it;
//   * merge_detachment's other tables are bare (id, detachment_id) stubs; one of them carries a BEFORE UPDATE trigger on the same gate 999, which stalls the merge at a chosen point: duty_extensions
//     (updated right after the cell move and the stamp UPDATEs: the fix has done both) or augmentation_reports (updated after the stamp UPDATEs and before the cell move: the pre-fix order, built by
//     moving the stamp block back, has done only the stamps).
// Real sessions (dblink): h (the holder: the cell row, or the gate), w1, w2, m (the merge), u (the concurrent writer). Every wait is "until blocked" and bounded; a race that did not happen fails the arm.
//   b2 (Rev 6)  h holds A's cell FOR UPDATE; w1 soft-deletes A's end sound-off (rederive) and queues on the row; w2 (B adds times, claim unchanged: the real apply) arrives second; h commits.
//               FIXED: w1 holds the guard-day lock before it queues, so w2 is shown waiting on an ADVISORY lock; both commit, no 40P01, the cell ends at B.
//               CONTROL (the pre-1a body, 20261008190000): w1 gets the row first and DELETEs, its replay wants the guard-day lock held by w2, which waits for the row: one session dies 40P01.
//   b1 (R1-B1)  h holds the gate; w2 is the same claim-unchanged DAR save: it records the source conflict (holds the cell row) and stalls at the gate; w1 soft-deletes a sound-off (rederive).
//               FIXED: the apply took the guard-day lock FIRST, so w1 waits on it (advisory) and both commit.   CONTROL (the pre-fix apply, 20270101140000): w1 holds the lock and waits for the cell row,
//               w2 asks for the lock in its upsert: one session dies 40P01.
//   b6 (R1-B6)  h holds the gate; m = merge_detachment, u = the review upsert (setCoverupReview). FIXED: the merge holds the cell first, u waits on the cell; both commit. CONTROL (stamps before cells): u
//               holds the cell FOR SHARE and waits for the review row the merge holds, the merge wants the cell: 40P01.
//   b5 (R1-B5)  h holds the gate; m = merge_detachment, u = a confirmation. FIXED: u waits for the merge's cell lock and stamps dst. CONTROL: u confirms between the stamp UPDATEs and the cell move: the new
//               audit row names the deleted source site.
//   backfill    the migration's locked DO block (sliced whole) against pre-migration rows. OWNER DECISION 12-04 (R3-B1, R3-B2, R3-B3, R3-F1): legacy history gets NO inferred site FOR READ ACCESS: every pre-existing review stays NULL,
//               the audit stamp the policy reads (recorded_detachment_id) is set only for a 'confirmed' row naming an existing site and stays NULL for every 'unconfirmed' and every deleted-site row. R4-B1: the DISPLAYED
//               dtr_confirmation_audit.detachment_id (admin audit log page + CSV) is never changed on any row. Controls: the statements of every earlier round (BACKFILL_OLD: before round 1; BACKFILL_R1: round 1;
//               BACKFILL_R2: round 2; BACKFILL_R3: round 3, the head R4-B1 was found on: it NULLed detachment_id) each leak or erase, so the arm really tests the removal.
//   rollback (R7-B1) the migration's ROLLBACK block: the pre-1a bodies it restores go in (rederive, resolve, apply, snapshot, review trigger), merge_detachment STAYS (the 1a body); a real merge S -> T on a review and a confirmation stamped at S
//               re-points both stamps and the displayed audit site to T; the re-apply (the real section 0 check, the restated functions, the locked block) keeps them at T. CONTROL: with the pre-1a merge restored the stamps are stranded on S.
//   b7 (R2-B5)  m runs the migration's locked DO block (lock + column add + audit nulling + snapshot swap, sliced whole) in an open transaction and holds the dtr_entries lock; u = a cell UPDATE (a move that clears a confirmation) must WAIT until m commits.
//   b3 (Rev 5)  w1 rebuilds the cell and stays in its transaction (holds the guard-day lock and the cell); w2 is the DMC resolver resolve_dtr_conflict('use_soundoff').
//               FIXED: w2 is shown waiting on the guard-day ADVISORY lock, before it touches the cell; no 40P01.   CONTROL (pre-1a body): w2 waits on the cell ROW.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270118130000_dtr_lock_order_history_scope.sql'
const OLD = 'supabase/migrations/20261008190000_dar_source_of_truth.sql'
const MIG_CLAIMS = 'supabase/migrations/20270116210000_dar_payroll_claims.sql'
const OLD_APPLY_FILE = 'supabase/migrations/20270101140000_dtr_hours_overflow_clamp.sql'
const MIG_CONFLICTS = 'supabase/migrations/20260914170100_dtr_source_conflicts_and_schedule_flag.sql'
const REDERIVE_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(', '$function$;')
const RESOLVE_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(', '$function$;')
const REDERIVE_OLD = slice(OLD, 'CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(', '$function$;')
const RESOLVE_OLD = slice(OLD, 'CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(', '$function$;')
const APPLY_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(', '$function$;')
const APPLY_OLD = slice(OLD_APPLY_FILE, 'CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(', '$function$;')
const RECORD = slice(MIG_CONFLICTS, 'CREATE OR REPLACE FUNCTION public.dtr_record_source_conflict(', '$$;')
const SNAPSHOT = slice(MIG, 'CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation()', 'LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;')
const REVIEWTRG = slice(MIG, 'CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_guard_worked_cell()', '$function$;')
const MERGE_NEW = slice(MIG, 'create or replace function public.merge_detachment(', '$function$;')
const SNAPSHOT_OLD = slice('supabase/migrations/20260506100000_dtr_confirmation_audit.sql', 'CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation()', 'LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;')
const REVIEWTRG_OLD = slice('supabase/migrations/20270117100700_dayoff_replaces_cell_scope.sql', 'CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_guard_worked_cell()', '$function$;')
const MERGE_PRE1A = slice('supabase/migrations/20270117100600_merge_detachment_repoints_notifications.sql', 'create or replace function public.merge_detachment(', '$function$;')
const PRECHECK = slice(MIG, 'do $pre$', '$pre$;')
const LOCK_STMT = slice(MIG, 'DO $backfill$', '$backfill$;')
const BACKFILL = LOCK_STMT
// the best-effort helper of rounds 0-2 (removed by the owner decision of 12-04): kept here, verbatim, only to build the controls
const HELPER = `CREATE OR REPLACE FUNCTION public.dtr__history_site_for(p_guard uuid, p_date date, p_current uuid, p_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path TO ''
AS $function$
DECLARE
  v_site  uuid;
  v_found boolean;
BEGIN
  SELECT true, c.detachment_id INTO v_found, v_site
    FROM public.dtr_source_conflicts c
   WHERE c.guard_id = p_guard AND c.work_date = p_date AND c.resolution = 'overwritten' AND c.created_at > p_at
   ORDER BY c.created_at ASC, c.id ASC
   LIMIT 1;
  IF v_found THEN RETURN v_site; END IF;
  RETURN p_current;
END;
$function$;
REVOKE ALL ON FUNCTION public.dtr__history_site_for(uuid, date, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;`
const LOCKS = slice(MIG_CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock_key(', '$fn$;') + '\n' + slice(MIG_CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock(', '$fn$;')

// the merge with the stamps BEFORE the cells (the pre-fix order): the stamp block cut out and put back right after the src row lock
const STAMP_FROM = '  -- #2968: the history stamps follow the cells to dst'
const STAMP_TO = 'UPDATE dtr_confirmation_audit SET detachment_id = dst WHERE detachment_id = src;\n'
const SRC_LOCK = 'PERFORM 1 FROM detachments WHERE id = src FOR UPDATE;\n'
const stampA = MERGE_NEW.indexOf(STAMP_FROM)
const stampB = MERGE_NEW.indexOf(STAMP_TO, stampA) + STAMP_TO.length
const lockAt = MERGE_NEW.indexOf(SRC_LOCK) + SRC_LOCK.length
if (stampA < 0 || stampB <= stampA || lockAt < SRC_LOCK.length || lockAt > stampA) throw new Error('merge_detachment: the stamp block or the src lock moved: the control cannot be built')
const MERGE_STAMPS_FIRST = MERGE_NEW.slice(0, lockAt) + MERGE_NEW.slice(stampA, stampB) + MERGE_NEW.slice(lockAt, stampA) + MERGE_NEW.slice(stampB)
// the pre-fix backfill statements (head 0cca9096c): the review stamp defaults to the cell's site, a NULL stamp is re-stamped with it, an 'unconfirmed' row is left alone
const BACKFILL_OLD = HELPER + `
UPDATE public.sa_coverup_reviews r SET recorded_detachment_id = public.dtr__history_site_for(p.guard_id, p.work_date, p.detachment_id, r.noted_at)
  FROM public.dtr_entries p WHERE p.id = r.dtr_entry_id AND r.recorded_detachment_id IS NULL;
UPDATE public.dtr_confirmation_audit a SET detachment_id = public.dtr__history_site_for(p.guard_id, p.work_date, p.detachment_id, a.audited_at)
  FROM public.dtr_entries p WHERE p.id = a.dtr_entry_id
   AND ((a.detachment_id IS NULL AND p.detachment_id IS NOT NULL) OR (a.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id)));`
// the round-1 backfill statements (head e4ee5f8e8): a review stamped on absence of evidence, an unconfirmed row paired with <= and left alone without a match, a deleted-site stamp rewritten by the best-effort helper
const BACKFILL_R1 = HELPER + `
UPDATE public.sa_coverup_reviews r
   SET recorded_detachment_id = CASE WHEN p.detachment_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.dtr_source_conflicts c WHERE c.guard_id = p.guard_id AND c.work_date = p.work_date AND c.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.guard_soundoffs g WHERE g.guard_id = p.guard_id AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p.work_date
                           AND g.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.dar_entries e WHERE e.guard_id = p.guard_id AND e.work_date = p.work_date AND e.detachment_id IS DISTINCT FROM p.detachment_id)
      THEN p.detachment_id END
  FROM public.dtr_entries p
 WHERE p.id = r.dtr_entry_id AND r.recorded_detachment_id IS NULL;
UPDATE public.dtr_confirmation_audit u
   SET detachment_id = c.detachment_id
  FROM (SELECT DISTINCT ON (u2.id) u2.id AS uid, c2.detachment_id
          FROM public.dtr_confirmation_audit u2
          JOIN public.dtr_confirmation_audit c2 ON c2.dtr_entry_id = u2.dtr_entry_id AND c2.action = 'confirmed' AND c2.audited_at <= u2.audited_at
         WHERE u2.action = 'unconfirmed'
         ORDER BY u2.id, c2.audited_at DESC, c2.id DESC) c
 WHERE u.id = c.uid AND u.detachment_id IS DISTINCT FROM c.detachment_id;
UPDATE public.dtr_confirmation_audit a
   SET detachment_id = public.dtr__history_site_for(p.guard_id, p.work_date, p.detachment_id, a.audited_at)
  FROM public.dtr_entries p
 WHERE p.id = a.dtr_entry_id
   AND a.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id);`
// the round-2 backfill statements (head db593f7fc, the head R3-B1..B3 / F1 were found on): a review stamped from cell updated_at <= noted_at, an unconfirmed row paired with the latest strictly earlier confirmation
// (closed or not), a deleted-site 'confirmed' stamp handed to the cell's site on updated_at <= audited_at
const BACKFILL_R2 = HELPER + `
UPDATE public.sa_coverup_reviews r
   SET recorded_detachment_id = CASE WHEN p.detachment_id IS NOT NULL
        AND p.updated_at <= r.noted_at
        AND NOT EXISTS (SELECT 1 FROM public.dtr_source_conflicts c WHERE c.guard_id = p.guard_id AND c.work_date = p.work_date AND c.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.guard_soundoffs g WHERE g.guard_id = p.guard_id AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p.work_date
                           AND g.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.dar_entries e WHERE e.guard_id = p.guard_id AND e.work_date = p.work_date AND e.detachment_id IS DISTINCT FROM p.detachment_id)
      THEN p.detachment_id END
  FROM public.dtr_entries p
 WHERE p.id = r.dtr_entry_id AND r.recorded_detachment_id IS NULL;
UPDATE public.dtr_confirmation_audit u
   SET detachment_id = c.detachment_id
  FROM (SELECT u2.id AS uid,
               (SELECT c2.detachment_id FROM public.dtr_confirmation_audit c2
                 WHERE c2.dtr_entry_id = u2.dtr_entry_id AND c2.action = 'confirmed' AND c2.audited_at < u2.audited_at
                 ORDER BY c2.audited_at DESC, c2.id DESC LIMIT 1) AS detachment_id
          FROM public.dtr_confirmation_audit u2
         WHERE u2.action = 'unconfirmed') c
 WHERE u.id = c.uid AND u.detachment_id IS DISTINCT FROM c.detachment_id;
UPDATE public.dtr_confirmation_audit a
   SET detachment_id = CASE WHEN a.action = 'confirmed' AND p.detachment_id IS NOT NULL
        AND p.updated_at <= a.audited_at
        AND NOT EXISTS (SELECT 1 FROM public.dtr_source_conflicts c WHERE c.guard_id = p.guard_id AND c.work_date = p.work_date AND c.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.guard_soundoffs g WHERE g.guard_id = p.guard_id AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p.work_date
                           AND g.detachment_id IS DISTINCT FROM p.detachment_id)
        AND NOT EXISTS (SELECT 1 FROM public.dar_entries e WHERE e.guard_id = p.guard_id AND e.work_date = p.work_date AND e.detachment_id IS DISTINCT FROM p.detachment_id)
      THEN p.detachment_id END
  FROM public.dtr_entries p
 WHERE p.id = a.dtr_entry_id
   AND a.detachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id);`
// the round-3 backfill statement (head 717cae5a1, the head R4-B1 was found on): the displayed audit site NULLed on every 'unconfirmed' row and every deleted-site row
const BACKFILL_R3 = `
UPDATE public.dtr_confirmation_audit a
   SET detachment_id = NULL
 WHERE a.detachment_id IS NOT NULL
   AND (a.action <> 'confirmed' OR NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id));`

// a payload that does not carry the fix is the control: prove the real file carries it and the old one does not, so neither arm can be vacuous
if (!/PERFORM public\.dar_claim_lock\(p_guard_id, p_work_date\);/.test(REDERIVE_NEW) || !/PERFORM public\.dar_claim_lock\(p_guard_id, p_work_date\);/.test(RESOLVE_NEW)) throw new Error('the migration no longer takes the guard-day lock in both functions')
if (/dar_claim_lock/.test(REDERIVE_OLD) || /dar_claim_lock/.test(RESOLVE_OLD) || /dar_claim_lock/.test(APPLY_OLD)) throw new Error('the pre-1a bodies already take the guard-day lock: the controls are void')
if (!/PERFORM public\.dar_claim_lock\(d\.guard_id, d\.work_date\);[\s\S]*SELECT \* INTO v_prior/.test(APPLY_NEW)) throw new Error('the migration apply no longer takes the guard-day lock before it reads the prior cell')
if (MERGE_STAMPS_FIRST === MERGE_NEW) throw new Error('the merge control is the same text as the fix')
// the owner decision: the real block infers nothing (no review UPDATE, no helper, no pairing, no evidence rule) and still nulls the audit stamps; the round-2 control carries every one of those rules
if (/UPDATE public\.sa_coverup_reviews|dtr__history_site_for|updated_at <=|audited_at <|EXISTS \(SELECT 1 FROM public\.(dtr_source_conflicts|guard_soundoffs|dar_entries)/.test(BACKFILL)) throw new Error('the migration block infers a site again: the owner decision of 12-04 is void')
if (!/SET recorded_detachment_id = a\.detachment_id/.test(BACKFILL) || !/a\.action = 'confirmed'/.test(BACKFILL) || !/snapshot_dtr_confirmation/.test(BACKFILL)) throw new Error('the migration block no longer stamps the audit read column and swaps the snapshot body')
// R4-B1: no statement of the block may write the displayed audit column
if (/SET\s+detachment_id\s*=/.test(BACKFILL)) throw new Error('the migration block writes dtr_confirmation_audit.detachment_id again: the admin audit log would lose data (R4-B1)')
if (!/updated_at <= r\.noted_at/.test(BACKFILL_R2) || /updated_at <= r\.noted_at/.test(BACKFILL_R1)) throw new Error('the round-2 control does not carry the round-2 evidence rule, or the round-1 control does')

// the rollback keeps merge_detachment, so a re-apply meets the 1a body: its md5 must be the one the section 0 check accepts (else the roll-forward is refused: "nothing changed")
const MERGE_BODY = MERGE_NEW.slice(MERGE_NEW.indexOf('$function$') + '$function$'.length, MERGE_NEW.lastIndexOf('$function$'))
const MERGE_MD5 = createHash('md5').update(MERGE_BODY).digest('hex')
if (!PRECHECK.includes(`'${MERGE_MD5}'`)) throw new Error(`section 0 does not accept the md5 of the migration's own merge_detachment (${MERGE_MD5}): a re-apply after the rollback would be refused`)
// the rollback no longer restores the pre-1a merge (it would strand the stamps on the deleted site); the pre-1a body here only builds the control
if (/recorded_detachment_id/.test(MERGE_PRE1A) || !/recorded_detachment_id/.test(MERGE_NEW)) throw new Error('the pre-1a merge already re-points the stamps, or the migration merge does not: the rollback arm is void')

const G = '2a2a2a2a-0000-4000-8000-000000000001'
const A = '2a2a2a2a-0000-4000-8000-0000000000a1'
const B = '2a2a2a2a-0000-4000-8000-0000000000b1'
const LINE = '2a2a2a2a-0000-4000-8000-0000000000e1'
const ACTOR = '2a2a2a2a-0000-4000-8000-0000000000c1'
const D = '2031-03-10'
const S = '2a2a2a2a-0000-4000-8000-0000000000f1' // the merged-away site
const T = '2a2a2a2a-0000-4000-8000-0000000000f2' // the surviving site
const CELL = '2a2a2a2a-0000-4000-8000-0000000000d1'
const DEL = '2a2a2a2a-0000-4000-8000-0000000000f9' // a site that no longer exists
const cid = (n) => `2a2a2a2a-0000-4000-8000-0000000c${String(n).padStart(4, '0')}`
const aid = (n) => `2a2a2a2a-0000-4000-8000-0000000a${String(n).padStart(4, '0')}`
const gid = (n) => `2a2a2a2a-0000-4000-8000-0000000d${String(n).padStart(4, '0')}`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, store_id uuid, status text, source text NOT NULL DEFAULT 'soundoff',
  manually_edited_at timestamptz, time_in timestamptz, time_out timestamptz, shift text, hours_worked numeric, hours_rendered numeric, is_extension boolean, is_undertime boolean, time_from_schedule boolean,
  confirmed_by uuid, confirmed_at timestamptz, source_conflict_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (guard_id, work_date));
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, detachment_id uuid, shift text, type text NOT NULL,
  submitted_at timestamptz NOT NULL, hours_rendered numeric, deleted_at timestamptz);
CREATE TABLE public.dar_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date NOT NULL, detachment_id uuid NOT NULL, status_code text NOT NULL, draft_or_submitted text NOT NULL DEFAULT 'submitted',
  shift text, time_in timestamptz, time_out timestamptz, time_from_schedule boolean NOT NULL DEFAULT false, updated_by_user_id uuid);
CREATE TABLE public.dtr_source_conflicts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, detachment_id uuid, from_source text, to_source text, resolution text, was_manually_edited boolean,
  prior_time_in timestamptz, prior_time_out timestamptz, prior_hours_worked numeric, prior_status text, prior_updated_at timestamptz, new_time_in timestamptz, new_time_out timestamptz, new_hours_worked numeric, new_status text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean, dtr_status text, propagates_to_dtr boolean);
INSERT INTO public.dar_status_codes VALUES ('present', true, 'present', true);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text);
CREATE TABLE public.dtr_confirmation_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dtr_entry_id uuid NOT NULL REFERENCES public.dtr_entries(id) ON DELETE CASCADE, detachment_id uuid, recorded_detachment_id uuid, work_date date,
  action text NOT NULL, actor_id uuid, audited_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.sa_coverup_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dtr_entry_id uuid NOT NULL UNIQUE REFERENCES public.dtr_entries(id) ON DELETE CASCADE, recorded_detachment_id uuid,
  reviewed_scope text, notes text, noted_at timestamptz NOT NULL DEFAULT now());
-- the tables merge_detachment moves: bare (id, detachment_id) stubs
DO $d$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['augmentation_reports', 'duty_extensions', 'guard_movement_reports', 'guard_slot_history', 'idof_entries', 'sa_inspections_det', 'sa_other_activities', 'employees', 'stores',
                           'temp_out_guards', 'undertime_reports', 'unmanned_post_reviews'] LOOP
    EXECUTE format('CREATE TABLE public.%I (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid)', t);
  END LOOP;
END $d$;
CREATE TABLE public.branch_guard_slots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, slot_number int);
CREATE TABLE public.detachment_supervisors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, employee_id uuid);
CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), related_detachment_id uuid);
-- the gate: a session holding pg_advisory_xact_lock(999) stalls whoever takes the shared lock below
CREATE FUNCTION public.gate_shared() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(999); RETURN NEW; END $$;
-- stubs of the helpers the functions call (none of them is what is under test)
CREATE FUNCTION public.dar_owns_hours(p_det uuid, p_date date) RETURNS boolean LANGUAGE sql AS $$ SELECT p_det = '${B}'::uuid $$;
CREATE FUNCTION public.dar_code_propagates_to_dtr(p_code text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.soundoff_work_date(p_guard uuid, p_type text, p_at timestamptz) RETURNS date LANGUAGE sql AS $$ SELECT (p_at AT TIME ZONE 'Asia/Manila')::date $$;
CREATE FUNCTION public.soundoff_sessions_for(p_dets uuid[], p_from date, p_to date)
  RETURNS TABLE (guard_id uuid, start_at timestamptz, end_at timestamptz, is_day_off boolean, hours_rendered numeric) LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::timestamptz, NULL::timestamptz, false, NULL::numeric WHERE false $$;
CREATE FUNCTION public.prescribed_hours_for_shift(p_det uuid, p_date date, p_shift text) RETURNS numeric LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(999); RETURN 8; END $$;
CREATE FUNCTION public.duty_end_for_shift(p_det uuid, p_date date, p_shift text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(p_hours numeric, p_prescribed numeric, p_in timestamptz, p_out timestamptz, p_end timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
${LOCKS}
${RECORD}
-- stand-in apply_soundoff_to_dtr: the replay's cell INSERT
CREATE FUNCTION public.apply_soundoff_to_dtr(p_guard uuid, p_store uuid, p_det uuid, p_shift text, p_type text, p_at timestamptz, p_hours numeric) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status, source) VALUES (p_guard, public.soundoff_work_date(p_guard, p_type, p_at), p_det, 'present', 'soundoff') ON CONFLICT (guard_id, work_date) DO NOTHING $$;
-- stand-in for dar__hand_cell_lock: the guard-day lock before EVERY cell INSERT (incl. ON CONFLICT)
CREATE FUNCTION public.dtr_entries_insert_lock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.dar_claim_lock(NEW.guard_id, NEW.work_date); RETURN NEW; END $$;
CREATE TRIGGER dtr_entries_hand_insert_lock_trg BEFORE INSERT ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.dtr_entries_insert_lock();
-- stand-in for rederive_dtr_from_soundoff_change
CREATE FUNCTION public.soundoff_soft_delete_rebuild() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  PERFORM public.rederive_dtr_cell(NEW.guard_id, public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at)); RETURN NEW; END $$;
CREATE TRIGGER guard_soundoffs_rebuild_trg AFTER UPDATE OF deleted_at ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.soundoff_soft_delete_rebuild();
-- stand-in for upsert_dtr_from_dar_trg (a line UPDATE, and so the resolver's nested apply): the REAL dar_apply_entry_to_dtr
CREATE FUNCTION public.dar_line_apply_standin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.dar_apply_entry_to_dtr(NEW); RETURN NEW; END $$;
CREATE TRIGGER dar_entries_apply_standin_trg AFTER UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.dar_line_apply_standin();
CREATE POLICY "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit FOR SELECT USING (true);
CREATE POLICY "sa_coverup_reviews_read" ON public.sa_coverup_reviews FOR SELECT USING (true);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- the dblink sessions
CREATE SCHEMA fx;
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);
CREATE TABLE fx.kind (step text PRIMARY KEY, kind text NOT NULL);
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('dbname=%s user=postgres password=throwaway application_name=dlo_%s options=-cstatement_timeout=40000', current_database(), p_label)); END $f$;
CREATE FUNCTION fx.send(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send to %', p_label; END IF; END $f$;
-- wait (bounded) until p_waiter is blocked by another backend; record whether it waits on an ADVISORY lock or on a ROW (tuple / transaction id)
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; k text;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'dlo_' || p_waiter AND w.wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'dlo_' || p_waiter AND l.locktype = 'advisory' AND NOT l.granted)
                  THEN 'advisory' ELSE 'row' END INTO k;
      INSERT INTO fx.kind VALUES (p_step, k); RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % was never blocked', p_waiter;
END $f$;
-- like wait_blocked, but a session that FINISHES instead of blocking is a valid outcome (kind 'done'): the control of b5 confirms before the merge holds the cell
CREATE FUNCTION fx.settle(p_waiter text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF dblink_is_busy(p_waiter) = 0 THEN INSERT INTO fx.kind VALUES (p_step, 'done'); RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'dlo_' || p_waiter AND w.wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN
      INSERT INTO fx.kind VALUES (p_step, 'row'); RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % neither finished nor blocked', p_waiter;
END $f$;
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text;
BEGIN
  FOR i IN 1..800 LOOP EXIT WHEN dblink_is_busy(p_label) = 0; PERFORM pg_sleep(0.05); END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); o := 'ok'; EXCEPTION WHEN OTHERS THEN o := SQLSTATE; d := SQLERRM; END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;
  INSERT INTO fx.out VALUES (p_step, o, d);
END $f$;
`

const setup = `
INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status, source) VALUES ('${G}', '${D}', '${A}', 'present', 'soundoff');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES
  ('${G}', '${A}', 'DS', 'start', '${D} 08:00+08'), ('${G}', '${A}', 'DS', 'end', '${D} 17:00+08');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code) VALUES ('${LINE}', '${G}', '${D}', '${B}', 'present');
`
const END_SO = `(SELECT id FROM public.guard_soundoffs WHERE guard_id = '${G}' AND type = 'end')`
const holdCell = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT * FROM dblink('h', $q$SELECT 1 FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${D}' FOR UPDATE$q$) AS t(x int);`
const gate = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT * FROM dblink('h', $q$SELECT pg_advisory_xact_lock(999)::text$q$) AS t(x text);`
const sendW1 = `SELECT fx.conn('w1'); SELECT fx.send('w1', $q$UPDATE public.guard_soundoffs SET deleted_at = now() WHERE id = ${END_SO}$q$); SELECT fx.wait_blocked('w1', 'w1');`
// the DAR writer: B's line adds times (claim unchanged): the REAL apply records the source conflict on A's cell (UPDATE of the cell row), then upserts the cell to B (INSERT trigger = guard-day lock)
const sendW2 = `SELECT fx.conn('w2'); SELECT fx.send('w2', $q$UPDATE public.dar_entries SET time_in = '${D} 08:00+08', time_out = '${D} 17:00+08' WHERE id = '${LINE}'$q$); SELECT fx.wait_blocked('w2', 'w2');`
const b2 = `${holdCell} ${sendW1} ${sendW2}
  SELECT dblink_exec('h', 'COMMIT');
  SELECT fx.finish('w1', 'w1'); SELECT fx.finish('w2', 'w2');`
// b1: the apply stops at the gate after its conflict UPDATE; the rebuild arrives then
const b1 = `${gate} ${sendW2} ${sendW1}
  SELECT dblink_exec('h', 'COMMIT');
  SELECT fx.finish('w1', 'w1'); SELECT fx.finish('w2', 'w2');`
// b3: w1 rebuilds the cell and stays in its transaction; w2 is the DMC resolver
const b3 = `SELECT fx.conn('w1'); SELECT dblink_exec('w1', 'BEGIN'); SELECT * FROM dblink('w1', $q$SELECT public.rederive_dtr_cell('${G}', DATE '${D}')::text$q$) AS t(r text);
  SELECT fx.conn('w2'); SELECT fx.send('w2', $q$SELECT public.resolve_dtr_conflict('${G}', DATE '${D}', '${B}', '${LINE}', 'use_soundoff', '${ACTOR}', '{}'::jsonb, NULL)$q$); SELECT fx.wait_blocked('w2', 'w2');
  SELECT dblink_exec('w1', 'COMMIT');
  SELECT fx.finish('w2', 'w2');`
// merge world: a cell at the source site with a review and a row for the gate
// (b5 has NO review row: the merge's own review UPDATE would take the cell FOR SHARE through the review trigger and so hold a confirmation off in either order)
const mergeSetup = (withReview) => `
INSERT INTO public.detachments (id, name) VALUES ('${S}', 'src'), ('${T}', 'dst');
INSERT INTO public.dtr_entries (id, guard_id, work_date, detachment_id, status, source) VALUES ('${CELL}', '${G}', '${D}', '${S}', 'present', 'soundoff');
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at) VALUES ('${G}', '${S}', 'DS', 'start', '${D} 08:00+08');
${withReview ? `INSERT INTO public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) VALUES ('${CELL}', '${S}');` : ''}
INSERT INTO public.augmentation_reports (detachment_id) VALUES ('${S}');
INSERT INTO public.duty_extensions (detachment_id) VALUES ('${S}');
`
// the real stamping triggers, created after the payload installed their functions
const mergeTriggers = (gateTable) => `
CREATE TRIGGER ${gateTable}_gate BEFORE UPDATE ON public.${gateTable} FOR EACH ROW EXECUTE FUNCTION public.gate_shared();
CREATE TRIGGER trg_snapshot_dtr_confirmation AFTER UPDATE OF confirmed_at ON public.dtr_entries FOR EACH ROW WHEN (OLD.confirmed_at IS DISTINCT FROM NEW.confirmed_at) EXECUTE FUNCTION public.snapshot_dtr_confirmation();
CREATE TRIGGER sa_coverup_reviews_guard_worked_cell BEFORE INSERT OR UPDATE ON public.sa_coverup_reviews FOR EACH ROW EXECUTE FUNCTION public.sa_coverup_reviews_guard_worked_cell();`
const sendM = `SELECT fx.conn('m'); SELECT fx.send('m', $q$SELECT public.merge_detachment('${S}', '${T}')$q$); SELECT fx.wait_blocked('m', 'm');`
// b6: the review upsert (setCoverupReview): its BEFORE INSERT trigger takes the cell FOR SHARE before the conflict arbitration waits on the review row
const b6 = (gateTable) => `${mergeTriggers(gateTable)} ${gate} ${sendM}
  SELECT fx.conn('u'); SELECT fx.send('u', $q$INSERT INTO public.sa_coverup_reviews (dtr_entry_id, notes) VALUES ('${CELL}', 'edited') ON CONFLICT (dtr_entry_id) DO UPDATE SET notes = EXCLUDED.notes$q$); SELECT fx.wait_blocked('u', 'u');
  SELECT dblink_exec('h', 'COMMIT');
  SELECT fx.finish('m', 'm'); SELECT fx.finish('u', 'u');`
// b5: a confirmation (the snapshot trigger inserts the audit row stamped with the cell's site at that moment)
const b5 = (gateTable) => `${mergeTriggers(gateTable)} ${gate} ${sendM}
  SELECT fx.conn('u'); SELECT fx.send('u', $q$UPDATE public.dtr_entries SET confirmed_at = now(), confirmed_by = '${ACTOR}' WHERE id = '${CELL}'$q$); SELECT fx.settle('u', 'u');
  SELECT dblink_exec('h', 'COMMIT');
  SELECT fx.finish('m', 'm'); SELECT fx.finish('u', 'u');`
// backfill world (pre-migration rows, written without the stamping triggers). Every cell is at B except cell 5 (no post). Reviews on cells 1..5, 10, 14; audit rows on cells 6..9, 11..13, 15, 16. After the real block:
//   EVERY review is NULL (no inference, owner decision 12-04) and every audit row is NULL except the 'confirmed' rows that name an existing site (kept: cell 6's A, cell 9's A, cell 12's A and B, cell 15's A and B).
//   1 another site's sound-off · 2 only B's own sound-off (round 2 stamped B) · 3 an overwritten conflict that left A · 4 a DAR line at A · 5 no post
//   6 confirmed at A, closed by an 'unconfirmed' row the old trigger stamped B · 7 a NULL stamp · 8 a deleted-site stamp, cell written after the row · 9 a stamp naming another existing site (A)
//   10 a review on a cell whose DAR line was rewritten from A to B after it · 11 an 'unconfirmed' row (stamped B) with no 'confirmed' row before it · 12 confirmed at A, then ONE transaction moves the cell to B and confirms there
//   13 a deleted-site stamp on a cell not written since (round 2 handed it to B)
//   Round 3: 14 (R3-B1 / R3-F1) a review last saved at 12:00 on a cell written at 11:00 (moved A -> B at 11:00; the later edit reset noted_at): round 2 stamps B, A's notes become B's · 15 (R3-B2) confirm at A 08:00, unconfirm at A 09:00,
//   then ONE transaction at 10:00 confirms at B and moves the cell back clearing it (that 'unconfirmed' row is stamped A by the old trigger and closes B's confirmation): kept as it is by round 2, NULL now · 16 (R3-B3) a deleted-site
//   confirmation whose cell moved in the SAME transaction (updated_at = audited_at = 10:00): round 2 accepts the equal timestamp as "the cell stayed" and hands it to B, NULL now
const bfSetup = `
INSERT INTO public.detachments (id, name) VALUES ('${A}', 'A'), ('${B}', 'B');
INSERT INTO public.dtr_entries (id, guard_id, work_date, detachment_id, status, source)
  SELECT ('2a2a2a2a-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid, ('2a2a2a2a-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid, '${D}', CASE WHEN n = 5 THEN NULL ELSE '${B}'::uuid END, 'present', 'dar'
    FROM generate_series(1, 16) n;
UPDATE public.dtr_entries SET updated_at = '2031-03-10 12:00+08' WHERE id = '${cid(8)}';
UPDATE public.dtr_entries SET updated_at = '2031-03-10 11:00+08' WHERE id IN ('${cid(10)}', '${cid(14)}');
UPDATE public.dtr_entries SET updated_at = '2031-03-10 10:00+08' WHERE id = '${cid(16)}';
INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, deleted_at) VALUES
  ('${gid(1)}', '${A}', 'DS', 'start', '${D} 08:00+08', now()), ('${gid(2)}', '${B}', 'DS', 'start', '${D} 08:00+08', NULL);
INSERT INTO public.dtr_source_conflicts (guard_id, work_date, detachment_id, from_source, to_source, resolution) VALUES ('${gid(3)}', '${D}', '${A}', 'soundoff', 'dar', 'overwritten');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code) VALUES ('2a2a2a2a-0000-4000-8000-0000000000e9', '${gid(4)}', '${D}', '${A}', 'present'),
  ('2a2a2a2a-0000-4000-8000-0000000000ea', '${gid(10)}', '${D}', '${B}', 'present');
INSERT INTO public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id, noted_at)
  SELECT ('2a2a2a2a-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid, NULL, '2031-03-10 09:00+08' FROM generate_series(1, 5) n;
INSERT INTO public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id, noted_at) VALUES ('${cid(10)}', NULL, '2031-03-10 09:00+08'),
  ('${cid(14)}', NULL, '2031-03-10 12:00+08');
INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, detachment_id, work_date, action, audited_at) VALUES
  ('${cid(6)}', '${A}', '${D}', 'confirmed', '2031-03-10 09:00+08'), ('${cid(6)}', '${B}', '${D}', 'unconfirmed', '2031-03-10 10:00+08'),
  ('${cid(7)}', NULL, '${D}', 'confirmed', '2031-03-10 09:00+08'), ('${cid(8)}', '${DEL}', '${D}', 'confirmed', '2031-03-10 09:00+08'), ('${cid(9)}', '${A}', '${D}', 'confirmed', '2031-03-10 09:00+08'),
  ('${cid(11)}', '${B}', '${D}', 'unconfirmed', '2031-03-10 10:00+08'), ('${cid(13)}', '${DEL}', '${D}', 'confirmed', '2031-03-10 09:00+08');
INSERT INTO public.dtr_confirmation_audit (id, dtr_entry_id, detachment_id, work_date, action, audited_at) VALUES
  ('${aid(1)}', '${cid(12)}', '${A}', '${D}', 'confirmed', '2031-03-10 09:00+08'), ('${aid(2)}', '${cid(12)}', '${B}', '${D}', 'unconfirmed', '2031-03-10 10:00+08'),
  ('${aid(3)}', '${cid(12)}', '${B}', '${D}', 'confirmed', '2031-03-10 10:00+08'),
  ('${aid(4)}', '${cid(15)}', '${A}', '${D}', 'confirmed', '2031-03-10 08:00+08'), ('${aid(5)}', '${cid(15)}', '${A}', '${D}', 'unconfirmed', '2031-03-10 09:00+08'),
  ('${aid(6)}', '${cid(15)}', '${B}', '${D}', 'confirmed', '2031-03-10 10:00+08'), ('${aid(7)}', '${cid(15)}', '${A}', '${D}', 'unconfirmed', '2031-03-10 10:00+08'),
  ('${aid(8)}', '${cid(16)}', '${DEL}', '${D}', 'confirmed', '2031-03-10 10:00+08');
`
const audit = (id) => `(SELECT detachment_id FROM public.dtr_confirmation_audit WHERE id = '${aid(id)}')`
const rv = (n) => `(SELECT recorded_detachment_id FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${cid(n)}')`
const au = (n, act) => `(SELECT detachment_id FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${cid(n)}' AND action = '${act}')`
// the stamp the read policies trust (R4-B1: separate from the displayed detachment_id above)
const auditR = (id) => `(SELECT recorded_detachment_id FROM public.dtr_confirmation_audit WHERE id = '${aid(id)}')`
const auR = (n, act) => `(SELECT recorded_detachment_id FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${cid(n)}' AND action = '${act}')`
const ok = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/'/g, "''")}'; END IF; END $t$;`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const kind = (s) => `(SELECT kind FROM fx.kind WHERE step = '${s}')`
const noDeadlock = (...steps) => ok(steps.map((s) => `coalesce(${out(s)}, 'ok') IS DISTINCT FROM '40P01'`).join(' AND '), 'no session may die of a deadlock')
const exactlyOneDies = (a, b, msg) => ok(`(${out(a)} = '40P01') <> (${out(b)} = '40P01')`, msg)
// b7: the migration's lock statement held by m in an open transaction; u is a cell move that clears a confirmation
const lockSetup = `INSERT INTO public.dtr_entries (id, guard_id, work_date, detachment_id, status, source, confirmed_at, confirmed_by) VALUES ('${CELL}', '${G}', '${D}', '${A}', 'present', 'dar', now(), '${ACTOR}');`
const b7 = `SELECT fx.conn('m'); SELECT dblink_exec('m', 'BEGIN'); SELECT dblink_exec('m', $q$${LOCK_STMT}$q$);
  SELECT fx.conn('u'); SELECT fx.send('u', $q$UPDATE public.dtr_entries SET detachment_id = '${B}', confirmed_at = NULL, confirmed_by = NULL WHERE id = '${CELL}'$q$); SELECT fx.wait_blocked('u', 'u');
  SELECT dblink_exec('m', 'COMMIT');
  SELECT fx.finish('u', 'u');`
// R7-B1: the migration's ROLLBACK block (the pre-1a bodies of everything it restores, from the files it names; merge_detachment stays), a REAL merge_detachment(S, T) in the rollback window on a stamped
// audit row and a stamped review, then the re-apply (section 0's real check, the restated functions, the locked block). Stamps are written by the 1a triggers before the rollback, as in production.
const rollbackStmts = [REDERIVE_OLD, RESOLVE_OLD, APPLY_OLD, SNAPSHOT_OLD, REVIEWTRG_OLD].join('\n')
const cellAudit = (col) => `(SELECT ${col} FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CELL}' AND action = 'confirmed')`
const cellReview = `(SELECT recorded_detachment_id FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}')`
const stampsAt = (site, msg) => ok(`${cellReview} = '${site}' AND ${cellAudit('recorded_detachment_id')} = '${site}' AND ${cellAudit('detachment_id')} = '${site}'`, msg)
// the 1a triggers stamp a review and a confirmation at S; the rollback's bodies go in (merge_detachment: kept, or the pre-1a body for the control); the merge S -> T runs
const rollbackWindow = (restoreMerge) => `${mergeTriggers('duty_extensions')}
  INSERT INTO public.sa_coverup_reviews (dtr_entry_id, notes) VALUES ('${CELL}', 'review at S');
  UPDATE public.dtr_entries SET confirmed_at = now(), confirmed_by = '${ACTOR}' WHERE id = '${CELL}';
  ${stampsAt(S, 'rollback arm: the 1a triggers stamp the review and the confirmation at S before the rollback')}
  ${rollbackStmts}
  ${restoreMerge ? MERGE_PRE1A : ''}
  ${ok(`(SELECT prosrc FROM pg_proc WHERE proname = 'snapshot_dtr_confirmation') NOT LIKE '%recorded_detachment_id%'`, 'rollback arm: the pre-1a snapshot body is back')}
  SELECT public.merge_detachment('${S}', '${T}');`
const payloadOf =({ rederive = REDERIVE_NEW, resolve = RESOLVE_NEW, apply = APPLY_NEW, merge = MERGE_NEW } = {}) => [rederive, resolve, apply, SNAPSHOT, REVIEWTRG, merge].join('\n')
const noOrphanStamp = `NOT EXISTS (SELECT 1 FROM public.dtr_confirmation_audit a WHERE NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id))`

export default {
  fixture,
  payload: payloadOf(),
  arms: [
    {
      name: 'b2 RACE (Rev 6): a sound-off soft delete (rederive) queued on a held cell row, then B\'s claim-unchanged DAR save (the REAL apply) -> B waits on the guard-day ADVISORY lock, both commit, no 40P01, the cell ends at B',
      setup, inject: b2,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'b2: w2 must be shown waiting on the guard-day advisory lock, not on the row')} ${ok(`${out('w1')} = 'ok' AND ${out('w2')} = 'ok'`, 'b2: both sessions commit')} ${noDeadlock('w1', 'w2')}
        ${ok(`(SELECT detachment_id FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${D}') = '${B}'`, 'b2: the DAR save is applied last, over the rebuilt cell: the cell is at B')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b2 (pre-1a rederive: no guard-day lock first): the same interleaving deadlocks, one session dies 40P01, so the arm above really tested the lock',
      payload: payloadOf({ rederive: REDERIVE_OLD }), setup, inject: b2,
      check: exactlyOneDies('w1', 'w2', 'control b2: exactly one session must die of 40P01 (the race did not happen or the lock is not what fixes it)'),
      expect: 'pass',
    },
    {
      name: 'b1 RACE (R1-B1): the claim-unchanged DAR save records its source conflict on A\'s cell and stalls; a sound-off rebuild arrives -> the rebuild waits on the guard-day ADVISORY lock the apply took first, both commit, no 40P01, the cell ends at B',
      setup, inject: b1,
      check: `${ok(`${kind('w1')} = 'advisory'`, 'b1: the rebuild must wait on the guard-day advisory lock (the apply took it before it touched the cell)')} ${ok(`${out('w1')} = 'ok' AND ${out('w2')} = 'ok'`, 'b1: both sessions commit')} ${noDeadlock('w1', 'w2')}
        ${ok(`(SELECT detachment_id FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${D}') = '${B}'`, 'b1: the DAR save landed: the cell is at B')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b1 (the pre-fix apply, no guard-day lock before the cell is read): the rebuild takes the lock and waits for the cell the apply marked, the apply asks for the lock: one session dies 40P01',
      payload: payloadOf({ apply: APPLY_OLD }), setup, inject: b1,
      check: `${ok(`${kind('w1')} = 'row'`, 'control b1: the rebuild must wait on the cell row the apply holds')} ${exactlyOneDies('w1', 'w2', 'control b1: exactly one session must die of 40P01')}`,
      expect: 'pass',
    },
    {
      name: 'b6 RACE (R1-B6): merge_detachment stalled after its cell move; a review upsert (setCoverupReview) arrives -> it waits on the cell, both commit, no 40P01, the review is re-pointed and edited',
      setup: mergeSetup(true), inject: b6('duty_extensions'),
      check: `${ok(`${kind('u')} = 'row'`, 'b6: the review save must wait for the merge cell lock')} ${ok(`${out('m')} = 'ok' AND ${out('u')} = 'ok'`, 'b6: the merge and the review save both commit')} ${noDeadlock('m', 'u')}
        ${ok(`(SELECT notes FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}') = 'edited'`, 'b6: the review edit landed')}
        ${ok(`(SELECT recorded_detachment_id FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}') = '${T}'`, 'b6: the review follows the cell to the surviving site')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b6 (stamps before cells, the pre-fix order): the merge holds the review row, the upsert holds the cell FOR SHARE: one session dies 40P01',
      payload: payloadOf({ merge: MERGE_STAMPS_FIRST }), setup: mergeSetup(true), inject: b6('augmentation_reports'),
      check: exactlyOneDies('m', 'u', 'control b6: exactly one session must die of 40P01'),
      expect: 'pass',
    },
    {
      name: 'b5 RACE (R1-B5): merge_detachment stalled after its cell move; a confirmation arrives -> it waits for the merge and stamps the SURVIVING site, no audit row names the deleted site',
      setup: mergeSetup(false), inject: b5('duty_extensions'),
      check: `${ok(`${kind('u')} = 'row'`, 'b5: the confirmation must wait for the merge\'s cell lock')} ${ok(`${out('m')} = 'ok' AND ${out('u')} = 'ok'`, 'b5: both commit')}
        ${ok(`(SELECT detachment_id FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CELL}' AND action = 'confirmed') = '${T}'`, 'b5: the confirmation is stamped with the surviving site')}
        ${ok(`(SELECT recorded_detachment_id FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CELL}' AND action = 'confirmed') = '${T}'`, 'b5: the read stamp is the surviving site too')}
        ${ok(noOrphanStamp, 'b5: no audit row names a site that no longer exists')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b5 (stamps before cells): the confirmation lands between the stamp UPDATEs and the cell move: its audit row names the deleted source site (hidden from every non-admin for good)',
      payload: payloadOf({ merge: MERGE_STAMPS_FIRST }), setup: mergeSetup(false), inject: b5('augmentation_reports'),
      check: `${ok(`${kind('u')} = 'done'`, 'control b5: the confirmation must go through before the merge holds the cell')} ${ok(`NOT ${noOrphanStamp}`, 'control b5: the audit row must name the deleted site')}`,
      expect: 'pass',
    },
    {
      name: 'BACKFILL (owner decision 12-04: no inferred site for legacy read access; R3-B1, R3-B2, R3-B3, R3-F1; R4-B1: the displayed audit site is never changed): the real locked block leaves EVERY pre-existing review NULL, sets the audit READ stamp only on a \'confirmed\' row naming an existing site, and changes NO detachment_id; the new snapshot body is live',
      payload: BACKFILL, setup: bfSetup,
      check: `${[1, 2, 3, 4, 5, 10, 14].map((n) => ok(`${rv(n)} IS NULL`, `review ${n}: a pre-existing review keeps a NULL stamp (no site-based read): no site is inferred from timestamps or other rows`)).join(' ')}
        -- R4-B1: the displayed column is exactly what the old trigger wrote, on every legacy row (a NULL stays NULL)
        ${ok(`${au(6, 'confirmed')} = '${A}' AND ${au(6, 'unconfirmed')} = '${B}'`, 'R4-B1 audit 6: detachment_id is unchanged (the unconfirmation keeps the site it showed)')}
        ${ok(`${au(7, 'confirmed')} IS NULL`, 'R4-B1 audit 7: a NULL detachment_id stays NULL')} ${ok(`${au(8, 'confirmed')} = '${DEL}'`, 'R4-B1 audit 8: a deleted-site detachment_id is not erased')}
        ${ok(`${au(9, 'confirmed')} = '${A}'`, 'R4-B1 audit 9: unchanged')} ${ok(`${au(11, 'unconfirmed')} = '${B}'`, 'R4-B1 audit 11: an unconfirmed row keeps the site it showed')} ${ok(`${au(13, 'confirmed')} = '${DEL}'`, 'R4-B1 audit 13: unchanged')}
        ${ok(`${audit(1)} = '${A}' AND ${audit(2)} = '${B}' AND ${audit(3)} = '${B}' AND ${audit(4)} = '${A}' AND ${audit(5)} = '${A}' AND ${audit(6)} = '${B}' AND ${audit(7)} = '${A}' AND ${audit(8)} = '${DEL}'`, 'R4-B1 audits 12 / 15 / 16: every displayed detachment_id is unchanged')}
        -- the stamp the policies read: set only where provable, NULL elsewhere (owner decision 12-04: no inferred site for read access)
        ${ok(`${auR(6, 'confirmed')} = '${A}'`, 'audit 6: a confirmed row naming an existing site is stamped')} ${ok(`${auR(6, 'unconfirmed')} IS NULL`, 'audit 6: the unconfirmed row (stamped with the site the cell moved TO) is not stamped, nor re-paired with the confirmation')}
        ${ok(`${auR(7, 'confirmed')} IS NULL`, 'audit 7: a NULL stays NULL (F1)')} ${ok(`${auR(8, 'confirmed')} IS NULL`, 'audit 8: a deleted-site row is not stamped with the cell\'s current site')}
        ${ok(`${auR(9, 'confirmed')} = '${A}'`, 'audit 9: a confirmed row naming another existing site is stamped')}
        ${ok(`${auR(11, 'unconfirmed')} IS NULL`, 'audit 11: an unconfirmed row is not stamped')}
        ${ok(`${auditR(1)} = '${A}'`, 'audit 12: the confirmation at A is stamped')} ${ok(`${auditR(2)} IS NULL`, 'audit 12: the unconfirmed row is not stamped (no pairing, equal timestamps or not)')} ${ok(`${auditR(3)} = '${B}'`, 'audit 12: the confirmation at B is stamped')}
        ${ok(`${auR(13, 'confirmed')} IS NULL`, 'audit 13: a deleted-site row is not stamped even on a cell not written since')}
        ${ok(`${auditR(4)} = '${A}' AND ${auditR(6)} = '${B}'`, 'audit 15 (R3-B2): both confirmations are stamped')} ${ok(`${auditR(5)} IS NULL AND ${auditR(7)} IS NULL`, 'audit 15 (R3-B2): both unconfirmed rows are unstamped, the closing of B\'s confirmation is not handed to A')}
        ${ok(`${auditR(8)} IS NULL`, 'audit 16 (R3-B3): a deleted-site confirmation whose cell moved in the same transaction is not stamped, not handed to B')}
        ${ok(`${auR(6, 'unconfirmed')} IS NULL AND ${auR(11, 'unconfirmed')} IS NULL AND ${auR(8, 'confirmed')} IS NULL AND ${auR(7, 'confirmed')} IS NULL AND ${auditR(8)} IS NULL`, 'a legacy NULL stamp stays NULL even where detachment_id names a live site (legacy rows are never inferred)')}
        ${ok(`(SELECT prosrc FROM pg_proc WHERE proname = 'snapshot_dtr_confirmation') LIKE '%OLD.detachment_id, OLD.detachment_id, NEW.work_date, ''unconfirmed''%'`, 'the block swapped in the new snapshot body (an unconfirmed row carries OLD\'s site in both columns)')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL BACKFILL (the round-3 statement, the head R4-B1 was found on): the displayed audit site is NULLed on every unconfirmed and deleted-site row, so the admin audit log and its CSV lose it for good: the erasure the arm above proves is gone',
      payload: BACKFILL_R3, setup: bfSetup,
      check: `${ok(`${au(6, 'unconfirmed')} IS NULL AND ${au(11, 'unconfirmed')} IS NULL AND ${audit(5)} IS NULL`, 'control: the unconfirmed rows lose the site the admin audit log shows')} ${ok(`${au(8, 'confirmed')} IS NULL AND ${au(13, 'confirmed')} IS NULL`, 'control: the deleted-site rows lose it too')}
        ${ok(`${au(6, 'confirmed')} = '${A}'`, 'control: a kept confirmation still shows its site (the arm is about the rest)')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL BACKFILL (the round-2 statements, the head R3 was found on): a review last saved after its cell moved is stamped with the NEW site (R3-B1 / R3-F1), the closing of B\'s confirmation keeps A (R3-B2), an equal-timestamp deleted-site confirmation is handed to B (R3-B3): the leaks the removal closes, so the arm above really tested them',
      payload: BACKFILL_R2, setup: bfSetup,
      check: `${ok(`${rv(14)} = '${B}'`, 'control: review 14 (cell moved before the last edit) is stamped with the new site')} ${ok(`${audit(7)} = '${A}'`, 'control: the unconfirmation that closed B\'s confirmation keeps A\'s site')}
        ${ok(`${audit(8)} = '${B}'`, 'control: the equal-timestamp deleted-site confirmation is handed to B')} ${ok(`${rv(2)} = '${B}'`, 'control: round 2 still infers a site for a review')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL BACKFILL (the round-1 statements): the review is stamped on absence of evidence, the orphan unconfirmation keeps the new site, the equal-timestamp confirmation is paired, the deleted-site stamp goes to the moved cell: the round-2 bugs',
      payload: BACKFILL_R1, setup: bfSetup,
      check: `${ok(`${rv(10)} = '${B}'`, 'control: review 10 is stamped with the new site')} ${ok(`${au(11, 'unconfirmed')} = '${B}'`, 'control: the orphan unconfirmation keeps the new site')}
        ${ok(`${audit(2)} = '${B}'`, 'control: the unconfirmation is paired with the equal-timestamp B confirmation')}
        ${ok(`${au(8, 'confirmed')} = '${B}'`, 'control: the deleted-site stamp is handed to the moved cell\'s site')}`,
      expect: 'pass',
    },
    {
      name: 'b7 RACE (R2-B5): the migration\'s dtr_entries lock held in an open transaction; a cell move that clears a confirmation (the old trigger stamps it with the NEW site) must WAIT for the commit',
      setup: lockSetup, inject: b7,
      check: `${ok(`${kind('u')} = 'row'`, 'b7: the cell write must wait for the migration lock')} ${ok(`${out('u')} = 'ok'`, 'b7: the write completes once the lock is released')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL BACKFILL (the pre-fix statements): the review takes the cell\'s site, the unconfirmed row keeps the new site, the NULL stamp is re-stamped: the three accepted bugs, so the arm above really tested them',
      payload: BACKFILL_OLD, setup: bfSetup,
      check: `${ok(`${rv(1)} = '${B}'`, 'control: review 1 is stamped with the current site')} ${ok(`${au(6, 'unconfirmed')} = '${B}'`, 'control: the unconfirmed row keeps the new site')} ${ok(`${au(7, 'confirmed')} = '${B}'`, 'control: the NULL stamp is re-stamped with the current site')}`,
      expect: 'pass',
    },
    {
      name: 'ROLLBACK R7-B1: the rollback keeps merge_detachment; a merge S -> T in the rollback window (pre-1a trigger, snapshot and the five restored bodies) re-points the review stamp, the audit stamp AND the displayed audit site to T; the re-apply (the real section 0 check, the restated functions, the locked block) keeps them at T',
      setup: mergeSetup(false),
      inject: `${rollbackWindow(false)}
        ${stampsAt(T, 'R7-B1: the merge in the rollback window re-points the review stamp, the audit stamp and the displayed audit site to the surviving site')}
        ${PRECHECK}
        ${payloadOf()}
        ${LOCK_STMT}`,
      check: `${stampsAt(T, 'R7-B1: after the re-apply the stamps are still at the surviving site (a B-scoped reader matches them)')} ${ok(noOrphanStamp, 'R7-B1: no audit row names a site that no longer exists')}
        ${ok(`(SELECT prosrc FROM pg_proc WHERE proname = 'snapshot_dtr_confirmation') LIKE '%OLD.detachment_id, OLD.detachment_id, NEW.work_date, ''unconfirmed''%'`, 'R7-B1: the re-apply put the 1a snapshot body back')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL ROLLBACK R7-B1 (the pre-1a merge_detachment restored, the head R7 was found on): the same merge leaves the review stamp and the audit rows on the deleted site, so a T-scoped reader can never match them: the stranding the kept merge closes',
      setup: mergeSetup(false), inject: rollbackWindow(true),
      check: `${ok(`${cellReview} = '${S}' AND ${cellAudit('recorded_detachment_id')} = '${S}'`, 'control R7-B1: both stamps still name the deleted site S')} ${ok(`NOT ${noOrphanStamp}`, 'control R7-B1: the audit row names a deleted site')}
        ${ok(`(SELECT detachment_id FROM public.dtr_entries WHERE id = '${CELL}') = '${T}'`, 'control R7-B1: the cell itself did move to T')}`,
      expect: 'pass',
    },
    {
      name: 'b3 RACE (Rev 5): a sound-off rebuild in flight, then the DMC resolver -> the resolver waits on the guard-day ADVISORY lock (not the cell row) and ends without 40P01',
      setup, inject: b3,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'b3: the resolver must wait on the guard-day advisory lock')} ${noDeadlock('w2')}
        ${ok(`${out('w2')} IN ('ok', 'P0001', 'EWT01')`, 'b3: the resolver ends with its own answer once the rebuild commits')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b3 (pre-1a resolve_dtr_conflict): the resolver locks the line, passes its checks and waits on the CELL row (the order that closes the cycle with a rebuild)',
      payload: payloadOf({ resolve: RESOLVE_OLD }), setup, inject: b3,
      check: ok(`${kind('w2')} = 'row'`, 'control b3: without the guard-day lock the resolver must wait on the cell row'),
      expect: 'pass',
    },
  ],
}
