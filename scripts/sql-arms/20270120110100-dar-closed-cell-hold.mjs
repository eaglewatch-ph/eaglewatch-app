// scripts/sql-arms/20270120110100-dar-closed-cell-hold.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// #2968 PR 1b (supabase/migrations/20270120110100_dar_closed_cell_hold.sql): the CROSS-SESSION proof of the closed-pay hold. One session cannot show WHAT a writer waits on, nor that two writers
// that overlap on one guard-day end in a state the office can trust.
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20270120110100-dar-closed-cell-hold.mjs
// THE WORLD is a mini-schema (the cell, the sound-offs, the DAR lines and their claims, the history table, the payroll periods, the notice / audit tables, stubs of the helpers the functions call) plus
// the REAL dar_claim_lock / dar_claim_lock_key / dar__closed_sites / dar__line_needs / dar__send_decided_notice of 20270116210000 and the REAL dtr_record_source_conflict of 20260914170100.
// The functions under test are the migration's REAL dar_apply_entry_to_dtr, dar_reconcile_orphan_dtr, rederive_dtr_cell, the hold helpers, dar_resolve_closed_cell_hold, dar_closed_cell_holds and the
// DDL of its section 1 (sliced by marker, never retyped). Stand-ins, named so a reader knows what is NOT the production body:
//   * dtr_entries_hand_insert_lock_trg: the guard-day lock before every cell INSERT (what #2923's dar__hand_cell_lock does, incl. ON CONFLICT);
//   * apply_soundoff_to_dtr: an upsert of the cell from one sound-off (start = time in, end = time out + hours); the production body is larger, its lock shape (guard-day lock, then the cell) is the trigger above;
//   * the guard_soundoffs triggers: AFTER INSERT applies the sound-off, AFTER UPDATE OF deleted_at calls rederive_dtr_cell (production: the sound-off triggers);
//   * dar_entries_line_standin: what upsert_dtr_from_dar + dar_payroll_claims_sync do on a line UPDATE (claim row in / out, reconcile of a guard the line no longer claims, then the REAL apply);
//   * is_admin_tier / dar__can_edit_manhour / doc201_admin_can_view_section / has_admin_tier_role: always true (who may call is pgTAP's job, not a race's); auth.uid() reads request.jwt.claim.sub;
//   * the gates: a BEFORE INSERT / UPDATE trigger on one table takes the shared advisory lock 999, so a session holding 999 exclusively stalls a writer at a chosen point after it has taken its locks.
// Real sessions (dblink): h (the holder or the gate), w1, w2. Every wait is "until blocked" and bounded; a race that did not happen fails the arm.
//   a   (missing cell)  B's line is PRESENT with no time in; h inserts A's start sound-off (opens a NEW cell, not committed); w2 = B adds times (claim unchanged) must block on the guard-day ADVISORY lock;
//                       h commits, then w2 runs. FIXED: A's cell is unchanged (same site, A's time in), ONE open hold, one bell.
//                       CONTROL (1a apply, no hold): w2 overwrites A's closed cell with B's times and records no hold.
//   b1  (P2-b)          A's cell has the start only; B's claim-unchanged edit and A's END sound-off meet, in both orders. No 40P01; A's cell ends with the sound-off values; the hold is open.
//                       Sound-off first: the stored prior_* already carry the end. B first (w2 holds the lock, the cell and the hold, stalled on the bell's gate): w1 waits on the ADVISORY lock, then updates the cell;
//                       the stored prior_* stay the start-only values, the list shows the LIVE values, and the token B's session computed before the sound-off is refused with EWT01.
//                       Without 1b's hold the B-first order would end with B's times over A's closed cell: there is no hold to inspect and no token to go stale.
//   c   (Keep vs edit)  A's cell is CONFIRMED (a dtr_confirmation_audit row hangs on its id) and held against B's line. The office keeps A (resolver, keep_at_holder) while B edits the same line, both orders.
//                       Resolver first (stalled at the notice's gate): the line edit waits on the line ROW, then re-files: a FRESH hold (P2-G, the office's newest decision was Keep at A). B first (stalled at the hold
//                       refresh): the resolver waits on the line ROW, finds the token stale: EWT01. No 40P01 either way; the cell keeps its id, its confirmation and A's times; the line is BORROWED only when no hold is open.
//                       CONTROL (pre-1b reconcile): Keep releases the line, the reconcile deletes and rebuilds A's cell (a new id, the confirmation cascades away), the resolver's own post-check refuses it: XX000, nothing kept.
//   b2  (Rev 6 P3 2)    h holds A's cell FOR UPDATE; w1 soft-deletes A's END sound-off (rederive: guard-day lock first, then waits on the row); w2 (B adds times, claim unchanged, line present with no time in) arrives
//                       second and waits on the ADVISORY lock; h commits. Both commit, no 40P01, the cell stays at A with the start only, ONE open hold whose prior_* are those start-only values.
//                       CONTROL (1a apply): the same interleaving ends with B's times over A's cell and no hold.
import fs from 'node:fs'
import { slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270120110100_dar_closed_cell_hold.sql'
const MIG_1A = 'supabase/migrations/20270118130000_dtr_lock_order_history_scope.sql'
const MIG_CLAIMS = 'supabase/migrations/20270116210000_dar_payroll_claims.sql'
const MIG_CONFLICTS = 'supabase/migrations/20260914170100_dtr_source_conflicts_and_schedule_flag.sql'
const MIG_BORROWED = 'supabase/migrations/20260911200000_dar_borrowed_does_not_claim_payroll.sql'

const SECTION1 = slice(MIG, 'ALTER TABLE public.dtr_source_conflicts', "WHERE resolution = 'held_closed_period' AND resolved_at IS NULL;")
const fn = (name, to = '$fn$;') => slice(MIG, `CREATE OR REPLACE FUNCTION public.${name}(`, to)
const HELPERS = [
  fn('dar__closed_hold_live'), fn('dar__closed_hold_state'), fn('dar__closed_hold_token'), fn('dar__apply_preview'), fn('dar__closed_hold_charts'), fn('dar__hold_closed_cell'),
].join('\n')
const APPLY_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(', '$function$;')
const RECONCILE_NEW = slice(MIG, 'create or replace function public.dar_reconcile_orphan_dtr(', '$function$;')
const REDERIVE_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(', '$function$;')
const RESOLVER = fn('dar_resolve_closed_cell_hold')
const LIST = fn('dar_closed_cell_holds')
// the controls' bodies: 1a's apply (no hold) and the pre-1b reconcile (no exception for a held line)
const APPLY_1A = slice(MIG_1A, 'CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(', '$function$;')
const RECONCILE_OLD = slice(MIG_BORROWED, 'create or replace function public.dar_reconcile_orphan_dtr(', '$function$;')
// the real helpers of #2923 and the real conflict recorder
const claimFn = (name) => slice(MIG_CLAIMS, `CREATE OR REPLACE FUNCTION public.${name}(`, '$fn$;')
const LOCKS = [claimFn('dar_claim_lock_key'), claimFn('dar_claim_lock')].join('\n')
const CLAIM_HELPERS = [claimFn('dar__closed_sites'), claimFn('dar__line_needs'), claimFn('dar__send_decided_notice')].join('\n')
const RECORD = slice(MIG_CONFLICTS, 'CREATE OR REPLACE FUNCTION public.dtr_record_source_conflict(', '$$;')

// a payload that does not carry the fix is the control: prove the real file carries it and the old one does not, so no arm can be vacuous
if (!/held_closed_period/.test(APPLY_NEW) || /held_closed_period|dar__hold_closed_cell/.test(APPLY_1A)) throw new Error('the migration apply no longer holds, or the 1a apply (the control) already does')
if (!/h\.dar_entry_id = p_exclude_entry_id/.test(RECONCILE_NEW) || /held_closed_period/.test(RECONCILE_OLD)) throw new Error('the migration reconcile lost its hold exception, or the pre-1b reconcile (the control) already has it')
if (!/dar_claim_lock\(p_guard_id, p_work_date\)/.test(REDERIVE_NEW) || !/dtr_resolve:/.test(RESOLVER)) throw new Error('the migration rederive no longer takes the guard-day lock, or the resolver lost its dtr_resolve key')

const G = '3b3b3b3b-0000-4000-8000-000000000001'
const A = '3b3b3b3b-0000-4000-8000-0000000000a1'
const B = '3b3b3b3b-0000-4000-8000-0000000000b1'
const BA = '3b3b3b3b-0000-4000-8000-0000000000a2' // A's payroll batch (closed on D)
const BB = '3b3b3b3b-0000-4000-8000-0000000000b2' // B's payroll batch (open on D)
const LINE = '3b3b3b3b-0000-4000-8000-0000000000e1'
const U = '3b3b3b3b-0000-4000-8000-0000000000c1' // the filer and the office user
const ACTOR = '3b3b3b3b-0000-4000-8000-0000000000c2'
const CELL = '3b3b3b3b-0000-4000-8000-0000000000d1'
const D = '2031-03-10'
const T_START = `${D} 08:00+08`
const T_END = `${D} 17:00+08`
const B_IN = `${D} 09:30+08`
const B_OUT = `${D} 18:30+08`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], email text, full_name text);
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text, batch_id uuid);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid, start_date date, end_date date, status text);
CREATE TABLE public.dtr_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid, store_id uuid, status text, source text NOT NULL DEFAULT 'soundoff',
  manually_edited_at timestamptz, time_in timestamptz, time_out timestamptz, shift text, hours_worked numeric, hours_rendered numeric, is_extension boolean, is_undertime boolean, time_from_schedule boolean,
  confirmed_by uuid, confirmed_at timestamptz, source_conflict_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (guard_id, work_date));
