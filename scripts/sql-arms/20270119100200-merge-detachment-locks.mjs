// scripts/sql-arms/20270119100200-merge-detachment-locks.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #2924 PR 1 + PR 2 + PR 3 (+ #3145, #2696): the session-level proofs for supabase/migrations/20270119100100_merge_detachment_keeps_history.sql (PR 1), 20270123100000_merge_detachment_live_processes.sql (PR 2)
// and 20270124100100_merge_detachment_unblocks.sql (PR 3) that one pgTAP transaction cannot show: the phase-L lock order against every writer the plan names, and the isolation level. The payload is the newest body (20270130100100_merge_detachment_pool_member_ids.sql: the PR 3 body plus the pool member list step)
// (a superset of PR 1's and PR 2's order). PR 2 adds the requests (steps 7 / 7b), the licence-notice outbox (8b) and the reports' sends (S) to the order, and the #3145 review parent-cell lock; its arms are the ones
// marked "PR 2" / "#3145" / "(real)" below. PR 3 adds the sheet links (8c), src's children (9) and the two new arrival rechecks, and wraps the body (#2696): its arms are marked "PR 3".
// No arm makes the merge wait over the function's lock_timeout (15 s) except the one that proves the busy message: every holder is released by a bounded helper (WAIT_BLOCKED / WAIT_DONE: at most 100 x 0.1 s).
// The functional proofs (moves, refusals, the merge record, the exemption binding, the carry-over of live processes) are supabase/tests/merge_detachment_keeps_history.test.sql.
// THE WORLD (lib/merge-detachment-world.sql, generated from the replayed catalog) holds the tables and columns the REAL merge body names, their unique indexes and the real
// foreign keys to detachments with their real delete actions; no triggers. The payload is the REAL restated body. Writers are EMULATED by a session that takes the
// locks the way the real writer does (order cited per arm), then writes; their own proofs live in their own specs.
// Each race runs in both arrival orders where the writer can wait: A = the writer is in flight, the merge arrives and waits; B = the merge holds its locks, the writer arrives
// and waits. A writer that takes SEVERAL locks also runs order C (R1-S1): the writer takes its FIRST lock only, the spec waits until the merge is blocked on it, then the writer
// takes the rest. A and B run one side's whole body before the other starts, so only C can show an acquisition-order inversion as a deadlock. The supervisor insert has no C: the merge
// only TRIES its advisory (9b), it never waits for it. Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
//   iso      a REPEATABLE READ call is refused with the plain message and writes nothing.   rc: CONTROL, the same call in READ COMMITTED passes the isolation check.
//   letter   a letter wrapper (resignation advisory, then the letter row) INSERT / UPDATE / DELETE vs the merge, A and B: no deadlock, the letter ends at the kept site (#2948).
//   mcdo     a McDo store save (the store row, then the link to the kept site), and an unlink / delete of a listed store with a LOWER id than a linked one, A and B.
//   filing   a first filing at src by a NEW guard / a NEW employee (foreign-key check done, not committed) || merge: the merge waits on the src row, then says "run it again".
//   sup      a supervisor insert (advisory, then the site key-share) and reclassify_employee (employee, site, supervisor delete, advisory) vs the merge, with a gapless client and
//            without, A and B: no deadlock; the merge finishes (or says "run it again").
//   apply    sa_territory_apply (renumber advisory first) vs the merge, A and B.
//   gapless  a store save holding a sibling site of a gapless client and then the kept site, vs the merge.
//   dmc      a DMC insert at the kept site while the merge holds it: the insert waits, then lands.
//   clash    (R1-B3) a DAR clash insert in flight at src vs the merge: the merge is refused (its SHARE lock on the clash table is TRIED), or the insert waits for the merge; no deadlock.
//            The REAL restated dar_record_claim_clash (2b of the migration) in all three orders: it takes the attempt site FOR KEY SHARE first, so a recorder that arrives while the merge
//            holds the site finds it gone and writes nothing (B), and one that holds it first commits a clash the merge then refuses on (A, C). No clash may name the deleted site.
//   reports  (R1-B6, R2-S1) an approval of a src McDo report that also creates its send (the report row lock) vs the merge, A and B: the merge locks the reports of both sites after the site rows;
//            when the approval wins (A) the merge is refused by C10 and the source stays; when the merge wins (B) the approved report and its send end at the kept site.
//   template (R2-B1) a draft-question save (the version row, then its questions) vs the merge, A: the questions the save committed are in the merge record, none is deleted unrecorded.
//            (R2-F1) publish_inspection_template_version (version row, THEN the template row) vs the merge, A / B / C: the merge takes the versions before the templates, no deadlock.
//   posts    (R2-B2) an admin edit of a src post (the post row) vs the merge, A and B: the merge moves the post as the edit left it, never its stale copy.
//            (R3-B4, owner 12-05: refuse while src has an open proposal) save_post_proposal_draft of a src draft (the proposal row, THEN its items) vs the merge, A / C: no deadlock; the merge is refused
//            (B is not run: a merge refused at once never blocks the save) and the proposal and the save's items stay at the source.
//            (owner 12-05) the creation of a src draft proposal vs the merge, A / B: in A the insert is in flight, the merge waits for it at the site row and is then refused; in B the merge holds the site, the
//            insert waits on its foreign key and fails once the site is gone: no draft proposal can slip in behind the check.
//            (R5-F1) save_post_proposal_draft of the KEPT site's draft vs the merge, A / B / C: no deadlock; the merge waits for the save and reserves the codes the save committed.
//   itemrace (R9-B1) a submit of a draft proposal in flight (uncommitted) vs a direct item write whose policy check already saw the draft: the item trigger waits for the submit and then refuses a
//            signed-in non-admin writer (EWT01), leaving the item as it was; the admin tier and a writer with no session still write. The policy is not in the world (no RLS): the arm starts at the write.
//            Not a merge race.
//            (R10-B2) a signed-in supervisor covering only the source site edits an item of a draft template there while the merge holds the template (9e) and moves it to the kept site: the item
//            trigger re-checks the writer's coverage at the parent's CURRENT site after the wait and refuses (EWT01); the item is left as it was. Order B (the merge holds, the writer waits).
//   approve  (#3037, #3060) the REAL apply_post_proposal (sliced from 20270122100000: the site row FOR KEY SHARE, THEN the proposal row) vs the merge. #3037: the approval of the src's submitted proposal
//            (an update item, DAR switch-on) in orders A and G. #3060: the approval of the kept site's submitted proposal with one create item, A / B / G. G (R1-S1 of the approval): the real writer pauses
//            at a gate trigger inside its own body (statement trigger, acts only in session race_s1, once per transaction) until the merge is blocked on it, then finishes; the gate trigger is part of the
//            arm's setup and sits where the old body held the proposal and wanted the site row. No order may deadlock; the merge and the approval both finish. (B is not run for #3037: the merge refuses at once.)
//            A proposal moved to another site while the approval waits for its row (no merge): the approval is refused (P0001) and writes nothing.
//            The site row deleted and re-created under the same id (with the proposal) while the approval waits for its key-share: the lock matched no row, so the approval is refused (P0001), writes nothing.
//   snapshot (R4-B1) a snapshot refresh (compute_demand_snapshot upserts today's row of each site, touching no detachments row) in flight on the kept site's row vs the merge, A: the merge waits
//            for it, so the recovery copy of that row is the refreshed row, not the one the refresh was about to replace.
import fs from 'node:fs'
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270119100100_merge_detachment_keeps_history.sql'
const WORLD = fs.readFileSync('scripts/sql-arms/lib/merge-detachment-world.sql', 'utf8')
const TABLES = slice(MIG, 'create table if not exists public.detachment_merges (', 'comment on table public.detachment_merge_rows')

const C = id(900), S = id(511), D = id(512), X1 = id(501), X2 = id(521)
const E1 = id(101), E2 = id(102), NEWE = id(103), NEWG = id(104), L1 = id(201), L2 = id(202), L3 = id(203)
const M1 = id(401), MLOW = id(402), MHIGH = id(403)

// the REAL recorder (restated by the migration) and the helpers it calls (20270116210000), sliced from their files
const CLAIMS = 'supabase/migrations/20270116210000_dar_payroll_claims.sql'
const RECORDER = slice(MIG, 'CREATE OR REPLACE FUNCTION public.dar_record_claim_clash(', 'REVOKE ALL ON FUNCTION public.dar_record_claim_clash').split('\n').slice(0, -1).join('\n')
const CLAIM_HELPERS = `${slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock_key(', 'SELECT pg_catalog.pg_advisory_xact_lock(public.dar_claim_lock_key')}
$fn$;
${slice(CLAIMS, 'CREATE OR REPLACE FUNCTION public.dar__claim_decision(', '   LIMIT 1')}
$fn$;`

// PR 2 (20270123100000): the tables, columns and helpers the PR 2 body names that the generated world does not hold (no triggers; the helpers are stand-ins: their own proofs are the pgTAP file and the McDo specs)
const MIG3 = 'supabase/migrations/20270130100100_merge_detachment_pool_member_ids.sql' // the newest merge_detachment body (20270124100100 + the pool member list step, #3054 / #3418)
const WORLD2 = `
-- #3054 / #3418: the pool member list step reads and writes these four columns of demand_snapshots on every merge
ALTER TABLE public.demand_snapshots ADD COLUMN IF NOT EXISTS pool_member_ids uuid[], ADD COLUMN IF NOT EXISTS pool_split_unknown boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS regular_ds_count integer NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS regular_ns_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.uir_mcdo_sends ADD COLUMN IF NOT EXISTS chain_group text, ADD COLUMN IF NOT EXISTS store_hash text;
ALTER TABLE public.licence_applied_ops ADD COLUMN IF NOT EXISTS applied_status text;
CREATE TABLE public.uir_mcdo_attempts (uir_id uuid, target text, phase text);
ALTER TABLE public.guard_uirs ADD COLUMN IF NOT EXISTS risk_category text, ADD COLUMN IF NOT EXISTS incident_type text;
CREATE TABLE public.guard_requests (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, request_type text, status text DEFAULT 'pending', subject_guard_id uuid,
  detachment_id uuid REFERENCES public.detachments(id), admin_assigned_detachment_id uuid REFERENCES public.detachments(id));
CREATE TABLE public.guard_request_licence_overrides (request_id uuid PRIMARY KEY, target_detachment_id uuid, used_at timestamptz);
CREATE TABLE public.licence_posting_grants (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, txid bigint DEFAULT txid_current(), kind text, employee_id uuid, new_detachment_id uuid, relabel_from uuid, path text);
CREATE TABLE public.licence_status_changes (employee_id uuid PRIMARY KEY, prior_detachment_id uuid, new_detachment_id uuid, new_status text);
CREATE TABLE public.doc201_licence_notice_outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, stage text, recipient_role text, recipient_user_id uuid, employee_id uuid, detachment_id uuid, channel text, batch_key text,
  state text DEFAULT 'pending', suppressed_reason text, claim_token uuid, claimed_at timestamptz, email_payload jsonb, updated_at timestamptz DEFAULT now());
CREATE TABLE public.doc201_licence_notice_members (outbox_id bigint, employee_id uuid, dropped_reason text);
CREATE FUNCTION public.mcdo_lock_send_rows(p_uir_ids uuid[]) RETURNS integer LANGUAGE plpgsql AS $f$ BEGIN PERFORM 1 FROM public.uir_mcdo_sends WHERE uir_id = ANY (p_uir_ids) ORDER BY uir_id FOR UPDATE; RETURN 0; END $f$;
CREATE FUNCTION public.mcdo_chain_group(p_det uuid, p_colour text, p_type text, p_pick uuid) RETURNS text LANGUAGE sql AS $f$ SELECT coalesce(p_det::text, '') || '|' || coalesce(p_colour, '') || '|' || coalesce(p_type, '') $f$;
CREATE FUNCTION public.mcdo_effective_pick(p_det uuid, p_store uuid, p_pick uuid) RETURNS uuid LANGUAGE sql AS $f$ SELECT NULL::uuid $f$;
CREATE FUNCTION public.mcdo_chain_dirty_queue(p_groups text[]) RETURNS void LANGUAGE sql AS $f$ SELECT 1 $f$;
CREATE FUNCTION public.mcdo_chain_dirty_flush() RETURNS void LANGUAGE sql AS $f$ SELECT 1 $f$;
CREATE FUNCTION public.doc201_licence_supervisor_users(p_det uuid) RETURNS TABLE (user_id uuid, email text) LANGUAGE sql AS $f$ SELECT NULL::uuid, NULL::text WHERE false $f$;
`

// PR 3 (20270124100100): the tables and columns the PR 3 body names that the generated world does not hold (no triggers). Real delete actions: RESTRICT where the live catalog has RESTRICT, NO ACTION elsewhere.
const PR3_TABLES = [['arrival_discipline_escalations', 'detachment_id', 'a'], ['awol_cases', 'detachment_id', 'a'], ['deployment_soundoffs', 'detachment_id', 'a'], ['employee_offenses', 'detachment_id', 'a'],
  ['ias_records', 'detachment_id', 'a'], ['single_post_recon_escalations', 'detachment_id', 'a'], ['biometric_import_batches', 'detachment_id', 'r'], ['biometric_scans', 'detachment_id', 'r'],
  ['biometric_scan_events', 'detachment_id', 'r'], ['manhour_documents', 'detachment_id', 'r'], ['dar_relief_coverage', 'source_detachment_id', 'r']]
const WORLD3 = `
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS area text, ADD COLUMN IF NOT EXISTS end_date date;
ALTER TABLE public.detachments ADD FOREIGN KEY (parent_detachment_id) REFERENCES public.detachments(id) ON DELETE RESTRICT;
CREATE FUNCTION public.detachment_today_pht() RETURNS date LANGUAGE sql AS $f$ SELECT current_date $f$;
${PR3_TABLES.map(([t, c, k]) => `CREATE TABLE public.${t} (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, ${c} uuid REFERENCES public.detachments(id) ON DELETE ${k === 'r' ? 'RESTRICT' : 'NO ACTION'});`).join('\n')}
-- (R1-B1, R1-B6) the columns the saved-DMC refusal and the kept site's store-code record read
ALTER TABLE public.dmc_documents ADD COLUMN pdf_path text, ADD COLUMN signed_pdf_path text;
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS store_code text;
-- (R1-B2) the columns the merge's running-upload refusal reads; 'ready' so a seeded batch is not an upload in flight
ALTER TABLE public.biometric_import_batches ADD COLUMN status text DEFAULT 'ready', ADD COLUMN uploaded_at timestamptz DEFAULT now();
CREATE TABLE public.biometric_violations (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, detachment_id uuid REFERENCES public.detachments(id) ON DELETE RESTRICT, guard_id uuid, work_date date, shift text, violation_type text, status text DEFAULT 'pending', ias_id uuid);
CREATE UNIQUE INDEX biometric_violations_natural_key_live ON public.biometric_violations (detachment_id, guard_id, work_date, shift, violation_type) WHERE status <> 'auto_resolved';
CREATE TABLE public.master_sheet_links (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, sheet_row_id text NOT NULL, detachment_id uuid UNIQUE REFERENCES public.detachments(id) ON DELETE RESTRICT);
`

const fixture = `
${WORLD}
${WORLD2}
${WORLD3}
${TABLES}
${CLAIM_HELPERS}
${RECORDER}
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS store_group int;
CREATE FUNCTION public.resignation_lock(p_employee_id uuid) RETURNS void LANGUAGE sql AS $f$ SELECT pg_advisory_xact_lock(hashtext('ew_resign:' || p_employee_id::text)) $f$;
CREATE TABLE public.race_results (session text, outcome text);
INSERT INTO public.clients (id, gapless_store_groups) VALUES ('${C}', true);
INSERT INTO public.detachments (id, name, client_id) VALUES ('${S}', 'Src', '${C}'), ('${D}', 'Dst', '${C}'), ('${X1}', 'Sibling low', '${C}'), ('${X2}', 'Sibling high', '${C}');
INSERT INTO public.employees (id, detachment_id) VALUES ('${E1}', '${S}'), ('${E2}', '${S}');
INSERT INTO public.employee_document_records (id, employee_id, filing_site_id) VALUES ('${L1}', '${E1}', '${S}'), ('${L2}', '${E1}', '${S}'), ('${L3}', '${E2}', '${S}');
INSERT INTO public.stores (id, detachment_id) VALUES ('${id(301)}', '${S}');
INSERT INTO public.mcdo_stores (id, detachment_id) VALUES ('${M1}', NULL), ('${MLOW}', NULL), ('${MHIGH}', NULL);
INSERT INTO public.mcdo_detachment_recon (detachment_id, classification) VALUES ('${S}', 'roving');
INSERT INTO public.mcdo_roving_stores (detachment_id, mcdo_store_id) VALUES ('${S}', '${M1}'), ('${S}', '${MLOW}');
`

// ---- gates (the model of 20270105110100-guard-soundoff-one-store-db.mjs) ------------------------------------------------------------------------------------------
const GATE_SLEEPING = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never reached its wait';
END $g$;`
// s1 commits once s2 has written its outcome (a merge that is refused at once is never blocked)
const WAIT_DONE = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never finished';
END $w$;`
// s1 commits once s2 is seen BLOCKED by it on any lock
const WAIT_BLOCKED = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 was never blocked';
END $w$;`
// order G: after the paused writer finishes, s1 commits once the merge is seen blocked by it, or has already written its outcome (a writer that was the deadlock victim released its locks, so the
// merge is no longer blocked: the check then names the 40P01 instead of a wait that timed out)
const WAIT_BLOCKED_OR_DONE = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 was neither blocked nor finished';
END $w$;`
const tryDo = (session, sql) => `DO $x$ BEGIN ${sql}; INSERT INTO public.race_results VALUES ('${session}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${session}', 'refused:' || SQLSTATE || ':' || SQLERRM); END $x$;`
const MERGE = `PERFORM public.merge_detachment('${S}', '${D}')`
const gone = `NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}')`
const out = (session, cond) => `(SELECT outcome FROM public.race_results WHERE session = '${session}') ${cond}`
const noDeadlock = (...sessions) => assert(`NOT EXISTS (SELECT 1 FROM public.race_results WHERE session IN (${sessions.map((s) => `'${s}'`).join(',')}) AND outcome LIKE '%40P01%')`, 'no session may have been a deadlock victim')

// one race in one arrival order. A: the writer (s1) is in flight, the merge (s2) arrives and waits. B: the merge (s1) holds its locks, the writer (s2) arrives and waits.
// C (writer = { first, rest }): s1 (the writer) takes its first lock, waits until s2 (the merge) is blocked, takes the rest, commits.
const LABEL = { A: 'writer in flight, merge waits', B: 'merge holds, writer waits', C: 'writer holds its first lock, merge blocks on it, writer takes the rest',
  G: 'writer pauses inside its body until the merge is blocked on it, then finishes' }
const race = (name, { setup = '', writer, order, mergeOk = true, writerOkLike = `= 'ok'`, check = '', mergeNeverBlocks = false }) => {
  const m = order === 'B' ? 's1' : 's2'
  const w = order === 'B' ? 's2' : 's1'
  const full = typeof writer === 'string' ? writer : `${writer.first}; ${writer.rest}`
  const gateA = mergeNeverBlocks ? WAIT_DONE : order === 'G' ? WAIT_BLOCKED_OR_DONE : WAIT_BLOCKED
  return {
    name: `${name} [${order}: ${LABEL[order]}]`,
    setup,
    race: order === 'A' || order === 'G'
      ? { s1: `BEGIN; ${tryDo(w, full)} ${gateA} COMMIT;`, s2: `${GATE_SLEEPING} ${tryDo(m, MERGE)}` }
      : order === 'B'
        ? { s1: `BEGIN; ${tryDo(m, MERGE)} ${WAIT_BLOCKED} COMMIT;`, s2: `${GATE_SLEEPING} ${tryDo(w, full)}` }
        : { s1: `BEGIN; DO $f$ BEGIN ${writer.first}; END $f$; ${WAIT_BLOCKED} ${tryDo(w, writer.rest)} COMMIT;`, s2: `${GATE_SLEEPING} ${tryDo(m, MERGE)}` },
    check: `${noDeadlock('s1', 's2')}
      ${assert(mergeOk === true ? out(m, `= 'ok'`) : out(m, mergeOk), `${name}: the merge outcome`)}
      ${assert(out(w, writerOkLike), `${name}: the writer outcome`)}
      ${check}`,
    expect: 'pass',
  }
}
const both = (name, def) => ['A', 'B'].map((order) => race(name, { ...def, order }))
// a writer of several locks ({ first, rest }) also runs order C
const all3 = (name, def) => ['A', 'B', 'C'].map((order) => race(name, { ...def, order }))
const plain = `UPDATE public.clients SET gapless_store_groups = false WHERE id = '${C}';`

const letterNow = `(SELECT detachment_id FROM public.employees WHERE id = '${E1}')`
const RL = `PERFORM public.resignation_lock('${E1}')`
const letterOps = {
  insert: { sql: { first: RL, rest: `INSERT INTO public.employee_document_records (id, employee_id, filing_site_id) VALUES ('${id(210)}', '${E1}', ${letterNow})` },
    check: assert(`(SELECT filing_site_id FROM public.employee_document_records WHERE id = '${id(210)}') = '${D}'`, 'letter insert: the new letter must end at the kept site') },
  update: { sql: { first: RL, rest: `UPDATE public.employee_document_records SET filing_site_id = ${letterNow} WHERE id = '${L1}'` },
    check: assert(`(SELECT filing_site_id FROM public.employee_document_records WHERE id = '${L1}') = '${D}'`, 'letter update: the letter must end at the kept site') },
  delete: { sql: { first: RL, rest: `DELETE FROM public.employee_document_records WHERE id = '${L2}'` },
    check: assert(`NOT EXISTS (SELECT 1 FROM public.employee_document_records WHERE id = '${L2}' OR filing_site_id = '${S}')`, 'letter delete: the letter is gone and none stays at the source') },
}
const supWriter = `PERFORM pg_advisory_xact_lock(hashtext('sa_territory_write')); INSERT INTO public.detachment_supervisors (detachment_id, employee_id) VALUES ('${S}', '${E2}')`
// reclassify_employee (20270110100100:99-135): employee FOR UPDATE -> site FOR NO KEY UPDATE -> supervisor DELETE -> advisory
const reclassWriter = { first: `PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR UPDATE`,
  rest: `PERFORM 1 FROM public.detachments WHERE id = '${S}' FOR NO KEY UPDATE; DELETE FROM public.detachment_supervisors WHERE employee_id = '${E1}'; PERFORM pg_advisory_xact_lock(hashtext('sa_territory_write'))` }