CREATE TABLE public.dtr_confirmation_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dtr_entry_id uuid NOT NULL REFERENCES public.dtr_entries(id) ON DELETE CASCADE, detachment_id uuid, recorded_detachment_id uuid,
  work_date date, action text NOT NULL, actor_id uuid, audited_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, store_id uuid, detachment_id uuid, shift text, type text NOT NULL,
  submitted_at timestamptz NOT NULL, hours_rendered numeric, deleted_at timestamptz);
CREATE TABLE public.dar_status_codes (code text PRIMARY KEY, counts_as_present boolean, dtr_status text, propagates_to_dtr boolean, label text);
INSERT INTO public.dar_status_codes VALUES ('present', true, 'present', true, 'Present'), ('BORROWED', false, 'present', false, 'Borrowed');
CREATE TABLE public.dar_entries (id uuid PRIMARY KEY, guard_id uuid, work_date date NOT NULL, detachment_id uuid NOT NULL, status_code text NOT NULL, draft_or_submitted text NOT NULL DEFAULT 'submitted',
  shift text, time_in timestamptz, time_out timestamptz, time_from_schedule boolean NOT NULL DEFAULT false, updated_by_user_id uuid, updated_at timestamptz NOT NULL DEFAULT clock_timestamp());
-- the claim list (the live-claim half of the hold's liveness): one row per claiming line
CREATE TABLE public.dar_payroll_claims (dar_entry_id uuid PRIMARY KEY REFERENCES public.dar_entries(id) ON DELETE CASCADE, guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid NOT NULL);
-- the #2923 move exemption reads this table: never written in these arms (no move happens)
CREATE TABLE public.dar_claim_clashes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, moved_xid bigint, attempt_detachment_id uuid, closed_ok_sites uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.dtr_source_conflicts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, work_date date, detachment_id uuid, from_source text, to_source text, resolution text, was_manually_edited boolean,
  prior_time_in timestamptz, prior_time_out timestamptz, prior_hours_worked numeric, prior_status text, prior_updated_at timestamptz, new_time_in timestamptz, new_time_out timestamptz, new_hours_worked numeric, new_status text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.admin_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text, priority text, title text, body text, resource_type text, resource_id uuid, payload jsonb);
CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_id uuid, kind text, payload jsonb, related_guard_id uuid, related_detachment_id uuid);
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz, actor_id uuid, actor_email text, actor_role text, action text, resource_type text, resource_id text, ip text,
  user_agent text, metadata jsonb);
CREATE TABLE public.dmc_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid, period_code text, signed_at timestamptz, voided_at timestamptz, period_start date, period_end date);
CREATE TABLE public.dmc_line_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dmc_document_id uuid);
-- the gate: a session holding pg_advisory_xact_lock(999) stalls whoever takes the shared lock below
CREATE FUNCTION public.gate_shared() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(999); RETURN NEW; END $$;
-- stubs of the helpers the functions call (none of them is what is under test)
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.doc201_admin_can_view_section(p_uid uuid, p_section text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.dar__can_edit_manhour() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.dar_owns_hours(p_det uuid, p_date date) RETURNS boolean LANGUAGE sql AS $$ SELECT p_det = '${B}'::uuid $$;
CREATE FUNCTION public.dar_code_propagates_to_dtr(p_code text) RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce((SELECT propagates_to_dtr FROM public.dar_status_codes WHERE code = p_code), false) $$;
CREATE FUNCTION public.soundoff_work_date(p_guard uuid, p_type text, p_at timestamptz) RETURNS date LANGUAGE sql AS $$ SELECT (p_at AT TIME ZONE 'Asia/Manila')::date $$;
CREATE FUNCTION public.prescribed_hours_for_shift(p_det uuid, p_date date, p_shift text) RETURNS numeric LANGUAGE sql AS $$ SELECT 8::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(p_det uuid, p_date date, p_shift text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(p_hours numeric, p_prescribed numeric, p_in timestamptz, p_out timestamptz, p_end timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
${LOCKS}
${CLAIM_HELPERS}
${RECORD}
-- stand-in apply_soundoff_to_dtr: start = time in, end = time out + hours; never touches a cell another source owns
CREATE FUNCTION public.apply_soundoff_to_dtr(p_guard uuid, p_store uuid, p_det uuid, p_shift text, p_type text, p_at timestamptz, p_hours numeric) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.dtr_entries (guard_id, work_date, detachment_id, status, source, shift, time_in, time_out, hours_worked)
  VALUES (p_guard, public.soundoff_work_date(p_guard, p_type, p_at), p_det, 'present', 'soundoff', p_shift,
          CASE WHEN p_type = 'start' THEN p_at END, CASE WHEN p_type = 'end' THEN p_at END, CASE WHEN p_type = 'end' THEN p_hours END)
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    time_in = coalesce(EXCLUDED.time_in, public.dtr_entries.time_in), time_out = coalesce(EXCLUDED.time_out, public.dtr_entries.time_out),
    hours_worked = coalesce(EXCLUDED.hours_worked, public.dtr_entries.hours_worked), updated_at = now()
  WHERE public.dtr_entries.source = 'soundoff' $$;
-- stand-in for dar__hand_cell_lock: the guard-day lock before EVERY cell INSERT (incl. ON CONFLICT)
CREATE FUNCTION public.dtr_entries_insert_lock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.dar_claim_lock(NEW.guard_id, NEW.work_date); RETURN NEW; END $$;
CREATE TRIGGER dtr_entries_hand_insert_lock_trg BEFORE INSERT ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.dtr_entries_insert_lock();
-- stand-ins for the sound-off triggers
CREATE FUNCTION public.soundoff_insert_apply() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  PERFORM public.apply_soundoff_to_dtr(NEW.guard_id, NEW.store_id, NEW.detachment_id, NEW.shift, NEW.type, NEW.submitted_at, NEW.hours_rendered); RETURN NEW; END $$;
CREATE TRIGGER guard_soundoffs_apply_trg AFTER INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.soundoff_insert_apply();
CREATE FUNCTION public.soundoff_soft_delete_rebuild() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  PERFORM public.rederive_dtr_cell(NEW.guard_id, public.soundoff_work_date(NEW.guard_id, NEW.type, NEW.submitted_at)); RETURN NEW; END $$;
CREATE TRIGGER guard_soundoffs_rebuild_trg AFTER UPDATE OF deleted_at ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.soundoff_soft_delete_rebuild();
-- stand-in for upsert_dtr_from_dar + dar_payroll_claims_sync (a line UPDATE; the resolver's Keep is one): claim row in / out, reconcile of a guard the line no longer claims, then the REAL apply
CREATE FUNCTION public.dar_line_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER dar_entries_touch_trg BEFORE UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.dar_line_touch();
CREATE FUNCTION public.dar_line_standin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old uuid;
  v_new uuid;
BEGIN
  v_old := CASE WHEN OLD.draft_or_submitted <> 'draft' AND public.dar_code_propagates_to_dtr(OLD.status_code) THEN OLD.guard_id END;
  v_new := CASE WHEN NEW.draft_or_submitted <> 'draft' AND public.dar_code_propagates_to_dtr(NEW.status_code) THEN NEW.guard_id END;
  IF v_new IS NULL THEN
    DELETE FROM public.dar_payroll_claims WHERE dar_entry_id = NEW.id;
  ELSE
    INSERT INTO public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id) VALUES (NEW.id, NEW.guard_id, NEW.work_date, NEW.detachment_id) ON CONFLICT (dar_entry_id) DO NOTHING;
  END IF;
  IF v_old IS NOT NULL AND v_old IS DISTINCT FROM v_new THEN PERFORM public.dar_reconcile_orphan_dtr(v_old, OLD.work_date, OLD.id); END IF;
  PERFORM public.dar_apply_entry_to_dtr(NEW);
  RETURN NEW;
END $$;
CREATE TRIGGER dar_entries_apply_standin_trg AFTER UPDATE ON public.dar_entries FOR EACH ROW EXECUTE FUNCTION public.dar_line_standin();
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- the dblink sessions
CREATE SCHEMA fx;
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);
CREATE TABLE fx.kind (step text PRIMARY KEY, kind text NOT NULL);
CREATE TABLE fx.tok (step text PRIMARY KEY, token text NOT NULL);
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('dbname=%s user=postgres password=throwaway application_name=dlo_%s options=-cstatement_timeout=40000', current_database(), p_label)); END $f$;
-- a session that acts as the office user (auth.uid())
CREATE FUNCTION fx.conn_as(p_label text, p_uid uuid) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM fx.conn(p_label); PERFORM dblink_exec(p_label, format('SET request.jwt.claim.sub = %L', p_uid)); END $f$;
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
-- like wait_blocked, but a session that FINISHES instead of blocking is a valid outcome (kind 'done'): a control whose stall point does not exist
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
-- the office user's decision on the one open hold, in a sub-transaction of the checking session (its answer is recorded, its effects are rolled back with it on an error)
CREATE FUNCTION fx.try_resolve(p_step text, p_action text, p_token text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE v_hold uuid;
BEGIN
  SELECT id INTO v_hold FROM public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND resolved_at IS NULL;
  PERFORM set_config('request.jwt.claim.sub', '${U}', true);
  BEGIN
    PERFORM public.dar_resolve_closed_cell_hold(v_hold, p_action, p_token, NULL);
    INSERT INTO fx.out VALUES (p_step, 'ok', NULL);
  EXCEPTION WHEN OTHERS THEN INSERT INTO fx.out VALUES (p_step, SQLSTATE, SQLERRM); END;
END $f$;
-- a session sends the office user's decision on the one open hold with the token fx.tok holds for p_tokstep
CREATE FUNCTION fx.send_resolve(p_label text, p_action text, p_tokstep text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE v_hold uuid; v_tok text;
BEGIN
  SELECT id INTO v_hold FROM public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND resolved_at IS NULL;
  SELECT token INTO v_tok FROM fx.tok WHERE step = p_tokstep;
  PERFORM fx.send(p_label, format('SELECT public.dar_resolve_closed_cell_hold(%L, %L, %L, NULL)::text', v_hold, p_action, v_tok));
END $f$;
`

// ---------------------------------------------------------------------------------------------------- worlds
// the common rows: a guard, A (batch closed on D) and B (batch open), the office user, B's line PRESENT with no time in and its claim
const base = `
INSERT INTO public.employees (id, full_name) VALUES ('${G}', 'Guard G');
INSERT INTO public.detachments (id, name, batch_id) VALUES ('${A}', 'Site A', '${BA}'), ('${B}', 'Site B', '${BB}');
INSERT INTO public.payroll_periods (batch_id, start_date, end_date, status) VALUES ('${BA}', '2031-03-01', '2031-03-15', 'closed'), ('${BB}', '2031-03-01', '2031-03-15', 'open');
INSERT INTO auth.users (id, email) VALUES ('${U}', 'office@example.test');
INSERT INTO public.profiles (id, roles, email, full_name) VALUES ('${U}', ARRAY['admin'], 'office@example.test', 'Office U');
INSERT INTO public.dar_entries (id, guard_id, work_date, detachment_id, status_code, shift, updated_by_user_id) VALUES ('${LINE}', '${G}', '${D}', '${B}', 'present', 'DS', '${U}');
INSERT INTO public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id) VALUES ('${LINE}', '${G}', '${D}', '${B}');
`
const START_SO = `INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G}', '${A}', 'DS', 'start', '${T_START}', NULL);`
const END_SO_ROW = `INSERT INTO public.guard_soundoffs (guard_id, detachment_id, shift, type, submitted_at, hours_rendered) VALUES ('${G}', '${A}', 'DS', 'end', '${T_END}', 9);`
const END_SO_ID = `(SELECT id FROM public.guard_soundoffs WHERE guard_id = '${G}' AND type = 'end')`
// A's cell from the start sound-off only / from both sound-offs (the trigger stand-in builds the cell)
const setupStartOnly = `${base} ${START_SO}`
const setupBoth = `${base} ${START_SO} ${END_SO_ROW}`
// c: A's cell is CONFIRMED (the audit row hangs on its id); the inject then has B add times (the real apply, installed by the payload, holds it) and takes the token the office saw.
const setupHeld = `${base}
INSERT INTO public.dtr_entries (id, guard_id, work_date, detachment_id, status, source, shift, time_in, time_out, hours_worked, confirmed_at, confirmed_by)
  VALUES ('${CELL}', '${G}', '${D}', '${A}', 'present', 'soundoff', 'DS', '${T_START}', '${T_END}', 9, now(), '${ACTOR}');
INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action, actor_id) VALUES ('${CELL}', '${A}', '${A}', '${D}', 'confirmed', '${ACTOR}');
${START_SO} ${END_SO_ROW}`
const holdIt = `UPDATE public.dar_entries SET time_in = '${T_START}', time_out = '${T_END}' WHERE id = '${LINE}';
DO $s$ BEGIN
  IF (SELECT count(*) FROM public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND resolved_at IS NULL) <> 1 THEN RAISE EXCEPTION 'setup: the real apply did not hold B''s line'; END IF;
END $s$;
${tokenInsert('pre')}`
function tokenInsert(step) {
  return `INSERT INTO fx.tok (step, token) SELECT '${step}', public.dar__closed_hold_token(h, c, l)
    FROM public.dtr_source_conflicts h JOIN public.dtr_entries c ON c.guard_id = h.guard_id AND c.work_date = h.work_date JOIN public.dar_entries l ON l.id = h.dar_entry_id
   WHERE h.resolution = 'held_closed_period' AND h.resolved_at IS NULL AND h.guard_id = '${G}';`
}

// ---------------------------------------------------------------------------------------------------- sessions
const holdCell = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT * FROM dblink('h', $q$SELECT 1 FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${D}' FOR UPDATE$q$) AS t(x int);`
const gate = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT * FROM dblink('h', $q$SELECT pg_advisory_xact_lock(999)::text$q$) AS t(x text);`
const gateOn = (table, event) => `CREATE TRIGGER ${table}_gate BEFORE ${event} ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.gate_shared();`
// B's claim-unchanged save: the line adds (or changes) its times; the apply runs from the trigger stand-in
const B_EDIT = `UPDATE public.dar_entries SET status_code = 'present', time_in = '${B_IN}', time_out = '${B_OUT}' WHERE id = '${LINE}'`
const sendW2 = (wait = 'wait_blocked') => `SELECT fx.conn('w2'); SELECT fx.send('w2', $q$${B_EDIT}$q$); SELECT fx.${wait}('w2', 'w2');`
// the same save, but the session writes down the token the office would see right after it (the hold, the cell and the line as THIS transaction left them), before it commits
const sendW2Tok = `SELECT fx.conn('w2'); SELECT fx.send('w2', $q$DO $d$ BEGIN ${B_EDIT}; ${tokenInsert('old')} END $d$$q$); SELECT fx.wait_blocked('w2', 'w2');`
const sendW1Delete = `SELECT fx.conn('w1'); SELECT fx.send('w1', $q$UPDATE public.guard_soundoffs SET deleted_at = now() WHERE id = ${END_SO_ID}$q$); SELECT fx.wait_blocked('w1', 'w1');`
const sendW1EndSoundoff = `SELECT fx.conn('w1'); SELECT fx.send('w1', $q$${END_SO_ROW}$q$); SELECT fx.wait_blocked('w1', 'w1');`
const sendResolve = (tokstep) => `SELECT fx.conn_as('w1', '${U}'); SELECT fx.send_resolve('w1', 'keep_at_holder', '${tokstep}'); SELECT fx.wait_blocked('w1', 'w1');`
const commitH = `SELECT dblink_exec('h', 'COMMIT');`
const finishBoth = `SELECT fx.finish('w1', 'w1'); SELECT fx.finish('w2', 'w2');`

// a: h's uncommitted start sound-off opens a new cell; B's claim-unchanged save must wait on the guard-day ADVISORY lock, then holds
const injA = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT dblink_exec('h', $q$${START_SO}$q$);
  ${sendW2()} ${commitH} SELECT fx.finish('w2', 'w2');`
// b1, sound-off first: h's END sound-off (uncommitted) holds the lock and the cell; B's save waits on the advisory lock
const injB1First = `SELECT fx.conn('h'); SELECT dblink_exec('h', 'BEGIN'); SELECT dblink_exec('h', $q$${END_SO_ROW}$q$);
  ${sendW2()} ${commitH} SELECT fx.finish('w2', 'w2');`
// b1, B first: B's save holds lock + cell + hold and stalls on the bell's gate; the END sound-off arrives and waits on the advisory lock
const injB1Second = `${gateOn('admin_notifications', 'INSERT')} ${gate} ${sendW2Tok} ${sendW1EndSoundoff} ${commitH} ${finishBoth}`
// c, resolver first: the resolver (Keep) holds the line and stalls on the decided-notice's gate; B's edit of the same line waits on the line ROW
const injC1 = (settleW1 = false) => `${holdIt} ${gateOn('notifications', 'INSERT')} ${gate}
  SELECT fx.conn_as('w1', '${U}'); SELECT fx.send_resolve('w1', 'keep_at_holder', 'pre'); ${settleW1 ? "SELECT fx.settle('w1', 'w1');" : "SELECT fx.wait_blocked('w1', 'w1');"}
  ${sendW2(settleW1 ? 'settle' : 'wait_blocked')} ${commitH} ${finishBoth}`
// c, B first: B's edit holds line + lock + cell + hold and stalls on the hold refresh's gate; the resolver waits on the line ROW
const injC2 = `${holdIt} ${gateOn('dtr_source_conflicts', 'UPDATE')} ${gate} ${sendW2()} ${sendResolve('pre')} ${commitH} ${finishBoth}`
// b2: h holds A's cell; w1 soft-deletes the end sound-off (rederive) and queues on the row; w2 (B adds times) arrives second
const injB2 = `${holdCell} ${sendW1Delete} ${sendW2()} ${commitH} ${finishBoth}`

// ---------------------------------------------------------------------------------------------------- assertions
const ok = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/'/g, "''")}'; END IF; END $t$;`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const kind = (s) => `(SELECT kind FROM fx.kind WHERE step = '${s}')`
const noDeadlock = (...steps) => ok(steps.map((s) => `coalesce(${out(s)}, 'ok') IS DISTINCT FROM '40P01'`).join(' AND '), 'no session may die of a deadlock')
const CELLQ = `FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${D}'`
const cell = (col) => `(SELECT ${col} ${CELLQ})`
const OPEN = `public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND resolved_at IS NULL`
const nOpen = `(SELECT count(*) FROM ${OPEN})`
const hold = (col) => `(SELECT ${col} FROM ${OPEN})`
const bells = `(SELECT count(*) FROM public.admin_notifications WHERE type = 'dar.claim_clash')`
const line = (col) => `(SELECT ${col} FROM public.dar_entries WHERE id = '${LINE}')`
const asOffice = `DO $t$ BEGIN PERFORM set_config('request.jwt.claim.sub', '${U}', false); END $t$;`
const listRow = (col) => `(SELECT ${col} FROM public.dar_closed_cell_holds() WHERE guard_id = '${G}')`
const ts = (t) => `'${t}'::timestamptz`

// A's cell is A's: same site, the sound-off source, never B's times
const cellIsAs = (timeOut, msg) => ok(`${cell('detachment_id')} = '${A}' AND ${cell('source')} = 'soundoff' AND ${cell('time_in')} = ${ts(T_START)} AND ${cell('time_out')} ${timeOut ? `= ${ts(timeOut)}` : 'IS NULL'}`, msg)

const payloadOf = ({ apply = APPLY_NEW, reconcile = RECONCILE_NEW } = {}) => [SECTION1, HELPERS, apply, reconcile, REDERIVE_NEW, RESOLVER, LIST].join('\n')

export default {
  fixture,
  payload: payloadOf(),
  arms: [
    {
      name: 'a RACE (missing cell): B\'s line is present with no time in; A\'s start sound-off opens a new cell (uncommitted); B adds times -> B waits on the guard-day ADVISORY lock, then the cell is A\'s: A\'s cell is unchanged and ONE open hold (one bell) names B',
      setup: base, inject: injA,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'a: B\'s save must wait on the guard-day advisory lock the sound-off holds')} ${ok(`${out('w2')} = 'ok'`, 'a: B\'s save commits')} ${noDeadlock('w2')}
        ${cellIsAs(null, 'a: A\'s cell is unchanged: A\'s site, A\'s time in, no time out, no overwrite by B')}
        ${ok(`${nOpen} = 1 AND ${hold('detachment_id')} = '${A}' AND ${hold('attempt_detachment_id')} = '${B}' AND ${hold('dar_entry_id')} = '${LINE}'`, 'a: exactly one open hold, A holds, B\'s line is held')}
        ${ok(`${bells} = 1`, 'a: the hold rang ONE bell')}
        ${ok(`${line('status_code')} = 'present' AND ${line('time_in')} = ${ts(B_IN)}`, 'a: B\'s line stays as filed')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL a (1a apply, no hold): the same interleaving lets B overwrite A\'s closed cell: the cell is B\'s and no hold is open, so the arm above really tested the hold',
      payload: payloadOf({ apply: APPLY_1A }), setup: base, inject: injA,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'control a: w2 still waits on the advisory lock (the lock is 1a\'s)')} ${ok(`${cell('detachment_id')} = '${B}' AND ${cell('source')} = 'dar' AND ${nOpen} = 0`, 'control a: B\'s times replace A\'s cell and nothing is held')}`,
      expect: 'pass',
    },
    {
      name: 'b1 RACE, sound-off first (P2-b): A\'s END sound-off holds the lock and the cell; B\'s claim-unchanged save waits on the ADVISORY lock, then holds: the cell has the sound-off values, the hold is open and its stored prior_* already carry the end',
      setup: setupStartOnly, inject: injB1First,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'b1 first: B\'s save must wait on the guard-day advisory lock')} ${ok(`${out('w2')} = 'ok'`, 'b1 first: B\'s save commits')} ${noDeadlock('w2')}
        ${cellIsAs(T_END, 'b1 first: A\'s cell has the sound-off values (start and end)')}
        ${ok(`${nOpen} = 1 AND ${hold('prior_time_in')} = ${ts(T_START)} AND ${hold('prior_time_out')} = ${ts(T_END)}`, 'b1 first: one open hold; the values stored at the hold carry the end sound-off')}`,
      expect: 'pass',
    },
    {
      name: 'b1 RACE, B first (P2-b): B\'s save holds lock + cell + hold (stalled on the bell\'s gate); A\'s END sound-off waits on the ADVISORY lock -> no 40P01, the cell gets the sound-off values, the hold is open, its stored prior_* stay the start-only values, the list shows the LIVE values and the token B\'s transaction saw is refused with EWT01',
      setup: setupStartOnly, inject: injB1Second,
      check: `${ok(`${kind('w1')} = 'advisory'`, 'b1 second: the end sound-off must wait on the guard-day advisory lock B\'s save holds')} ${ok(`${out('w1')} = 'ok' AND ${out('w2')} = 'ok'`, 'b1 second: both commit')} ${noDeadlock('w1', 'w2')}
        ${cellIsAs(T_END, 'b1 second: A\'s cell has the sound-off values after both commit')}
        ${ok(`${nOpen} = 1 AND ${hold('version')} = 1 AND ${hold('hold_count')} = 1`, 'b1 second: one open hold, never refreshed by the later sound-off')}
        ${ok(`${hold('prior_time_in')} = ${ts(T_START)} AND ${hold('prior_time_out')} IS NULL`, 'b1 second: the stored prior_* are unchanged (the start-only values the hold saw)')}
        ${asOffice}
        ${ok(`${listRow('state')} = 'held' AND ${listRow('cell_time_out')} = ${ts(T_END)} AND ${listRow('prior_time_out')} IS NULL`, 'b1 second: the list shows the LIVE cell (with the end) next to the stored start-only prior_*')}
        ${ok(`${listRow('token')} IS DISTINCT FROM (SELECT token FROM fx.tok WHERE step = 'old')`, 'b1 second: the token changed with the sound-off')}
        SELECT fx.try_resolve('stale', 'keep_at_holder', (SELECT token FROM fx.tok WHERE step = 'old'));
        ${ok(`${out('stale')} = 'EWT01'`, 'b1 second: the old token is refused with EWT01')}
        ${ok(`${nOpen} = 1 AND ${line('status_code')} = 'present'`, 'b1 second: the refused decision changed nothing')}`,
      expect: 'pass',
    },
    {
      name: 'c RACE, resolver first (Keep at A stalled at the notice, then B edits the same line): B waits on the line ROW, re-files after the Keep -> no 40P01, the cell keeps its id, its confirmation and A\'s times, B\'s re-filing is a FRESH hold (P2-G), the Keep is recorded',
      setup: setupHeld, inject: injC1(),
      check: `${ok(`${kind('w2')} = 'row'`, 'c first: the line edit must wait on the line row the resolver holds')} ${ok(`${out('w1')} = 'ok' AND ${out('w2')} = 'ok'`, 'c first: the Keep and the edit both commit')} ${noDeadlock('w1', 'w2')}
        ${ok(`${cell('id')} = '${CELL}' AND ${cell('confirmed_by')} = '${ACTOR}'`, 'c first: A\'s cell keeps its id and its confirmation')}
        ${ok(`(SELECT count(*) FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CELL}' AND action = 'confirmed') = 1`, 'c first: the confirmation row survives')}
        ${cellIsAs(T_END, 'c first: no BORROWED / filed line leaves B\'s times on A\'s cell: it still has the sound-off values')}
        ${ok(`(SELECT count(*) FROM public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND outcome = 'kept_at_holder') = 1`, 'c first: the Keep is recorded once')}
        ${ok(`${nOpen} = 1 AND ${hold('new_time_in')} = ${ts(B_IN)} AND ${hold('dar_entry_id')} = '${LINE}'`, 'c first: B\'s later filing is a fresh open hold with B\'s new times (P2-G)')}
        ${ok(`${line('status_code')} = 'present' AND ${line('time_in')} = ${ts(B_IN)}`, 'c first: B\'s edit landed after the Keep: the line is filed again')}
        ${ok(`(SELECT count(*) FROM public.dar_payroll_claims WHERE dar_entry_id = '${LINE}') = 1`, 'c first: the line claims again')}`,
      expect: 'pass',
    },
    {
      name: 'c RACE, B first (B\'s edit holds line + lock + cell + hold, stalled at the hold refresh; the Keep waits on the line ROW): no 40P01, the Keep is refused with EWT01 (the token it was given is stale), A\'s cell keeps its id, its confirmation and A\'s times, the line is NOT Borrowed and the hold stays open with B\'s new times',
      setup: setupHeld, inject: injC2,
      check: `${ok(`${kind('w1')} = 'row'`, 'c second: the resolver must wait on the line row B\'s edit holds')} ${ok(`${out('w2')} = 'ok' AND ${out('w1')} = 'EWT01'`, 'c second: B\'s edit commits, the Keep is refused with EWT01')} ${noDeadlock('w1', 'w2')}
        ${ok(`${cell('id')} = '${CELL}' AND ${cell('confirmed_by')} = '${ACTOR}'`, 'c second: A\'s cell keeps its id and its confirmation')}
        ${ok(`(SELECT count(*) FROM public.dtr_confirmation_audit WHERE dtr_entry_id = '${CELL}' AND action = 'confirmed') = 1`, 'c second: the confirmation row survives')}
        ${cellIsAs(T_END, 'c second: A\'s cell still has the sound-off values (no BORROWED line with B\'s times on it)')}
        ${ok(`${line('status_code')} = 'present' AND ${line('time_in')} = ${ts(B_IN)}`, 'c second: the line is B\'s edited line, not Borrowed')}
        ${ok(`${nOpen} = 1 AND ${hold('new_time_in')} = ${ts(B_IN)} AND ${hold('version')} = 2 AND ${hold('hold_count')} = 2`, 'c second: the open hold was refreshed with B\'s new times')}
        ${ok(`(SELECT count(*) FROM public.dtr_source_conflicts WHERE guard_id = '${G}' AND resolution = 'held_closed_period' AND outcome IS NOT NULL) = 0`, 'c second: nothing was resolved')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL c (pre-1b reconcile, no exception for a held line): Keep releases the line, the reconcile rebuilds A\'s unedited cell (a new id; its confirmation would cascade away) and the resolver\'s own post-check refuses it: XX000, no Keep',
      payload: payloadOf({ reconcile: RECONCILE_OLD }), setup: setupHeld, inject: injC1(true),
      check: `${ok(`${out('w1')} = 'XX000'`, 'control c: the Keep dies on "Keep at A changed the time record"')}
        ${ok(`${cell('id')} = '${CELL}' AND ${nOpen} = 1`, 'control c: the refused Keep rolled back: the cell and the open hold are as before')}`,
      expect: 'pass',
    },
    {
      name: 'b2 RACE re-run (Rev 6 P3 2, A CLOSED): A\'s cell held FOR UPDATE; the end sound-off soft delete (rederive) queues on the row; B adds times, arriving second -> B waits on the ADVISORY lock, both commit, no 40P01, the cell stays at A with the start only, ONE open hold whose prior_* are those start-only values',
      setup: setupBoth, inject: injB2,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'b2: B\'s save must be shown waiting on the guard-day advisory lock')} ${ok(`${out('w1')} = 'ok' AND ${out('w2')} = 'ok'`, 'b2: both sessions commit')} ${noDeadlock('w1', 'w2')}
        ${cellIsAs(null, 'b2: the cell stays at A with the start-only values')}
        ${ok(`${nOpen} = 1 AND ${hold('prior_time_in')} = ${ts(T_START)} AND ${hold('prior_time_out')} IS NULL AND ${hold('prior_hours_worked')} IS NULL`, 'b2: one open hold; its prior_* are the start-only values the rebuild left')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL b2 (1a apply, no hold): the same interleaving ends with B\'s times over A\'s closed cell and no hold, so the arm above really tested the hold',
      payload: payloadOf({ apply: APPLY_1A }), setup: setupBoth, inject: injB2,
      check: `${ok(`${kind('w2')} = 'advisory'`, 'control b2: w2 waits on the advisory lock (1a\'s lock)')} ${ok(`${cell('detachment_id')} = '${B}' AND ${cell('source')} = 'dar' AND ${nOpen} = 0`, 'control b2: B overwrote A\'s cell and nothing is held')}`,
      expect: 'pass',
    },
  ],
}