const fkOrGone = `LIKE 'ok' OR (SELECT outcome FROM public.race_results WHERE session = '${'__'}') IS NULL`

// ---- the data-driven arm (Fable F11.2): ONE src-only row for every foreign-key column of the world, each with its PLANNED outcome ----------------------------------------
// moved = the row names the kept site afterwards and none names the source; dropped = a cache row, gone by design; archived = gone and present in detachment_merge_rows.
// Columns of PR 2 / PR 3 are not in this world (the real body does not name their tables). The last assert fails when the world has an FK column nobody planned for.
const ONE = (t, cols = '') => [t, 'detachment_id', cols]
const PLAN = {
  moved: [...['augmentation_reports', 'beyond_12_hours', 'client_exam_scores', 'dar_supervisor_coverage', 'detachment_ddos', 'detachment_shift_change_requests', 'deviation_actions',
    'doc201_renewal_submissions', 'dtr_conflict_resolutions', 'dtr_source_conflicts', 'duty_extensions', 'employee_classification_changes', 'employee_employment_episodes',
    'guard_fatigue_alerts', 'guard_movement_reports', 'guard_slot_history', 'idof_entries', 'idof_import_aliases', 'inspection_assignments', 'inspection_findings',
    'inspection_submissions', 'roster_drafts', 'sa_critical_incidents', 'sa_other_activities', 'store_group_relievers', 'stores', 'supervisor_notifications', 'temp_out_guards',
    'undertime_reports', 'guard_uirs', 'guard_requests', 'admin_notifications', 'dar_escalations', 'ddo_regen_requests', 'demand_snapshots', 'detachment_roster_snapshots', 'dmc_added_guards',
    'doc201_detachment_targets', 'inspection_configs', 'inspection_round_windows', 'master_sheet_auto_pair_blocks', 'screening_criteria', 'training_cadence_overrides',
    'training_curriculum_assignments', 'training_retro_exemptions', 'branch_guard_slots', 'dar_templates', 'detachment_posts', 'detachment_supervisors',
    'detachment_supervisor_allowance', 'dq_notify_claims', 'inspection_quadrants', 'inspection_templates', 'manhour_period_totals', 'master_sheet_differences', 'unmanned_post_reviews',
    'sa_inspections_det', 'sa_inspections_planet_sports_det', 'employees'].map((t) => ONE(t)),
  // (owner 12-05) an open proposal at the source is refused, so the src-only row is history (rejected) and moves unchanged
  ['detachment_post_proposals', 'detachment_id', `, status, reject_reason`, `, 'rejected', 'old'`],
  ['dtr_entries', 'detachment_id', `, guard_id`, `, '${id(61)}'`], ['guard_soundoffs', 'detachment_id', `, guard_id`, `, '${id(62)}'`],
  ['notifications', 'related_detachment_id', '', ''], ['guard_movement_reports', 'prior_detachment_id', '', ''], ['guard_requests', 'admin_assigned_detachment_id', '', ''],
  ['sa_inspections_sp', 'store_id', '', ''], ['sa_inspections_planet_sports_sp', 'store_id', '', ''],
  ['mcdo_detachment_recon', 'detachment_id', `, classification`, `, 'roving'`], ['mcdo_roving_stores', 'detachment_id', `, mcdo_store_id`, `, '${M1}'`],
  ['sa_territory_proposal_rows', 'detachment_id', '', '']],
  dropped: [['detachment_coverage_health', 'detachment_id']],
  archived: [['detachment_dar_hours_history', 'detachment_id']],
}
const ddSeed = [`INSERT INTO public.detachments (id, name) VALUES ('${id(71)}', 'Other A'), ('${id(72)}', 'Other B');`]
const ddAsserts = []
for (const [t, col, xc = '', xv = ''] of PLAN.moved) {
  ddSeed.push(`INSERT INTO public.${t} (${col}${xc}) VALUES ('${S}'${xv});`)
  ddAsserts.push(assert(`EXISTS (SELECT 1 FROM public.${t} WHERE ${col} = '${D}') AND NOT EXISTS (SELECT 1 FROM public.${t} WHERE ${col} = '${S}')`, `data-driven: ${t}.${col} must move to the kept site`))
}
// the two-column pairs: one row per column; the pair is re-sorted, so only "names the kept site, none names the source" can be asserted
for (const [t, a, b] of [['detachment_duplicate_dismissals', 'detachment_a_id', 'detachment_b_id'], ['detachment_grouping_dismissals', 'main_id', 'sub_id']]) {
  ddSeed.push(`INSERT INTO public.${t} (${a}, ${b}) VALUES ('${S}', '${id(71)}'), ('${id(72)}', '${S}');`)
  ddAsserts.push(assert(`(SELECT count(*) FROM public.${t} WHERE '${D}' IN (${a}, ${b})) = 2 AND NOT EXISTS (SELECT 1 FROM public.${t} WHERE '${S}' IN (${a}, ${b}))`, `data-driven: ${t} (${a}, ${b}) must move`))
}
ddSeed.push(`INSERT INTO public.mcdo_roving_stores (detachment_id, mcdo_store_id) VALUES ('${S}', '${id(404)}') ON CONFLICT DO NOTHING;`)
for (const [t, col] of PLAN.dropped) {
  ddSeed.push(`INSERT INTO public.${t} (${col}) VALUES ('${S}');`)
  ddAsserts.push(assert(`NOT EXISTS (SELECT 1 FROM public.${t} WHERE ${col} IN ('${S}'))`, `data-driven: ${t} is a cache dropped with the source`))
}
for (const [t, col] of PLAN.archived) {
  ddSeed.push(`INSERT INTO public.${t} (id, ${col}) VALUES (1, '${S}');`)
  ddAsserts.push(assert(`NOT EXISTS (SELECT 1 FROM public.${t} WHERE ${col} = '${S}') AND EXISTS (SELECT 1 FROM public.detachment_merge_rows WHERE table_name = '${t}')`, `data-driven: ${t} must be archived in the merge record`))
}
const PLANNED = [...PLAN.moved.map((p) => `${p[0]}.${p[1]}`), 'detachment_duplicate_dismissals.detachment_a_id', 'detachment_duplicate_dismissals.detachment_b_id',
  'detachment_grouping_dismissals.main_id', 'detachment_grouping_dismissals.sub_id', ...PLAN.dropped.map((p) => `${p[0]}.${p[1]}`), ...PLAN.archived.map((p) => `${p[0]}.${p[1]}`),
  // the DAR lines are refused (C3) and the PR 2 / PR 3 columns still behave as today: not part of this arm
  'dar_entries.detachment_id', 'dar_handover_notes.detachment_id', 'dmc_documents.detachment_id', 'mcdo_stores.detachment_id', 'guard_movement_reports.borrowed_to_detachment_id',
  // PR 3: plain moves, one statement per column (the per-column catalog test in the pgTAP file pins each statement; the rows themselves are moved there)
  ...PR3_TABLES.map(([t, c]) => `${t}.${c}`), 'biometric_violations.detachment_id', 'master_sheet_links.detachment_id', 'detachments.parent_detachment_id']
ddAsserts.push(assert(`NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'public.detachments'::regclass AND c.conrelid::regclass::text || '.' || a.attname NOT IN (${PLANNED.map((p) => `'${p}'`).join(', ')}))`,
  'data-driven: a foreign-key column of the world has no planned outcome'))

const T1 = id(811), T2 = id(812), V1 = id(821), V2 = id(822), V3 = id(823), V4 = id(824), QOLD = id(831), QNEW = id(832)
const templatesSeed = `INSERT INTO public.inspection_templates (id, detachment_id, current_version_id) VALUES ('${T1}', '${S}', '${V1}'), ('${T2}', '${D}', '${V3}');
  INSERT INTO public.inspection_template_versions (id, template_id, version_no, published_at) VALUES ('${V1}', '${T1}', 1, now()), ('${V2}', '${T1}', 2, NULL), ('${V3}', '${T2}', 1, now()), ('${V4}', '${T2}', 2, NULL);
  INSERT INTO public.inspection_questions (id, version_id) VALUES ('${QOLD}', '${V2}');`
// replace_inspection_draft_questions (20260704110000:195-233): the version row FOR UPDATE, then the question set is replaced
const saveQuestions = `PERFORM 1 FROM public.inspection_template_versions WHERE id = '${V2}' FOR UPDATE; DELETE FROM public.inspection_questions WHERE version_id = '${V2}'; INSERT INTO public.inspection_questions (id, version_id) VALUES ('${QNEW}', '${V2}')`
// publish_inspection_template_version (20260704110000:239-269): the version row FOR UPDATE, then published_at, THEN the template row
const publish = { first: `PERFORM 1 FROM public.inspection_template_versions WHERE id = '${V2}' FOR UPDATE`,
  rest: `UPDATE public.inspection_template_versions SET published_at = now() WHERE id = '${V2}'; UPDATE public.inspection_templates SET current_version_id = '${V2}' WHERE id = '${T1}'` }
const PX = id(841)
const postsSeed = `INSERT INTO public.detachment_posts (id, detachment_id, post_code, display_order, updated_at) VALUES ('${PX}', '${S}', 'P1', 10, '2026-11-01 00:00+00');`

// R3-B4 (owner 12-05: the merge refuses while src has an open proposal): a src draft with a create item whose code the kept site holds (P1). save_post_proposal_draft (20260916140000:42-63): the proposal row FOR UPDATE, then the old items are deleted and the
// new set inserted (here: one item with the same colliding code)
const SP = id(851), SI = id(852), SN = id(853), SD = id(854)
const saveSeed = `INSERT INTO public.detachment_posts (id, detachment_id, post_code) VALUES ('${SD}', '${D}', 'P1');
  INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${SP}', '${S}', 'draft');
  INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${SI}', '${SP}', 'create', 'P1');`
const NP = id(855)
const newDraft = `INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${NP}', '${S}', 'draft')`
const OPEN_REFUSAL = `LIKE 'refused:P0001:%open post proposal%'`
const saveDraft = { first: `PERFORM 1 FROM public.detachment_post_proposals WHERE id = '${SP}' FOR UPDATE`,
  rest: `DELETE FROM public.detachment_post_proposal_items WHERE proposal_id = '${SP}'; INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${SN}', '${SP}', 'create', 'P1')` }

// R5-F1: the kept site's draft proposal creates Z9; the source has a live P1. The save (the proposal row FOR UPDATE, then its items replaced) makes it create P1: a merge that waits for the
// save renames the moved post, one that does not reads the old item
const DP = id(871), DI = id(872), DN = id(873), SPX = id(874)
const dstDraftSeed = `INSERT INTO public.detachment_posts (id, detachment_id, post_code, display_order) VALUES ('${SPX}', '${S}', 'P1', 10);
  INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${DP}', '${D}', 'draft');
  INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${DI}', '${DP}', 'create', 'Z9');`
const saveDstDraft = { first: `PERFORM 1 FROM public.detachment_post_proposals WHERE id = '${DP}' FOR UPDATE`,
  rest: `DELETE FROM public.detachment_post_proposal_items WHERE proposal_id = '${DP}'; INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${DN}', '${DP}', 'create', 'P1')` }

// R4-B1: the date both sites have a snapshot on: the source's row is the pool main, the kept site's row a sub-site. The refresh (compute_demand_snapshot's upsert, 20261222100200:475-528) rewrites the kept row
const SNAP_A = id(861), SNAP_B = id(862), REFRESHED = '2026-12-01 00:00+00'
const snapSeed = `INSERT INTO public.demand_snapshots (id, detachment_id, snapshot_date, pool_detachment_id, pool_on_duty, computed_at) VALUES ('${SNAP_A}', '${S}', '2026-11-03', '${S}', 4, '2026-11-03 00:00+00'), ('${SNAP_B}', '${D}', '2026-11-03', '${S}', NULL, '2026-11-03 00:00+00');`

// #3145 (PR 2): a coverup review recorded at src whose parent cell sits at a THIRD site. The review trigger (not in this world) takes the parent cell FOR SHARE on every UPDATE of the review; the
// stand-in below does the same. rederive_dtr_cell (ladder #10: its DELETE of the cell cascades to the review) and the review writer (#13) both take the cell (L6) and then the review row; the merge
// took the review row first (R14-B1) and then wanted the cell through that trigger: a cycle with either writer. The merge now locks the cells FOR SHARE first.
const CELL = id(980), CELLG = id(981)
const reviewSeed = `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date) VALUES ('${CELL}', '${CELLG}', '${X1}', '2026-11-01');
  INSERT INTO public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) VALUES ('${CELL}', '${S}');
  CREATE FUNCTION public.review_parent_share() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM 1 FROM public.dtr_entries WHERE id = NEW.dtr_entry_id FOR SHARE; RETURN NEW; END $f$;
  CREATE TRIGGER review_parent_share BEFORE UPDATE ON public.sa_coverup_reviews FOR EACH ROW EXECUTE FUNCTION public.review_parent_share();`
const cellFirst = `PERFORM 1 FROM public.dtr_entries WHERE id = '${CELL}' FOR UPDATE`
const rederiveWriter = { first: cellFirst, rest: `DELETE FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}'; DELETE FROM public.dtr_entries WHERE id = '${CELL}'` }
const reviewWriter = { first: cellFirst, rest: `UPDATE public.sa_coverup_reviews SET notes = 'edited' WHERE dtr_entry_id = '${CELL}'` }

// PR 2 seeds: one pending, never-frozen supervisor notice at src; one open swap request whose subject (E1) is at src
const OUTBOX_USER = id(990), REQ = id(991)
const outboxSeed = `INSERT INTO public.doc201_licence_notice_outbox (stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, state)
  VALUES ('expired', 'supervisor', '${OUTBOX_USER}', '${S}', 'in_app', 'cron:2026-12-01:00000000-0000-4000-8000-000000000001', 'pending');`
const reqSeed = `INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id) VALUES ('${REQ}', 'swap_day_off', 'pending', '${E1}', '${S}');`

const RG = id(65), RP = id(701), RH = id(702)
const recSeed = `INSERT INTO public.detachment_posts (id, detachment_id, post_code) VALUES ('${RP}', '${S}', 'P1');
  INSERT INTO public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id, shift, post_id) VALUES ('${id(703)}', '${RG}', '2026-11-01', '${X1}', 'DS', '${RH}');`
const recCall = `PERFORM public.dar_record_claim_clash('${RG}', '2026-11-01', '${S}', '${RP}', 'DS', 'present', NULL, NULL, NULL, 'submit')`
const clashNamesSrc = `EXISTS (SELECT 1 FROM public.dar_claim_clashes WHERE attempt_detachment_id = '${S}' OR holder_detachment_id = '${S}')`
const c3Refused = `= 'refused:P0001:This site has DAR lines — merging it needs a payroll review; not supported.'`

// R9-B1: the REAL item trigger (2b of the migration) on a proposal table that has the version column; is_admin_tier is a stub (the profiles table is not in the world) that answers from the claim's sub, and is_active_user a stub that is always true (every writer here is active)
const BUMP = slice(MIG, 'create or replace function public.post_proposal_items_bump_parent()', 'revoke all on function public.post_proposal_items_bump_parent()')
const IP = id(950), II = id(951), ADM = id(952)
const itemRaceBase = `ALTER TABLE public.detachment_post_proposals ADD COLUMN updated_at timestamptz DEFAULT '2026-01-01 00:00+00';
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub', '') = '${ADM}' $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
${BUMP}
CREATE TRIGGER detachment_post_proposal_items_bump_parent AFTER INSERT OR UPDATE OR DELETE ON public.detachment_post_proposal_items FOR EACH ROW EXECUTE FUNCTION public.post_proposal_items_bump_parent();`
// is_inspection_supervisor is a stub (no employees / coverage tables here): the writer's coverage is "the site the stub names", which the arms below set per writer
const SUPV = id(953)
const supervisorStub = (site) => `CREATE FUNCTION public.is_inspection_supervisor(p_detachment_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT p_detachment_id = '${site}' AND coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub', '') = '${SUPV}' $f$;`
const itemRaceSeed = `${itemRaceBase}
${supervisorStub(D)}
INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${IP}', '${D}', 'draft');
INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${II}', '${IP}', 'create', 'A1');`
// s1 submits the draft and holds it uncommitted until s2 is blocked behind it; s2 is the direct item write (claims as given; '' = no session)
const itemRace = (name, claims, { outcomeLike, code }) => ({
  name: `itemrace: ${name}`,
  setup: itemRaceSeed,
  race: {
    s1: `BEGIN; UPDATE public.detachment_post_proposals SET status = 'submitted', updated_at = now() WHERE id = '${IP}'; ${WAIT_BLOCKED} COMMIT;`,
    s2: `${GATE_SLEEPING} ${claims ? `SELECT set_config('request.jwt.claims', '${claims}', false);` : ''} ${tryDo('s2', `UPDATE public.detachment_post_proposal_items SET post_code = 'B2' WHERE id = '${II}'`)}`,
  },
  check: `${noDeadlock('s1', 's2')}
    ${assert(out('s2', outcomeLike), `itemrace ${name}: the item write outcome`)}
    ${assert(`(SELECT status FROM public.detachment_post_proposals WHERE id = '${IP}') = 'submitted' AND (SELECT post_code FROM public.detachment_post_proposal_items WHERE id = '${II}') = '${code}'`, `itemrace ${name}: the proposal is submitted and the item is as expected`)}`,
  expect: 'pass',
})
const itemRaceArms = [
  // catches: an item edit committing onto a proposal that was submitted between the policy check and the write (the trigger's draft-only update matched nothing and returned quietly)
  itemRace('a signed-in supervisor item write waits for the submit, then is refused', `{"sub":"${SUPV}","role":"authenticated"}`,
    { outcomeLike: `= 'refused:EWT01:This proposal was submitted while you were editing it. Reload and try again.'`, code: 'A1' }),
  // catches: the refusal being unconditional (it must not stop the admin tier, nor a session-less writer such as merge_detachment, cron or a migration)
  itemRace('the admin tier is not refused', `{"sub":"${ADM}","role":"authenticated"}`, { outcomeLike: `= 'ok'`, code: 'B2' }),
  itemRace('a writer with no session is not refused', '', { outcomeLike: `= 'ok'`, code: 'B2' }),
]

// R10-B2: a supervisor who covers only the SOURCE site edits an item of a draft TEMPLATE there. The supervisor policy (not in this world) already passed at its snapshot, so the write starts at the trigger; the merge
// holds the template's parent lock (9e), moves the template to the kept site and commits; the trigger then re-reads the parent at the kept site, where the writer covers nothing, and refuses (EWT01).
// Without the coverage check the still-draft template accepted the edit at the kept site. Order B only: the merge must be the one holding the parent when the write arrives.
const TP = id(955), TI = id(956)
const templateSeed = `${itemRaceBase}
${supervisorStub(S)}
INSERT INTO public.detachment_post_proposals (id, detachment_id, template_name, status) VALUES ('${TP}', '${S}', 'Src template', 'draft');
INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code) VALUES ('${TI}', '${TP}', 'create', 'A1');`
const itemVsMergeArm = race('itemrace: a source-site supervisor edits a draft template item while the merge moves the template', {
  setup: templateSeed, order: 'B',
  writer: `PERFORM set_config('request.jwt.claims', '{"sub":"${SUPV}","role":"authenticated"}', false); UPDATE public.detachment_post_proposal_items SET post_code = 'B2' WHERE id = '${TI}'`,
  writerOkLike: `= 'refused:EWT01:You no longer cover this proposal''s site. Reload and try again.'`,
  check: assert(`${gone} AND (SELECT detachment_id FROM public.detachment_post_proposals WHERE id = '${TP}') = '${D}' AND (SELECT post_code FROM public.detachment_post_proposal_items WHERE id = '${TI}') = 'A1'`, 'itemrace template: the template moved to the kept site and the refused edit left the item as it was'),
})

// #3037 / #3060: the REAL apply_post_proposal, sliced from the new migration (the plan's failing-first run slices the same text from 20261020100100), with the helpers it calls from 20260915100100. All the
// columns the real body reads or writes, the helpers and the gate are the ARM's setup, so the shared fixture (and the data-driven arm) stay as they are.
const APPLY_MIG = 'supabase/migrations/20270122100000_apply_post_proposal_site_lock_first.sql'
const POST_RPCS = 'supabase/migrations/20260915100100_post_proposal_rpcs.sql'
const REAL_APPLY = slice(APPLY_MIG, 'CREATE OR REPLACE FUNCTION public.apply_post_proposal(', 'END $$;')
const approvalBase = `
ALTER TABLE public.detachment_posts ADD COLUMN IF NOT EXISTS post_name text, ADD COLUMN IF NOT EXISTS shift_filter text, ADD COLUMN IF NOT EXISTS days_active text[], ADD COLUMN IF NOT EXISTS post_type text,
  ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true, ADD COLUMN IF NOT EXISTS area_id uuid, ADD COLUMN IF NOT EXISTS ds_start time, ADD COLUMN IF NOT EXISTS ds_end time,
  ADD COLUMN IF NOT EXISTS ns_start time, ADD COLUMN IF NOT EXISTS ns_end time;
ALTER TABLE public.detachment_post_proposals ADD COLUMN IF NOT EXISTS idof_entry_id uuid, ADD COLUMN IF NOT EXISTS reviewed_by uuid, ADD COLUMN IF NOT EXISTS applied_at timestamptz, ADD COLUMN IF NOT EXISTS enable_dar boolean;
ALTER TABLE public.detachment_post_proposal_items ADD COLUMN IF NOT EXISTS note text, ADD COLUMN IF NOT EXISTS post_name text, ADD COLUMN IF NOT EXISTS shift_filter text, ADD COLUMN IF NOT EXISTS days_active text[],
  ADD COLUMN IF NOT EXISTS post_type text, ADD COLUMN IF NOT EXISTS area_id uuid, ADD COLUMN IF NOT EXISTS area_name text, ADD COLUMN IF NOT EXISTS ds_start time, ADD COLUMN IF NOT EXISTS ds_end time,
  ADD COLUMN IF NOT EXISTS ns_start time, ADD COLUMN IF NOT EXISTS ns_end time, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
ALTER TABLE public.detachments ADD COLUMN IF NOT EXISTS is_dar_enabled boolean DEFAULT false, ADD COLUMN IF NOT EXISTS dar_enabled_at timestamptz, ADD COLUMN IF NOT EXISTS dar_enabled_by_user_id uuid;
${slice(POST_RPCS, 'CREATE OR REPLACE FUNCTION public.post_proposal_after_table(', '$$;')}
${slice(POST_RPCS, 'CREATE OR REPLACE FUNCTION public.next_date_for_dow(', '$$;')}
CREATE FUNCTION public.idof_authorized_permanent(p_detachment_id uuid, p_date date, p_shift text) RETURNS int LANGUAGE sql AS $f$ SELECT 999 $f$;
${REAL_APPLY}`
// the gate: a STATEMENT trigger that runs only in session race_s1 and only once per transaction; it waits until race_s2 is blocked by this backend. The merge (race_s2) and the approval's own later writes to the table pass.
const gateOn = (event, table) => `CREATE FUNCTION public.race_gate() RETURNS trigger LANGUAGE plpgsql AS $g$ DECLARE i int; BEGIN
  IF current_setting('application_name') = 'race_s1' AND coalesce(current_setting('race.gated', true), '') = '' THEN
    PERFORM set_config('race.gated', '1', true);
    FOR i IN 1..100 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN NULL; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    RAISE EXCEPTION 'race setup: s2 was never blocked by the paused approval';
  END IF;
  RETURN NULL;
END $g$;
CREATE TRIGGER race_gate BEFORE ${event} ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION public.race_gate();`
const AU = id(970), AREV = id(971)
// #3037: the src's submitted proposal renames the src's post (windows unchanged: no IDOF), and the approval switches DAR on at the src
const A_POST = id(961), A_PROP = id(962), A_ITEM = id(963)
const seed3037 = `${approvalBase}
INSERT INTO public.detachment_posts (id, detachment_id, post_code, post_name, display_order, shift_filter, days_active, post_type, is_active) VALUES ('${A_POST}', '${S}', 'P1', 'Old name', 10, 'DS', '{monday}', 'permanent', true);
INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${A_PROP}', '${S}', 'submitted');
INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_id, post_name, sort_order) VALUES ('${A_ITEM}', '${A_PROP}', 'update', '${A_POST}', 'Renamed', 0);`
// #3060 (and the moved-site arm): the KEPT site's submitted proposal creates N1 (no DAR switch-on); src has one live post
const D_POST = id(964), D_PROP = id(965), D_ITEM = id(966)
const seed3060 = `${approvalBase}
INSERT INTO public.detachment_posts (id, detachment_id, post_code, post_name, display_order, shift_filter, days_active, post_type, is_active) VALUES ('${D_POST}', '${S}', 'P1', 'Src post', 10, 'DS', '{monday}', 'permanent', true);
INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${D_PROP}', '${D}', 'submitted');
INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code, post_name, shift_filter, days_active, post_type, sort_order) VALUES ('${D_ITEM}', '${D_PROP}', 'create', 'N1', 'New post', 'DS', '{monday}', 'permanent', 0);`
const approve = (proposal, enableDar) => `PERFORM public.apply_post_proposal('${proposal}', '${AREV}', ${enableDar})`
const approvalArms = [
  // catches: the approval holding the src proposal (old order) and then asking for the src site row (the DAR switch-on UPDATE) while the merge holds the site and waits for the proposal (#3037)
  ...['A', 'G'].map((order) => race('#3037 approval (real) of the src proposal with DAR switch-on', {
    setup: `${seed3037}${order === 'G' ? gateOn('UPDATE', 'detachment_post_proposals') : ''}`, order, writer: approve(A_PROP, true),
    check: assert(`${gone} AND (SELECT status || '/' || detachment_id FROM public.detachment_post_proposals WHERE id = '${A_PROP}') = 'approved/${D}' AND (SELECT post_name || '/' || detachment_id FROM public.detachment_posts WHERE id = '${A_POST}') = 'Renamed/${D}'`,
      '#3037: the src is gone, the proposal is approved at the kept site and the post is renamed and at the kept site'),
  })),
  // catches: the same inversion through a create item's foreign key on the KEPT site row (#3060)
  ...['A', 'B', 'G'].map((order) => race('#3060 approval (real) of the kept site proposal with a create item', {
    setup: `${seed3060}${order === 'G' ? gateOn('INSERT', 'detachment_posts') : ''}`, order, writer: approve(D_PROP, false),
    check: assert(`${gone} AND (SELECT status || '/' || detachment_id FROM public.detachment_post_proposals WHERE id = '${D_PROP}') = 'approved/${D}'
      AND (SELECT count(*) FROM public.detachment_posts WHERE detachment_id = '${D}' AND post_code IN ('N1', 'P1')) = 2`, '#3060: the src is gone, the proposal is approved at the kept site, the new post and the moved src post are at the kept site'),
  })),
  // catches: an approval that applies at a site whose row it did not lock first (the inversion back at that site): the proposal was moved while the approval waited for its row
  {
    name: 'approve: a proposal moved to another site while the approval waits for its row is refused and writes nothing',
    setup: seed3060,
    race: { s1: `BEGIN; UPDATE public.detachment_post_proposals SET detachment_id = '${X1}' WHERE id = '${D_PROP}'; ${WAIT_BLOCKED} COMMIT;`,
      s2: `${GATE_SLEEPING} ${tryDo('s2', approve(D_PROP, false))}` },
    check: `${noDeadlock('s1', 's2')}
      ${assert(out('s2', `LIKE 'refused:P0001:This proposal was moved to another site while it was being approved.%'`), 'moved site: the approval is refused with the plain message')}
      ${assert(`(SELECT status || '/' || detachment_id FROM public.detachment_post_proposals WHERE id = '${D_PROP}') = 'submitted/${X1}' AND NOT EXISTS (SELECT 1 FROM public.detachment_posts WHERE post_code = 'N1')`, 'moved site: the proposal stays submitted at its new site and no post was written')}`,
    expect: 'pass',
  },
  // catches: an approval that goes on after its site lock matched no row: another session holds the kept site's row, deletes it and re-creates the site and its submitted proposal under the SAME ids, then commits.
  // The approval's FOR KEY SHARE waits on the deleted row and locks nothing (READ COMMITTED); the proposal lock that follows sees the re-created proposal at the same site, so without the FOUND check it approves with no site lock.
  {
    name: 'approve: the site row was deleted and re-created under the same id while the approval waited for its lock: refused, nothing written',
    setup: seed3060,
    race: { s1: `BEGIN; DELETE FROM public.detachment_post_proposal_items WHERE proposal_id = '${D_PROP}'; DELETE FROM public.detachments WHERE id = '${D}';
      INSERT INTO public.detachments (id, name, client_id) VALUES ('${D}', 'Dst', '${C}');
      INSERT INTO public.detachment_post_proposals (id, detachment_id, status) VALUES ('${D_PROP}', '${D}', 'submitted');
      INSERT INTO public.detachment_post_proposal_items (id, proposal_id, op, post_code, post_name, shift_filter, days_active, post_type, sort_order) VALUES ('${D_ITEM}', '${D_PROP}', 'create', 'N1', 'New post', 'DS', '{monday}', 'permanent', 0);
      ${WAIT_BLOCKED} COMMIT;`,
      s2: `${GATE_SLEEPING} ${tryDo('s2', approve(D_PROP, false))}` },
    check: `${noDeadlock('s1', 's2')}
      ${assert(out('s2', `LIKE 'refused:P0001:The site of this proposal changed while it was being approved.%'`), 'recreated site: the approval is refused with the plain message')}
      ${assert(`(SELECT status FROM public.detachment_post_proposals WHERE id = '${D_PROP}') = 'submitted' AND NOT EXISTS (SELECT 1 FROM public.detachment_posts WHERE post_code = 'N1')`, 'recreated site: the proposal stays submitted and no post was written')}`,
    expect: 'pass',
  },
]

// PR 2, REAL writers (guard -> request): licence_dayoff_return_grant (20270111100300) and materialize_one_request (20270117100900), sliced from their migrations. Everything they call that holds no lock the merge
// wants (the licence core, the posting verdict, the audit tables) is a stand-in; licence_is_posting answers false, so the return grant ends right after its two lock statements ('ok', "not a posting"). The
// writer's first lock (the guard row) is taken by the spec, then the real function runs (order C: the merge is already blocked on that guard when the real body wants the request).
const RETURN_MIG = 'supabase/migrations/20270111100300_dayoff_return_bounded_locks_later_movement.sql'
const MATERIALIZE_MIG = 'supabase/migrations/20270117100900_materialize_deployment_gate.sql'
const REAL_RETURN = slice(RETURN_MIG, 'CREATE OR REPLACE FUNCTION public.licence_dayoff_return_grant(', '$function$;')
const REAL_MATERIALIZE = slice(MATERIALIZE_MIG, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', '$function$;')
const REQ2 = id(993)
const realWritersBase = `
ALTER TABLE public.guard_requests ADD COLUMN IF NOT EXISTS start_date date, ADD COLUMN IF NOT EXISTS end_date date, ADD COLUMN IF NOT EXISTS reason text, ADD COLUMN IF NOT EXISTS approved_by uuid,
  ADD COLUMN IF NOT EXISTS filing_supervisor_id uuid, ADD COLUMN IF NOT EXISTS materialized_movement_id uuid;
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS license_expiry_date date, ADD COLUMN IF NOT EXISTS license_generation uuid;
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS submitted_by uuid, ADD COLUMN IF NOT EXISTS effective_date date, ADD COLUMN IF NOT EXISTS expected_return date,
  ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS applied_to_status boolean;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $f$ SELECT NULL::uuid $f$;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql AS $f$ SELECT true $f$;
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql AS $f$ SELECT true $f$;
CREATE OR REPLACE FUNCTION public.licence_override_actor_ok(p_uid uuid) RETURNS boolean LANGUAGE sql AS $f$ SELECT true $f$;
CREATE OR REPLACE FUNCTION public.licence_is_posting(p_os text, p_od uuid, p_ns text, p_nd uuid, p_ins boolean) RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p text) RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;
CREATE OR REPLACE FUNCTION public.licence_note_applied_op_core(p_mv uuid, p_rq uuid, p_emp uuid) RETURNS void LANGUAGE sql AS $f$ SELECT NULL::void $f$;
CREATE TABLE IF NOT EXISTS public.guard_request_postings (request_id uuid PRIMARY KEY, movement_id uuid, employee_id uuid, request_type text, start_date date, ledger_op_id bigint, posted_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS public.guard_request_materialize_deferrals (request_id uuid);
CREATE TABLE IF NOT EXISTS public.guard_request_audit (request_id uuid, from_status text, to_status text, actor_id uuid, actor_role text, reason text);
INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id, start_date) VALUES ('${REQ2}', 'swap_day_off', 'approved', '${E1}', '${S}', current_date - 1);
${REAL_RETURN}
${REAL_MATERIALIZE}`
const guardFirst = (lock) => `PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR ${lock}`

const arms = [
  ...itemRaceArms,
  ...approvalArms,
  itemVsMergeArm,
  {
    name: 'data-driven: one src-only row per foreign-key column ends where the plan says (moved / dropped / archived), and no column is unplanned',
    setup: ddSeed.join('\n'),
    inject: `BEGIN; ${tryDo('dd', MERGE)} COMMIT;`,
    check: `${assert(out('dd', `= 'ok'`), 'data-driven: the merge must complete')} ${assert(gone, 'data-driven: the source is gone')} ${ddAsserts.join('\n')}`,
    expect: 'pass',
  },
  ...[['dar_entries', `INSERT INTO public.dar_entries (detachment_id) VALUES ('${S}');`], ['dar_handover_notes', `INSERT INTO public.dar_handover_notes (detachment_id) VALUES ('${S}');`],
    ['dar_payroll_claims', `INSERT INTO public.dar_payroll_claims (detachment_id) VALUES ('${S}');`], ['a DTR cell sourced from DAR', `INSERT INTO public.dtr_entries (detachment_id, guard_id, source) VALUES ('${S}', '${id(63)}', 'dar');`],
    ['dar_claim_clashes', `INSERT INTO public.dar_claim_clashes (holder_detachment_id, attempt_detachment_id) VALUES ('${S}', '${D}');`]].map(([form, seed]) => ({
    name: `C3 refuses a DAR form (${form}) with the plain message and writes nothing`,
    setup: seed,
    inject: `BEGIN; ${tryDo('c3', MERGE)} COMMIT;`,
    check: `${assert(out('c3', `= 'refused:P0001:This site has DAR lines — merging it needs a payroll review; not supported.'`), 'C3: refused')}
      ${assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND NOT EXISTS (SELECT 1 FROM public.detachment_merges)`, 'C3: nothing written')}`,
    expect: 'pass',
  })),
  {
    name: 'iso: a REPEATABLE READ call is refused for its isolation level and writes nothing',
    inject: `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM public.detachments; ${tryDo('rr', MERGE)} COMMIT;`,
    check: `${assert(out('rr', `= 'refused:P0001:Run the merge on its own, not inside a repeatable-read or serializable transaction.'`), 'iso: the repeatable-read call must be refused with the plain message')}
      ${assert(`(SELECT count(*) FROM public.detachments) = 4`, 'iso: nothing may have been deleted')}`,
    expect: 'pass',
  },
  {
    name: 'rc CONTROL: the same call in READ COMMITTED passes the isolation check and completes',
    inject: `BEGIN; ${tryDo('rc', MERGE)} COMMIT;`,
    check: `${assert(out('rc', `= 'ok'`), 'rc: a read-committed call must complete')} ${assert(gone, 'rc: the source is gone')}`,
    expect: 'pass',
  },
  ...Object.entries(letterOps).flatMap(([op, def]) => all3(`letter ${op}`, { writer: def.sql, check: def.check + ' ' + assert(gone, 'letter: the merge completed') })),
  // R2-S1 (PR #272): the REAL zz_edr_filing_site_exists trigger (20270226100100; the world has no triggers, so the arm installs it) on a plain filing that names src as a literal.
  // employee_document_records.filing_site_id has no foreign key, so FOR KEY SHARE in edr_filing_site_exists is the only thing that makes the filing wait for the merge's FOR UPDATE on src and then find it gone.
  // Order B (the merge holds src, the filing arrives): the insert must wait, then end 'refused:P0001' and leave no row at src.
  // catches: dropping FOR KEY SHARE from edr_filing_site_exists (a plain SELECT sees src and does not wait), which lets a filing commit a dangling store id after the merge's after-check.
  race('filing trigger: a filing that names src while the merge holds it waits, then is refused', {
    setup: slice('supabase/migrations/20270226100100_merge_detachment_as_timeout_aftercheck.sql', 'create or replace function public.edr_filing_site_exists()', 'for each row execute function public.edr_filing_site_exists();'),
    order: 'B',
    writer: `INSERT INTO public.employee_document_records (id, employee_id, filing_site_id) VALUES ('${id(211)}', '${E2}', '${S}')`,
    writerOkLike: `= 'refused:P0001:That store no longer exists — it may have just been merged into another. Refresh the page and try again.'`,
    check: assert(`${gone} AND NOT EXISTS (SELECT 1 FROM public.employee_document_records WHERE id = '${id(211)}' OR filing_site_id = '${S}')`, 'filing trigger: the merge completed and no filing names the deleted store'),
  }),
  ...all3('mcdo store save: lock the store, then link it to the kept site', {
    writer: { first: `PERFORM 1 FROM public.mcdo_stores WHERE id = '${M1}' FOR UPDATE`, rest: `UPDATE public.mcdo_stores SET detachment_id = '${D}' WHERE id = '${M1}'` },
    check: assert(`${gone} AND (SELECT detachment_id FROM public.mcdo_stores WHERE id = '${M1}') = '${D}'`, 'mcdo save: the merge completed and the store stays linked to the kept site'),
  }),
  ...all3('mcdo unlink of a listed store with a lower id than a linked one (ascending locks, #2529)', {
    setup: `UPDATE public.mcdo_stores SET detachment_id = '${D}' WHERE id = '${MHIGH}';`,
    writer: { first: `PERFORM 1 FROM public.mcdo_stores WHERE id = '${MLOW}' FOR UPDATE`, rest: `PERFORM 1 FROM public.mcdo_stores WHERE id = '${MHIGH}' FOR UPDATE; DELETE FROM public.mcdo_roving_stores WHERE mcdo_store_id = '${MLOW}'` },
    check: assert(gone, 'mcdo unlink: the merge completed'),
  }),
  race('filing: a NEW guard files at src (key share on the site row, not committed)', {
    order: 'A', writer: `INSERT INTO public.guard_soundoffs (id, guard_id, detachment_id) VALUES (gen_random_uuid(), '${NEWG}', '${S}')`, mergeOk: `LIKE 'refused:P0001:New filings arrived at this store during the merge%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = '${S}') = 1`, 'filing: nothing moved, the filing keeps its store'),
  }),
  race('filing: a NEW employee arrives at src', {
    order: 'A', writer: `INSERT INTO public.employees (id, detachment_id) VALUES ('${NEWE}', '${S}')`, mergeOk: `LIKE 'refused:P0001:New filings arrived at this store during the merge%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT detachment_id FROM public.employees WHERE id = '${NEWE}') = '${S}' AND (SELECT detachment_id FROM public.employees WHERE id = '${E1}') = '${S}'`, 'filing: the employee keeps the site and nothing moved'),
  }),
  ...['gapless', 'plain'].flatMap((kind) => {
    const setup = kind === 'plain' ? plain : ''
    // the writer after the merge finds the source gone: a foreign-key refusal is a legitimate end, a deadlock is not
    const okOrFk = `IN ('ok') OR (SELECT outcome FROM public.race_results WHERE session = 's1' OR session = 's2' ORDER BY outcome DESC LIMIT 1) LIKE 'refused:23503%'`
    return [
      ...['A', 'B'].map((order) => race(`supervisor insert at src, ${kind} client`, { setup, order, writer: supWriter, writerOkLike: `= 'ok' OR ${out(order === 'A' ? 's1' : 's2', `LIKE 'refused:23503%'`)}`, check: assert(`${gone} OR EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}')`, 'supervisor: the merge finished or refused') })),
      ...['A', 'B', 'C'].map((order) => race(`reclassify_employee of a src employee, ${kind} client`, { setup, order, writer: reclassWriter, check: assert(gone, 'reclassify: the merge completed') })),
    ]
  }),
  ...all3('sa_territory_apply (renumber advisory first)', {
    writer: { first: `PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'))`, rest: `UPDATE public.employees SET detachment_id = detachment_id WHERE id = '${E2}'` }, check: assert(gone, 'apply: the merge completed'),
  }),
  ...[['low', X1], ['high', X2]].flatMap(([k, x]) => both(`gapless sibling (${k} id) store save: sibling site row, then a child row on the kept site`, {
    writer: `UPDATE public.detachments SET store_group = 1 WHERE id = '${x}'; INSERT INTO public.stores (id, detachment_id) VALUES (gen_random_uuid(), '${D}')`, check: assert(gone, 'gapless: the merge completed'),
  })),
  // R1-B3: the clash recorder inserts with only its guard-day advisory (no foreign key, no site lock). A: the insert is in flight, the merge never waits for the table lock: it is refused and
  // src stays. (The B order of the real recorder is below: it now looks at the site row before it waits.)
  race('clash: a DAR clash insert naming src is in flight', {
    order: 'A', mergeNeverBlocks: true, writer: `INSERT INTO public.dar_claim_clashes (guard_id, work_date, holder_detachment_id, attempt_detachment_id) VALUES ('${id(61)}', '2026-11-01', '${X1}', '${S}')`,
    mergeOk: `LIKE 'refused:P0001:Someone is saving a DAR clash right now%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT count(*) FROM public.dar_claim_clashes WHERE attempt_detachment_id = '${S}') = 1`, 'clash: the merge was refused and the clash stays with its site'),
  }),
  // The REAL recorder (the fixture restates it from the migration), one holder at X1 and the attempt at src. A: the recorder is in flight (holds src KEY SHARE, commits its clash), the merge
  // waits at step 9 and then refuses on the clash. B: the merge holds src FOR UPDATE, the recorder arrives, waits, finds src gone and writes NOTHING (the failure: an open clash naming a
  // deleted site). C: the recorder holds src KEY SHARE only, the merge blocks on it, the recorder then does the rest of its body and commits.
  race('clash recorder (real): the recorder is in flight at src', {
    setup: recSeed, order: 'A', writer: recCall, mergeOk: c3Refused,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT count(*) FROM public.dar_claim_clashes WHERE attempt_detachment_id = '${S}') = 1`, 'clash recorder A: the clash committed and the merge refused on it'),
  }),
  race('clash recorder (real): the recorder arrives while the merge holds src', {
    setup: recSeed, order: 'B', writer: recCall,
    check: `${assert(gone, 'clash recorder B: the merge completed')} ${assert(`NOT ${clashNamesSrc}`, 'clash recorder B: no clash may name the deleted source site')}`,
  }),
  race('clash recorder (real): the recorder holds src KEY SHARE, the merge blocks on it, the recorder does the rest', {
    setup: recSeed, order: 'C', writer: { first: `PERFORM 1 FROM public.detachments WHERE id = '${S}' FOR KEY SHARE`, rest: recCall }, mergeOk: c3Refused,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT count(*) FROM public.dar_claim_clashes WHERE attempt_detachment_id = '${S}') = 1`, 'clash recorder C: the clash committed and the merge refused on it'),
  }),
  // R1-B6, R2-S1: an approval of a src report that creates its send (the report row, then the send: the approval trigger's work) vs the merge, which locks the reports of both sites after the
  // site rows. A: the approval commits a send in progress while the merge waits for the report: C10 (read with the report rows held) refuses and src stays. Without the early report lock C10
  // would pass before the approval commits and the later report move would wait on it, so the merge would complete with a send in progress carried along. B: the merge wins and the approved report
  // and its send end at the kept site.
  ...['A', 'B'].map((order) => race('reports: an approval of a src McDo report that creates its send', {
    order,
    setup: `INSERT INTO public.guard_uirs (id, detachment_id) VALUES ('${id(601)}', '${S}');`,
    writer: `UPDATE public.guard_uirs SET review_status = 'approved' WHERE id = '${id(601)}'; INSERT INTO public.uir_mcdo_sends (uir_id, state) VALUES ('${id(601)}', 'received')`,
    // PR 2 (C10 is gone): in A the merge waits for the report row (9d), then moves the approved report and its committed send; in B the merge wins the same way. Either way the send is carried to the kept site.
    check: assert(`${gone} AND (SELECT review_status FROM public.guard_uirs WHERE id = '${id(601)}') = 'approved' AND (SELECT detachment_id FROM public.guard_uirs WHERE id = '${id(601)}') = '${D}' AND (SELECT count(*) FROM public.uir_mcdo_sends WHERE uir_id = '${id(601)}') = 1`, `reports ${order}: the merge completed and the approved report and its send are at the kept site`),
  })),
  // R2-B1: a draft-question save in flight (it holds the version row) vs the merge: the merge waits for it at the version lock, then archives the set the save committed. Without the version locks
  // it archived the OLD questions, waited on their rows and deleted the version, and the new set was lost unrecorded.
  race('template: a draft-question save at src is in flight', {
    setup: templatesSeed, order: 'A', writer: saveQuestions,
    check: assert(`${gone} AND EXISTS (SELECT 1 FROM public.detachment_merge_rows WHERE table_name = 'inspection_questions' AND row_id = '${QNEW}') AND NOT EXISTS (SELECT 1 FROM public.inspection_questions WHERE version_id = '${V2}')`, 'template save: the questions the save committed are in the merge record and none is left behind'),
  }),
  // R2-F1: publish takes the version row, then the template row. The merge must not take a template row before a version row it may have to wait for.
  ...all3('template: publish of the src draft (version row, then template row)', {
    setup: templatesSeed, writer: publish,
    check: assert(gone, 'publish: the merge completed'),
  }),
  // R2-B2: an admin edit of a src post that commits while the merge waits: the merge reads the post as that edit left it. A plain read would give the merge the old code, and its update would write it back over the edit.
  ...both('posts: an admin edit of a src post', {
    setup: postsSeed, writer: `UPDATE public.detachment_posts SET post_code = 'P2' WHERE id = '${PX}'`,
    check: assert(`${gone} AND (SELECT post_code FROM public.detachment_posts WHERE id = '${PX}') = 'P2' AND (SELECT detachment_id FROM public.detachment_posts WHERE id = '${PX}') = '${D}'`, 'posts: the moved post carries the edited code'),
  }),
  // R4-B1: without the row lock the merge copied the kept row's committed version, waited on the refresh in its UPDATE and then overwrote the refreshed row: the copy in the record predated the refresh
  race('snapshot: a refresh of the kept row is in flight', {
    setup: snapSeed, order: 'A', writer: `UPDATE public.demand_snapshots SET computed_at = '${REFRESHED}' WHERE id = '${SNAP_B}'`,
    check: assert(`${gone} AND (SELECT (r.row ->> 'computed_at')::timestamptz FROM public.detachment_merge_rows r WHERE r.table_name = 'demand_snapshots' AND r.action = 'before_update' AND r.row_id = '${SNAP_B}') = '${REFRESHED}' AND (SELECT pool_on_duty FROM public.demand_snapshots WHERE id = '${SNAP_B}') = 4`, 'snapshot: the recovery copy is the refreshed row, and the kept row carries the dropped main figures'),
  }),
  // R3-B4: the merge took its item updates before the proposal row, the save takes the proposal row before its items: in C each held what the other needed (a deadlock). Since owner 12-05 the merge
  // locks the open proposal rows at 9e (before any write) and refuses while the source has one: the save is never blocked for good, the merge ends refused with the source in place, and the save's item
  // is as saved. Order B is not run: a merge that is refused at once never blocks the save (no lock to wait for).
  ...['A', 'C'].map((order) => race('save_post_proposal_draft of a src proposal (proposal row, then its items)', {
    setup: saveSeed, order, writer: saveDraft, mergeOk: OPEN_REFUSAL,
    check: assert(`NOT ${gone} AND (SELECT detachment_id || '/' || status FROM public.detachment_post_proposals WHERE id = '${SP}') = '${S}/draft' AND (SELECT count(*) FROM public.detachment_post_proposal_items WHERE proposal_id = '${SP}') = 1`, 'save draft: the merge was refused, the proposal is still an open draft at the source, one item is left')
      + assert(`(SELECT post_code FROM public.detachment_post_proposal_items WHERE id = '${SN}') = 'P1'`, 'save draft: the item the save committed is as saved'),
  })),
  // owner 12-05: a draft proposal created at the source while the merge runs. The insert's foreign key takes the site row FOR KEY SHARE: in A it is in flight, the merge waits for it at step 9 and then
  // sees (and is refused by) the draft; in B the merge holds the site FOR UPDATE, the insert waits and fails when the site is gone. Either way no open proposal is ever carried across.
  race('creation of a src draft proposal', {
    setup: '', order: 'A', writer: newDraft, mergeOk: OPEN_REFUSAL,
    check: assert(`NOT ${gone} AND (SELECT detachment_id || '/' || status FROM public.detachment_post_proposals WHERE id = '${NP}') = '${S}/draft'`, 'new draft A: the merge was refused and the draft stays at the source'),
  }),
  race('creation of a src draft proposal', {
    setup: '', order: 'B', writer: newDraft, writerOkLike: `LIKE 'refused:23503%'`,
    check: assert(`${gone} AND NOT EXISTS (SELECT 1 FROM public.detachment_post_proposals WHERE id = '${NP}')`, 'new draft B: the merge completed and the draft insert failed on the deleted site'),
  }),
  // R5-F1: the kept site's draft is locked with the source's before its items are read. In A the merge waits for the save and reserves P1 (the moved P1 becomes P1-M1); in B the merge ran on the old
  // item (Z9) and the moved post keeps P1; in C the save holds the row first and the merge blocks on it. No order may deadlock, and the kept site's proposal is never closed or rewritten by the merge.
  ...['A', 'B', 'C'].map((order) => race('save_post_proposal_draft of the kept site proposal (proposal row, then its items)', {
    setup: dstDraftSeed, order, writer: saveDstDraft,
    check: assert(`${gone} AND (SELECT status FROM public.detachment_post_proposals WHERE id = '${DP}') = 'draft' AND (SELECT post_code FROM public.detachment_posts WHERE id = '${SPX}') = '${order === 'B' ? 'P1' : 'P1-M1'}'`, 'kept draft save: the moved post reserves the codes the save committed (none when the merge came first)'),
  })),
  // PR 2 (Fable F3, F4a): the outbox writers and the request writers vs the merge, A / B / C where the writer holds several locks. The writers are emulated with the order cited per arm.
  // enqueue (20261231100300): the 'doc201_licence_notice' advisory, then its outbox rows FOR UPDATE ascending, then an insert. claim: FOR UPDATE SKIP LOCKED (never waits). deliver_in_app (20261227100200): its outbox
  // row FOR UPDATE, then a supervisor_notifications insert (whose foreign key wants the site row): after the merge deleted the site the insert fails on its key (a legitimate end), never a deadlock.
  ...all3('PR 2 outbox enqueue (advisory, then the outbox rows)', {
    setup: outboxSeed, writer: { first: `PERFORM pg_advisory_xact_lock(hashtextextended('doc201_licence_notice', 0))`, rest: `PERFORM 1 FROM public.doc201_licence_notice_outbox WHERE detachment_id IN ('${S}', '${D}') ORDER BY id FOR UPDATE; UPDATE public.doc201_licence_notice_outbox SET updated_at = now() WHERE detachment_id IN ('${S}', '${D}')` },
    check: assert(`${gone} AND (SELECT state || '/' || suppressed_reason FROM public.doc201_licence_notice_outbox) = 'suppressed/superseded'`, 'outbox enqueue: the merge completed and the pending source row is superseded'),
  }),
  ...['A', 'C'].map((order) => race('PR 2 outbox deliver_in_app of a src supervisor row (outbox row, then the notification insert)', {
    setup: outboxSeed, order, writer: { first: `PERFORM 1 FROM public.doc201_licence_notice_outbox WHERE id = 1 FOR UPDATE`, rest: `INSERT INTO public.supervisor_notifications (detachment_id) VALUES ('${S}')` },
    check: assert(`${gone} AND (SELECT count(*) FROM public.supervisor_notifications WHERE detachment_id = '${D}') = 1`, 'outbox deliver: the merge completed and the delivered notice is at the kept site'),
  })),
  race('PR 2 outbox deliver_in_app of a src supervisor row (outbox row, then the notification insert)', {
    setup: outboxSeed, order: 'B', writer: { first: `PERFORM 1 FROM public.doc201_licence_notice_outbox WHERE id = 1 FOR UPDATE`, rest: `INSERT INTO public.supervisor_notifications (detachment_id) VALUES ('${S}')` },
    writerOkLike: `LIKE 'refused:23503%'`, check: assert(gone, 'outbox deliver B: the merge completed and the late insert failed on the deleted site'),
  }),
  // (order B is not run: a SKIP LOCKED claim never waits for the merge, so the race cannot happen)
  ...['A'].map((order) => race('PR 2 outbox claim (FOR UPDATE SKIP LOCKED never waits)', {
    setup: outboxSeed, order, writer: `PERFORM 1 FROM public.doc201_licence_notice_outbox WHERE state = 'pending' ORDER BY id FOR UPDATE SKIP LOCKED`, check: assert(gone, 'outbox claim: the merge completed'),
  })),
  // materialize_one_request / licence_dayoff_return_grant (guard -> request -> store): the employee row, then the request row
  ...all3('PR 2 request writer (the subject guard row, then the request row)', {
    setup: reqSeed, writer: { first: `PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR UPDATE`, rest: `PERFORM 1 FROM public.guard_requests WHERE id = '${REQ}' FOR UPDATE; UPDATE public.guard_requests SET status = 'approved' WHERE id = '${REQ}'` },
    check: assert(`${gone} AND (SELECT status || '/' || detachment_id FROM public.guard_requests WHERE id = '${REQ}') = 'approved/${D}'`, 'request writer: the merge completed and the request is approved at the kept site'),
  }),
  // the REAL return grant (guard row FOR NO KEY UPDATE, then the request row) and the REAL materialize (guard FOR UPDATE, then the request FOR NO KEY UPDATE) vs the merge (guard pass 7, request pass 7b), A / B / C: no 40P01, both finish
  ...all3('PR 2 licence_dayoff_return_grant (real) vs the merge', {
    setup: `${reqSeed}${realWritersBase}`, writer: { first: guardFirst('NO KEY UPDATE'), rest: `PERFORM public.licence_dayoff_return_grant('${REQ}', '${E1}', '${D}', 'nightly', 'pgtap', NULL)` },
    check: assert(`${gone} AND (SELECT detachment_id FROM public.guard_requests WHERE id = '${REQ}') = '${D}' AND (SELECT detachment_id FROM public.employees WHERE id = '${E1}') = '${D}'`, 'return grant (real): the merge completed, the request and the guard are at the kept site'),
  }),
  ...all3('PR 2 materialize_one_request (real) vs the merge', {
    setup: `${reqSeed}${realWritersBase}`, writer: { first: guardFirst('UPDATE'), rest: `PERFORM public.materialize_one_request('${REQ2}', 'cron')` },
    check: assert(`${gone} AND (SELECT detachment_id = '${D}' AND materialized_movement_id IS NOT NULL FROM public.guard_requests WHERE id = '${REQ2}')
      AND (SELECT status FROM public.employees WHERE id = '${E1}') = 'swap_day_off' AND (SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = '${E1}' AND detachment_id = '${D}') = 1`, 'materialize (real): the merge completed, the request is posted at the kept site and its movement names the kept site'),
  }),
  race('PR 2 arrival: a request filed at src while the merge runs (its foreign key is not committed)', {
    order: 'A', setup: '', writer: `INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id) VALUES ('${id(992)}', 'swap_day_off', 'pending', '${E2}', '${S}')`,
    mergeOk: `LIKE 'refused:P0001:New filings arrived at this store during the merge%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT detachment_id FROM public.guard_requests WHERE id = '${id(992)}') = '${S}'`, 'request arrival: nothing moved and the request keeps its store'),
  }),
  // (R2-B3) an open swap request at src is visible to step 7, which locks the kept site's guards that are there NOW; a guard that reaches the kept site afterwards (here: an insert whose commit the merge waits for at
  // the site row) is unlocked, and the vote seeding would later wait on a guard a materialization holds. Step 10 must refuse. Without the recheck the merge completes.
  race('PR 2 arrival: a guard arrives at the kept site while the merge runs with an open swap request at src', {
    order: 'A', setup: reqSeed, writer: `INSERT INTO public.employees (id, detachment_id) VALUES ('${NEWE}', '${D}')`,
    mergeOk: `LIKE 'refused:P0001:New filings arrived at this store during the merge%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT detachment_id FROM public.guard_requests WHERE id = '${REQ}') = '${S}'`, 'dst arrival: nothing moved and the request keeps its store'),
  }),
  // (R2-F1) the request is filed while step 7 waits for its subject guard: the statement began before the request existed, so the kept site's guards were not locked, while step 7b now holds the request. Step 10 must
  // refuse (the kept site has a guard step 7 never locked). Without the recheck the merge completes.
  race('PR 2 request writer: a swap request filed while the merge waits on its guard, the kept site has a guard', {
    order: 'C', setup: `INSERT INTO public.employees (id, detachment_id) VALUES ('${id(994)}', '${D}');`,
    writer: { first: `PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR UPDATE`, rest: `INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id) VALUES ('${REQ}', 'swap_day_off', 'pending', '${E1}', '${S}')` },
    mergeOk: `LIKE 'refused:P0001:New filings arrived at this store during the merge%'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT detachment_id FROM public.guard_requests WHERE id = '${REQ}') = '${S}'`, 'late request: nothing moved and the request keeps its store'),
  }),
  // #3145: no order may deadlock; the merge finishes. The failing one on the PR 1 body is C (the writer holds the cell, the merge holds the review and blocks on the cell, the writer then wants the review: 40P01).
  ...all3('#3145 rederive_dtr_cell of the cell of a src review (cell, then review via the cascade)', {
    setup: reviewSeed, writer: rederiveWriter,
    check: assert(`${gone} AND NOT EXISTS (SELECT 1 FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}') AND NOT EXISTS (SELECT 1 FROM public.dtr_entries WHERE id = '${CELL}')`, '#3145 rederive: the merge completed and the cell and its review are gone'),
  }),
  ...all3('#3145 the review writer on the cell of a src review (cell, then review row)', {
    setup: reviewSeed, writer: reviewWriter,
    check: assert(`${gone} AND (SELECT recorded_detachment_id::text || '/' || notes FROM public.sa_coverup_reviews WHERE dtr_entry_id = '${CELL}') = '${D}/edited'`, '#3145 review writer: the merge completed and the review names the kept site with the writer note'),
  }),
  // PR 3 (step 8c): master_sheet_set_link (20270121143700): the sheet row's advisory, then that row's links FOR UPDATE ORDER BY (sheet_row_id, id), then the new link (its foreign key takes the site FOR KEY SHARE).
  // The sheet row is linked to src; the pairing adds the kept site. A / B / C: no 40P01, the merge finishes, the row keeps only the kept site's link (D2). Without 8c the merge held the kept site and then wanted the link rows.
  // (B: the merge ran first and, the kept site being unlinked, MOVED src's link to it: the late pairing of the same site is then refused by the one-link-per-site key (23505), a legitimate end, never a deadlock)
  ...['A', 'B', 'C'].map((order) => race('PR 3 manual sheet pairing of a sheet row linked to src (sheet advisory, its link rows, then the new link)', {
    order, writerOkLike: order === 'B' ? `= 'ok' OR ${out('s2', `LIKE 'refused:23505%'`)}` : `= 'ok'`,
    setup: `INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id) VALUES ('R1', '${S}');`,
    writer: { first: `PERFORM pg_advisory_xact_lock(hashtextextended('master_sheet_link|R1', 0))`,
      rest: `PERFORM 1 FROM public.master_sheet_links WHERE sheet_row_id = 'R1' ORDER BY sheet_row_id, id FOR UPDATE; INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id) VALUES ('R1', '${D}')` },
    check: assert(`${gone} AND (SELECT count(*) FROM public.master_sheet_links WHERE sheet_row_id = 'R1') = 1 AND (SELECT detachment_id FROM public.master_sheet_links WHERE sheet_row_id = 'R1') = '${D}'`, 'sheet pairing: the merge completed and the sheet row keeps only the link of the kept site'),
  })),
  // PR 3 (Fable F4b, step 9): a store save holding a child c of src (its row) and then wanting the kept site (the stores insert's key share), vs the merge that re-parents c: the PR 1 sibling arm with c = src's child.
  // A non-gapless client, so the only reason the merge locks c is that it is src's child.
  ...[['low', id(505)], ['high', id(525)]].flatMap(([k, c]) => both(`PR 3 child of src (${k} id) store save: the child row, then a store row on the kept site`, {
    setup: `${plain} INSERT INTO public.detachments (id, name, client_id, parent_detachment_id) VALUES ('${c}', 'Child', '${C}', '${S}');`,
    writer: `UPDATE public.detachments SET store_group = 1 WHERE id = '${c}'; INSERT INTO public.stores (id, detachment_id) VALUES (gen_random_uuid(), '${D}')`,
    check: assert(`${gone} AND (SELECT parent_detachment_id FROM public.detachments WHERE id = '${c}') = '${D}'`, 'child store save: the merge completed and the child is under the kept site'),
  })),
  // PR 3 (item 3a): a child added to src while the merge waits on a LOWER-id site row of step 9's loop: the loop's snapshot predates the child, the insert's key share on src is granted (the merge has not locked src yet),
  // and the merge must refuse at the arrival recheck instead of re-parenting a child it never locked in order. Order C: the writer holds the low sibling first.
  race('PR 3 arrival: a child is added to src while the merge waits on a lower-id site row', {
    order: 'C', writer: { first: `UPDATE public.detachments SET store_group = 1 WHERE id = '${X1}'`, rest: `INSERT INTO public.detachments (id, name, client_id, parent_detachment_id) VALUES ('${id(506)}', 'Late child', '${C}', '${S}')` },
    mergeOk: `= 'refused:P0001:New filings arrived at this store during the merge — run it again.'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND (SELECT parent_detachment_id FROM public.detachments WHERE id = '${id(506)}') = '${S}'`, 'late child: nothing moved and the child keeps its parent'),
  }),
  // PR 3 (#2696): a deadlock the merge loses says so in its own words. The merge waits first (blocked on the guard the writer holds, holding the store rows of step 5), then the writer asks for a store row
  // the merge holds. The writer's deadlock_timeout is larger (a superuser setting, local to its transaction), so the merge's detector runs first and the merge is the victim.
  race('PR 3 deadlock the merge loses (#2696): the writer holds a guard and then wants a store row the merge holds', {
    order: 'C', writer: { first: `PERFORM set_config('deadlock_timeout', '10s', true); PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR UPDATE`, rest: `UPDATE public.stores SET detachment_id = detachment_id WHERE id = '${id(301)}'` },
    mergeOk: `= 'refused:P0001:New filings arrived at this store during the merge — run it again.'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND NOT EXISTS (SELECT 1 FROM public.detachment_merges)`, 'lost deadlock: the merge rolled back whole, nothing moved and no merge record is left'),
  }),
  // PR 3 (#2696): a lock wait over lock_timeout (15 s) says "run the merge again in a minute". The writer holds a guard row of src for 17 s after the merge is seen blocked on it (the one arm that outlasts the 15 s).
  race('PR 3 lock wait over 15 s (#2696): the writer holds a guard of src for 17 s', {
    order: 'C', writer: { first: `PERFORM 1 FROM public.employees WHERE id = '${E1}' FOR UPDATE`, rest: `PERFORM pg_sleep(17)` },
    mergeOk: `= 'refused:P0001:Someone is editing this store right now — run the merge again in a minute.'`,
    check: assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${S}') AND NOT EXISTS (SELECT 1 FROM public.detachment_merges)`, 'lock timeout: the merge rolled back whole'),
  }),
  race('dmc: a DMC insert at the kept site while the merge holds it', {
    order: 'B', writer: `INSERT INTO public.dmc_documents (id, detachment_id) VALUES (gen_random_uuid(), '${D}')`, check: assert(`${gone} AND (SELECT count(*) FROM public.dmc_documents WHERE detachment_id = '${D}') = 1`, 'dmc: the insert waited, then landed at the kept site'),
  }),
]

export default {
  fixture,
  payloadFrom: { file: MIG3, from: 'create or replace function public.merge_detachment(src uuid, dst uuid)', to: 'grant execute on function public.merge_detachment(uuid, uuid) to service_role;' },
  arms,
}
