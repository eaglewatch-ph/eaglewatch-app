// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for public.dmc_issue_sign_token (#3032, PR #3147 review round 3, items R3-S1 / R3-B2; migration 20270210100100_dmc_documents_generation_batch.sql, the live body of the function; #3183, #3314).
// The functional proof (grants, who may issue, the paper-only client, the revoke-then-insert result) is supabase/tests/dmc_sign_tokens_section_edit.test.sql,
// run as the real session roles in ONE transaction; this spec holds what one session cannot show: TWO sends for the same client + period overlapping.
//
// WORLD. Minimal profiles / admin_section_restrictions / clients / dmc_documents (one live row for the client + period) / dmc_sign_tokens (no unique index on live tokens, as in production), a stand-in for
// has_admin_tier_role(), a results table. The migration under test is the REAL file. Both actors are super_admins (always allowed to edit).
//
// RACE 1 (R3-S1). Two first sends for a client + period with nothing to revoke. s1 issues and keeps its transaction open; s2 starts only once s1 has
// written the token table (s1 took the advisory lock before that), then s1 waits until it OBSERVES s2 blocked on it (pg_blocking_pids) before it commits;
// nothing is timed by sleeping. s2 then revokes s1's token and inserts its own: exactly one live link, s2's.
//   CONTROL: the lock statement removed. s2 does not wait, its revoke finds nothing (s1's row is uncommitted) and it commits a live token; s1 waits
//   until s2's result row is visible, commits, and BOTH links are live: the check fails.
// RACE 2 (R3-B2). A queued send must re-check eligibility when its turn comes. s1 issues, holds, and once s2 is seen blocked flips the client to paper
// signing before it commits. s2 must be refused (22023), and only s1's link may be live.
//   CONTROL: the lock moved back AFTER the eligibility checks (the pre-fix order). s2 passes the checks on the old state, queues, and then issues.
// RACE 4 (PR #3294 R1-B2). A send queued behind an editor voiding the client's only live document must re-read it when its turn comes: refused, no link.
//   CONTROL: the document lock replaced by a plain read of the same rows; the send does not wait and issues a link for the voided period.
// RACE 5 (PR #3294 R2-B3). A send queued behind a REGENERATION (one transaction: void the only live document, insert its unsigned replacement) must
// see the replacement when its turn comes: it issues a link. Its first locking lookup cannot (its snapshot predates the insert), so it looks once more.
//   CONTROL: the second pass removed; the send finds nothing, and is refused although an unsigned document exists.
// RACE 5b (PR #3294 R5-B1). The same regeneration while the client has a SECOND unsigned sheet (another batch, other dates). The first pass counts that
// sheet and cannot see the replacement; the send must still run the fresh pass and report the earliest start (the replacement's), not the other sheet's.
//   CONTROL: the loop ends after the first pass that counts a document (the pre-fix EXIT WHEN): the send issues with the other sheet's start.
// RACE 6 (PR #3294 R5-B2). A sheet and its payroll calendar row edited together in one transaction (the sheet moves to the OLD calendar end, the calendar
// moves on): a send queued on the sheet must read the calendar as committed with it, and refuse.
//   The always-run second pass (R5-B1) already re-reads both after the commit, so the calendar lock is shown where it is the only guard: with the loop
//   cut short after the first counting pass (MIG_EXIT_EARLY). CONTROL: that and no calendar lock: the re-read sheet is paired with the calendar of the
//   statement snapshot, and the send issues.
// RACE 3 (R8-S1). A send queued on a live token ROW lock must re-check the issuer's rights when its turn comes. A live link exists; s1 plays the client
// portal: it updates last_seen_at on that link and holds the row lock. s2 (the issuer) starts, and once s2 is seen blocked on s1, s1 withdraws the
// issuer's rights and commits. s2 must be refused (42501), and the original link must stay the only live one.
//   CONTROL: the token-row FOR UPDATE moved BELOW the rights check (just before the revoke). s2 passes the check on the old rights, queues on the row,
//   and then replaces the link although its rights were withdrawn while it waited.
// RACE 7 / 8 (R1-B4, R1-F1; since R2-B3 the calendar is share-locked as a TABLE). 7: a calendar row edit of a batch the client has no sheet in; 8: a sheet and the calendar of the batch
//   it was generated under edited together after its store moved. CONTROL of both: the calendar lock removed.
// RACE 9 (R2-B2). A detachments.client_id transfer in flight: the send must wait for it, re-read the owner and refuse. CONTROL: the detachments lock removed.
// RACE 10 (R2-B3). A new batch's calendar row and its first sheet inserted by a transaction still open: the send must wait for them (a per-row lock cannot see an insert).
//   CONTROL: the per-row calendar lock the table lock replaced.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270210100100_dmc_documents_generation_batch.sql', 'utf8')
const LOCK_RE = /  PERFORM pg_advisory_xact_lock\([\s\S]*?\);\n/
const lockMatch = MIG.match(LOCK_RE)
if (!lockMatch) throw new Error('control: the advisory-lock statement was not found, the controls would be vacuous')
// RACE CONTROL payload 1: the same migration with the advisory lock removed.
const MIG_NO_LOCK = MIG.replace(LOCK_RE, () => '  -- lock removed for the control arm\n')
// RACE CONTROL payload 2: the lock after the eligibility checks (just before the revoke), as before round 3, and no client-row lock.
const REVOKE_AT = '  UPDATE public.dmc_sign_tokens t\n'
if (MIG.split(REVOKE_AT).length !== 2) throw new Error('control: the revoke UPDATE was not found exactly once, the control would be vacuous')
// The control also drops the client-row FOR SHARE (R5-B1): with the pre-fix order there was no row lock either, and keeping it would make s2 hold a
// share lock on clients while s1 (advisory lock) updates it: a deadlock instead of the stale-eligibility result this control must show.
// (the dmc_documents FOR SHARE of race 4 is a second FOR SHARE statement, so this anchor is the clients one: it is followed by v_found)
const FOR_SHARE = ' FOR SHARE;\n  v_found := FOUND;'
if (MIG.split(FOR_SHARE).length !== 2) throw new Error('control: the clients FOR SHARE was not found exactly once, the control would be vacuous')
const MIG_LOCK_LATE = MIG.replace(FOR_SHARE, () => ';\n  v_found := FOUND;').replace(LOCK_RE, () => '').replace(REVOKE_AT, () => lockMatch[0] + '\n' + REVOKE_AT)
if (MIG_LOCK_LATE === MIG_NO_LOCK || MIG_LOCK_LATE.indexOf('PERFORM pg_advisory_xact_lock(') < MIG_LOCK_LATE.indexOf('Client has no DMC portal email')) {
  throw new Error('control: the lock was not moved after the eligibility checks, the control would be vacuous')
}

// RACE CONTROL payload 3: the live-token-row FOR UPDATE after the rights and eligibility checks, right before the revoke (R8-S1).
const ROWLOCK_RE = /  PERFORM 1 FROM public\.dmc_sign_tokens t\n[\s\S]*?FOR UPDATE;\n/
const rowLockMatch = MIG.match(ROWLOCK_RE)
if (!rowLockMatch) throw new Error('control: the live-token FOR UPDATE statement was not found, the control would be vacuous')
const MIG_ROWLOCK_LATE = MIG.replace(ROWLOCK_RE, () => '').replace(REVOKE_AT, () => rowLockMatch[0] + '\n' + REVOKE_AT)
// (the migration also holds dmc_regenerate / dmc_refresh_beyond_supplement, with FOR UPDATE of their own ahead of this function: the moved one is the LAST)
if (MIG_ROWLOCK_LATE.lastIndexOf('FOR UPDATE;') < MIG_ROWLOCK_LATE.indexOf('Client has no DMC portal email') || MIG_ROWLOCK_LATE.split('FOR UPDATE;').length !== MIG.split('FOR UPDATE;').length) {
  throw new Error('control: the token-row lock was not moved after the rights check, the control would be vacuous')
}

// RACE CONTROL payload 4: the dmc_documents FOR SHARE (in the subquery the locked aggregate reads) removed: a plain read of the same rows (R1-B2, R4-B3).
const DOCLOCK = '\n               FOR SHARE OF x) d\n'
if (MIG.split(DOCLOCK).length !== 2) throw new Error('control: the dmc_documents FOR SHARE was not found exactly once, the control would be vacuous')
const MIG_DOC_NOLOCK = MIG.replace(DOCLOCK, () => ') d\n')
if (MIG_DOC_NOLOCK === MIG || MIG_DOC_NOLOCK.includes('FOR SHARE OF x')) throw new Error('control: the document lock was not removed, the control would be vacuous')

// RACE CONTROL payload 6: the pre-fix early exit after a pass that counted a document (R5-B1).
const MIG_EXIT_EARLY = MIG.replace(/(\n    SELECT count\(\*\), count\(\*\) FILTER[\s\S]*?\n)(  END LOOP;)/, (m, a, b) => a + '    EXIT WHEN v_docs > 0;\n' + b)
if (MIG_EXIT_EARLY === MIG || !MIG_EXIT_EARLY.includes('EXIT WHEN v_docs > 0;')) throw new Error('control: the early exit was not added, the control would be vacuous')
// RACE CONTROL payload 7: the payroll calendar lock (the table SHARE lock, R2-B3; before it a per-row share lock, R5-B2) removed.
const PPLOCK_RE = /  LOCK TABLE public\.payroll_periods IN SHARE MODE;\n/
if (!PPLOCK_RE.test(MIG)) throw new Error('control: the payroll_periods lock was not found, the control would be vacuous')
const MIG_NO_PP = MIG.replace(PPLOCK_RE, () => '')
const MIG_NO_PPLOCK = MIG_EXIT_EARLY.replace(PPLOCK_RE, () => '')
if (MIG_NO_PP === MIG || MIG_NO_PPLOCK === MIG_EXIT_EARLY || MIG_NO_PP.includes('LOCK TABLE public.payroll_periods') || MIG_NO_PPLOCK.includes('LOCK TABLE public.payroll_periods')) throw new Error('control: the payroll_periods lock was not removed, the control would be vacuous')
// RACE CONTROL payload 8 (R1-B4, R2-B3): the lock the table lock replaced, a share lock per calendar row of the code in id order. It waits on a row UPDATE (race 7) but a calendar
// row INSERTED by a transaction still open is invisible to it (race 10).
const MIG_PP_ROWS = MIG.replace(PPLOCK_RE, () => `  PERFORM 1 FROM public.payroll_periods pp
     WHERE pp.period_code = p_period_code
     ORDER BY pp.id
       FOR SHARE OF pp;
`)
if (MIG_PP_ROWS === MIG || !MIG_PP_ROWS.includes('FOR SHARE OF pp;')) throw new Error('control: the per-row calendar lock was not put back, the control would be vacuous')
// RACE CONTROL payload 9 (R2-B2): the detachments share lock removed (the loop still collects the ids, so its exit test is unchanged).
const DETLOCK = '\n         FOR SHARE OF det\n'
if (MIG.split(DETLOCK).length !== 2) throw new Error('control: the detachments lock was not found exactly once, the control would be vacuous')
const MIG_NO_DETLOCK = MIG.replace(DETLOCK, () => '\n')
if (MIG_NO_DETLOCK === MIG || MIG_NO_DETLOCK.includes('FOR SHARE OF det')) throw new Error('control: the detachments lock was not removed, the control would be vacuous')

// RACE CONTROL payload 5: the second (fresh-snapshot) locking aggregate pass removed (R2-B3): the loop may end after its first pass.
const REREAD = 'EXIT WHEN v_pass >= 2 AND v_counted <@ v_locked;'
if (MIG.split(REREAD).length !== 2) throw new Error('control: the loop exit was not found exactly once, the control would be vacuous')
const MIG_NO_REREAD = MIG.replace(REREAD, () => 'EXIT WHEN v_pass >= 1 AND v_counted <@ v_locked;')
if (MIG_NO_REREAD === MIG) throw new Error('control: the re-run was not removed, the control would be vacuous')

// Race 11 (R3-B1) needs a sheet to commit BETWEEN a pass's detachment lock and its aggregate, a gap with no wait in it. A test seam makes it deterministic: an advisory
// lock (key 3314) the second pass waits on just before its aggregate, held by s1. Payload 11 = the migration with the seam; CONTROL payload 11 = the seam plus the exit of
// round 3 (after the second pass, whatever it counted).
const AGG_AT = '\n    SELECT count(*), count(*) FILTER'
if (MIG.split(AGG_AT).length !== 2) throw new Error('race setup: the aggregate was not found exactly once, the seam would be vacuous')
const MIG_SEAM = MIG.replace(AGG_AT, () => '\n    IF v_pass = 2 THEN PERFORM pg_advisory_xact_lock(3314); END IF;' + AGG_AT)
const MIG_SEAM_OLD_EXIT = MIG_SEAM.replace(REREAD, () => 'EXIT WHEN v_pass >= 2;')
if (MIG_SEAM === MIG || MIG_SEAM_OLD_EXIT === MIG_SEAM) throw new Error('race setup: the seam or the old exit was not put in, the arm would be vacuous')

const ADMIN_A = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const ADMIN_B = 'a9a9a9a9-0000-4000-8000-0000000000a2'
const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const PERIOD = 'P1'
const DET = 'd9d9d9d9-0000-4000-8000-000000000001'
const BATCH = 'b9b9b9b9-0000-4000-8000-000000000001'
const BATCH2 = 'b9b9b9b9-0000-4000-8000-000000000002'

const fixture = `
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
CREATE TABLE public.clients (id uuid PRIMARY KEY, signature_mode text, dmc_portal_email text);
CREATE TABLE public.payroll_batches (id uuid PRIMARY KEY);
CREATE TABLE public.dmc_documents (detachment_id uuid, client_id uuid NOT NULL, period_code text NOT NULL, period_start date, period_end date, voided_at timestamptz, signed_at timestamptz);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid, batch_id uuid);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, period_code text NOT NULL, start_date date NOT NULL, end_date date NOT NULL);
-- the function as 20270201110300 left it (five return columns): the migration under test replaces it in place
CREATE FUNCTION public.dmc_issue_sign_token(p_actor uuid, p_client_id uuid, p_period_code text) RETURNS TABLE (token text, expires_at timestamptz, recipient_email text, period_start date, period_end date)
  LANGUAGE sql AS $$ SELECT NULL::text, NULL::timestamptz, NULL::text, NULL::date, NULL::date WHERE false $$;
CREATE TABLE public.dmc_sign_tokens (token text PRIMARY KEY, client_id uuid NOT NULL, period_code text NOT NULL, expires_at timestamptz NOT NULL,
  revoked_at timestamptz, last_seen_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), created_by uuid);
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT r && ARRAY['admin','super_admin','department_manager']::text[] $$;
CREATE TABLE public.race_results (session text, outcome text, token text, period_start date);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;
INSERT INTO public.profiles (id, status, roles) VALUES ('${ADMIN_A}', 'active', ARRAY['super_admin']), ('${ADMIN_B}', 'active', ARRAY['super_admin']);
INSERT INTO public.clients (id, signature_mode, dmc_portal_email) VALUES ('${CLIENT}', 'digital', 'client@race.invalid');
INSERT INTO public.payroll_batches (id) VALUES ('${BATCH}'), ('${BATCH2}');
INSERT INTO public.detachments (id, client_id, batch_id) VALUES ('${DET}', '${CLIENT}', '${BATCH}');
INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH}', '${PERIOD}', '2026-09-01', '2026-09-15');
INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_start, period_end) VALUES ('${DET}', '${CLIENT}', '${PERIOD}', '2026-09-01', '2026-09-15');
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const issue = (actor) => `public.dmc_issue_sign_token('${actor}', '${CLIENT}', '${PERIOD}')`
const live = `(SELECT count(*) FROM public.dmc_sign_tokens WHERE revoked_at IS NULL)`
const WAIT_S2_BLOCKED = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// the control has no lock to wait on: s1 commits only after s2's own transaction has committed (its result row is visible)
const WAIT_S2_DONE = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never finished';
END $w$;`
// s2 starts only once another backend has written the token table (s1, after it took the advisory lock)
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.dmc_sign_tokens'::regclass AND l.granted
               AND l.mode = 'RowExclusiveLock' AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote the token table';
END $g$;`
const s1Call = `SET ROLE service_role; INSERT INTO public.race_results (session, outcome, token) SELECT 's1', 'issued', token FROM ${issue(ADMIN_A)}; RESET ROLE;`
// s2 records a refusal (22023: not opted in) instead of dying, so the arm can assert it
const s2Call = `SET ROLE service_role;
DO $x$ BEGIN
  INSERT INTO public.race_results SELECT 's2', 'issued', token, period_start FROM ${issue(ADMIN_B)};
EXCEPTION WHEN sqlstate '22023' THEN
  INSERT INTO public.race_results VALUES ('s2', 'refused', NULL);
END $x$;
RESET ROLE;`
const s2 = `${S2_GATE}\n${s2Call}`
// race 3: s2 records a rights refusal (42501) as 'denied' so the arm can assert it
const s2CallRights = `SET ROLE service_role;
DO $x$ BEGIN
  INSERT INTO public.race_results SELECT 's2', 'issued', token FROM ${issue(ADMIN_B)};
EXCEPTION WHEN sqlstate '42501' THEN
  INSERT INTO public.race_results VALUES ('s2', 'denied', NULL);
END $x$;
RESET ROLE;`
// race 4: s2 starts once another backend has written dmc_documents (s1, the editor voiding the document)
const S2_GATE_DOCS = S2_GATE.replace("'public.dmc_sign_tokens'::regclass", "'public.dmc_documents'::regclass").replace("s1 never wrote the token table", "s1 never wrote the documents table")
if (S2_GATE_DOCS === S2_GATE) throw new Error('race setup: the documents gate was not derived')
const s2Docs = `${S2_GATE_DOCS}\n${s2Call}`
const s2Rights = `${S2_GATE}\n${s2CallRights}`

const race1 = { s1: `BEGIN; ${s1Call} ${WAIT_S2_BLOCKED} COMMIT;`, s2 }
const race1NoLock = { s1: `BEGIN; ${s1Call} ${WAIT_S2_DONE} COMMIT;`, s2 }
const check1 = `
${assert(`${live} = 1`, 'race 1: exactly one live link after two concurrent first sends')}
${assert(`(SELECT count(*) FROM public.dmc_sign_tokens) = 2`, 'race 1: both sends must have inserted a row')}
${assert(`(SELECT token FROM public.dmc_sign_tokens WHERE revoked_at IS NULL) = (SELECT token FROM public.race_results WHERE session = 's2')`, 'race 1: the live link must be the second send link')}`

// s1 flips the client to paper signing while s2 is queued behind it, then commits
const race2 = { s1: `BEGIN; ${s1Call} ${WAIT_S2_BLOCKED} UPDATE public.clients SET signature_mode = 'paper' WHERE id = '${CLIENT}'; COMMIT;`, s2 }
const check2 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'issued'`, 'race 2: s1 must issue')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race 2: the queued send must be refused once the client is on paper signing')}
${assert(`${live} = 1 AND (SELECT token FROM public.dmc_sign_tokens WHERE revoked_at IS NULL) = (SELECT token FROM public.race_results WHERE session = 's1')`, 'race 2: only the s1 link may be live')}`

// race 3: a live link exists (seeded in setup). s1 = the portal: holds the row lock via a last_seen_at update, and once s2 is seen blocked on it,
// withdraws the issuer's (ADMIN_B) rights and commits. S2_GATE passes on s1's RowExclusiveLock from that UPDATE.
const SEED_TOKEN = 'seed-live-token'
const setup3 = `INSERT INTO public.dmc_sign_tokens (token, client_id, period_code, expires_at) VALUES ('${SEED_TOKEN}', '${CLIENT}', '${PERIOD}', now() + interval '1 day');`
const race3 = {
  s1: `BEGIN; UPDATE public.dmc_sign_tokens SET last_seen_at = now() WHERE token = '${SEED_TOKEN}'; ${WAIT_S2_BLOCKED} UPDATE public.profiles SET status = 'inactive' WHERE id = '${ADMIN_B}'; COMMIT;`,
  s2: s2Rights,
}
const check3 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'denied'`, 'race 3: the queued send must be denied once its rights were withdrawn while it waited')}
${assert(`${live} = 1 AND (SELECT count(*) FROM public.dmc_sign_tokens) = 1 AND (SELECT token FROM public.dmc_sign_tokens WHERE revoked_at IS NULL) = '${SEED_TOKEN}'`, 'race 3: the original link must remain the only live one')}`

// race 4 (R1-B2): s1 = a DMC editor voiding the client's only live document; it holds the row lock until s2 (the issuer) is seen waiting on it,
// then commits. s2 must re-read the document, find none and refuse (22023), leaving no token. CONTROL: a plain read does not wait, sees the live
// document, and issues a link for a period with nothing left to sign (s1 commits only after s2 finished).
const VOID_DOC = `UPDATE public.dmc_documents SET voided_at = now() WHERE client_id = '${CLIENT}' AND period_code = '${PERIOD}';`
const race4 = { s1: `BEGIN; ${VOID_DOC} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Docs }
const race4NoLock = { s1: `BEGIN; ${VOID_DOC} ${WAIT_S2_DONE} COMMIT;`, s2: s2Docs }
const check4 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race 4: the queued send must be refused once the document was voided while it waited')}
${assert(`(SELECT count(*) FROM public.dmc_sign_tokens) = 0`, 'race 4: no link may be issued for the voided period')}`

// race 5 (R2-B3): s1 = dmc_regenerate: voids the only live document and inserts its replacement in one transaction, holding the row lock until s2 (the
// issuer) is seen waiting, then commits. s2 must find the replacement and issue a link. CONTROL: without the second lookup s2 is refused.
const REGEN_DOC = `UPDATE public.dmc_documents SET voided_at = now() WHERE client_id = '${CLIENT}' AND period_code = '${PERIOD}' AND detachment_id = '${DET}' AND voided_at IS NULL;
  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_start, period_end) VALUES ('${DET}', '${CLIENT}', '${PERIOD}', '2026-09-01', '2026-09-15');`
const race5 = { s1: `BEGIN; ${REGEN_DOC} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Docs }
const check5 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'issued'`, 'race 5: the queued send must see the replacement document and issue a link')}
${assert(`${live} = 1`, 'race 5: exactly one live link')}`

// race 5b: a second unsigned sheet of another detachment / batch with its own matching calendar row; s1 regenerates the first sheet as in race 5.
const DET2 = 'd9d9d9d9-0000-4000-8000-000000000002'
const setup5b = `INSERT INTO public.detachments (id, client_id, batch_id) VALUES ('${DET2}', '${CLIENT}', '${BATCH2}');
INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH2}', '${PERIOD}', '2026-09-05', '2026-09-20');
INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_start, period_end) VALUES ('${DET2}', '${CLIENT}', '${PERIOD}', '2026-09-05', '2026-09-20');`
const check5b = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'issued'`, 'race 5b: the queued send must issue')}
${assert(`(SELECT period_start FROM public.race_results WHERE session = 's2') = DATE '2026-09-01'`, 'race 5b: the queued send must report the earliest start, the replacement sheet start')}`

// race 6 (R5-B2): the sheet ends 09-14 against a calendar ending 09-15 (a mismatch as it stands). s1 moves the sheet to 09-15 AND the calendar to 09-16 in one
// transaction and commits once s2 is seen waiting. Both committed states mismatch, so s2 must be refused; pairing the re-read sheet (09-15) with the
// snapshot calendar (09-15) would issue.
const setup6 = `UPDATE public.dmc_documents SET period_end = '2026-09-14';`
const MOVE_BOTH = `UPDATE public.dmc_documents SET period_end = '2026-09-15'; UPDATE public.payroll_periods SET end_date = '2026-09-16';`
const race6 = { s1: `BEGIN; ${MOVE_BOTH} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Docs }
const check6 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race 6: the queued send must be refused: the committed sheet and calendar disagree')}
${assert(`(SELECT count(*) FROM public.dmc_sign_tokens) = 0`, 'race 6: no link may be issued')}`

// race 7 (R1-B4): the calendar of a batch the client has NO sheet or detachment in (yet): s1 holds its row lock (a calendar edit in flight), and s2 must be seen
// waiting on it, then issue once s1 commits. A client's first sheet for that batch can commit between the lock statement and the aggregate, so every calendar row of
// the code has to be locked, whatever the documents say. CONTROL: the lock set read from the sheets the statement sees (the head before the fix): s2 never waits.
const S2_GATE_PP = S2_GATE.replace("'public.dmc_sign_tokens'::regclass", "'public.payroll_periods'::regclass").replace("s1 never wrote the token table", "s1 never wrote the calendar table")
if (S2_GATE_PP === S2_GATE) throw new Error('race setup: the calendar gate was not derived')
const s2Pp = `${S2_GATE_PP}\n${s2Call}`
const setup7 = `INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH2}', '${PERIOD}', '2026-09-01', '2026-09-15');`
const race7 = { s1: `BEGIN; UPDATE public.payroll_periods SET end_date = end_date WHERE batch_id = '${BATCH2}'; ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Pp }
const check7 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'issued'`, 'race 7: the send must issue once the calendar edit committed')}`

// race 8 (R1-F1): the sheet was generated under BATCH (its batch_id), then its store moved to BATCH2, whose calendar carries the same dates the sheet will end up
// with. The sheet ends 09-14 against BATCH's calendar ending 09-15 (a mismatch as it stands). s1 moves the sheet to 09-15 AND ITS OWN batch's calendar to 09-16 in one
// transaction and commits once s2 is seen waiting. Both committed states mismatch, so s2 must be refused; with the lock on the store's current batch only, the
// re-read sheet (09-15) is paired with the snapshot calendar of its own batch (09-15) and a link is issued. Run with the loop cut short after the first counting pass, as
// race 6, so that the calendar lock is the only guard.
const inject8 = `UPDATE public.dmc_documents SET batch_id = '${BATCH}', period_end = '2026-09-14';
INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH2}', '${PERIOD}', '2026-09-01', '2026-09-15');
UPDATE public.detachments SET batch_id = '${BATCH2}' WHERE id = '${DET}';`
const MOVE_OWN = `UPDATE public.dmc_documents SET period_end = '2026-09-15'; UPDATE public.payroll_periods SET end_date = '2026-09-16' WHERE batch_id = '${BATCH}';`
const race8 = { s1: `BEGIN; ${MOVE_OWN} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Docs }

// race 9 (R2-B2): a detachment transfer (detachments.client_id) still uncommitted when the send starts. s1 = the transfer: it holds the detachment row and commits once s2 is
// seen waiting on it. The send's statement snapshot predates that commit, so unless the detachment row is locked (and the final aggregate runs after the wait) it reads the OLD
// owner, issues the old client a link to a sheet that is no longer its own, and the transfer commits behind it. s2 must wait, re-read the owner and refuse (22023).
// CONTROL: the detachment lock removed; s2 does not wait, issues, and s1 commits only after s2 finished.
const OTHER_CLIENT = 'c9c9c9c9-0000-4000-8000-000000000002'
const S2_GATE_DET = S2_GATE.replace("'public.dmc_sign_tokens'::regclass", "'public.detachments'::regclass").replace("s1 never wrote the token table", "s1 never wrote the detachments table")
if (S2_GATE_DET === S2_GATE) throw new Error('race setup: the detachments gate was not derived')
const s2Det = `${S2_GATE_DET}\n${s2Call}`
const TRANSFER = `UPDATE public.detachments SET client_id = '${OTHER_CLIENT}' WHERE id = '${DET}';`
const race9 = { s1: `BEGIN; ${TRANSFER} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Det }
const race9NoLock = { s1: `BEGIN; ${TRANSFER} ${WAIT_S2_DONE} COMMIT;`, s2: s2Det }
const check9 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race 9: the queued send must be refused once the detachment was transferred while it waited')}
${assert(`(SELECT count(*) FROM public.dmc_sign_tokens) = 0`, 'race 9: no link may be issued for a sheet the client no longer owns')}`

// race 10 (R2-B3): a new batch's calendar row for the code and its first sheet are committed while the send runs. s1 inserts them (uncommitted) and commits once s2 is seen
// waiting: a per-row FOR SHARE locks only the rows its snapshot sees, so it never waits on an INSERT and the aggregate can pair a re-read sheet with an unlocked calendar row;
// the whole calendar table is share-locked instead, which waits for any calendar write in flight. s2 must be seen waiting, then issue (both sheets match their calendars).
// CONTROL: the table lock replaced by the per-row loop it replaced: s2 never waits.
const setup10 = `INSERT INTO public.detachments (id, client_id, batch_id) VALUES ('${DET2}', '${CLIENT}', '${BATCH2}');`
const NEW_BATCH_ROWS = `INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH2}', '${PERIOD}', '2026-09-01', '2026-09-20');
  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_start, period_end) VALUES ('${DET2}', '${CLIENT}', '${PERIOD}', '2026-09-01', '2026-09-20');`
const race10 = { s1: `BEGIN; ${NEW_BATCH_ROWS} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Pp }
const check10 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'issued'`, 'race 10: the send must issue once the new batch calendar and its sheet committed')}
${assert(`${live} = 1`, 'race 10: exactly one live link')}`

// race 11 (R3-B1): a second detachment DET2 of the client, with no sheet yet. s2 (the send) waits at the seam before its second aggregate. Meanwhile s1 commits a sheet of
// DET2 (so that aggregate counts it, though no pass has locked DET2) and then starts a transfer of DET2 to another client, still uncommitted when s1 lets s2 go. The send must
// not issue under the old owner: it has to lock DET2 in a further pass, wait for the transfer, re-read and refuse (22023). CONTROL (round 3's exit after the second pass):
// s2 counts the sheet under the old owner and issues a link; the transfer commits behind it.
const setup11 = `INSERT INTO public.detachments (id, client_id, batch_id) VALUES ('${DET2}', '${CLIENT}', '${BATCH}');`
const S2_GATE_SEAM = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.objid = 3314 AND l.granted AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the seam lock';
END $g$;`
const s2Seam = `${S2_GATE_SEAM}\n${s2Call}`
const SEAM_THEN = (waitEnd) => `SELECT pg_advisory_lock(3314); ${WAIT_S2_BLOCKED}
INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_start, period_end) VALUES ('${DET2}', '${CLIENT}', '${PERIOD}', '2026-09-01', '2026-09-15');
BEGIN; UPDATE public.detachments SET client_id = '${OTHER_CLIENT}' WHERE id = '${DET2}'; SELECT pg_advisory_unlock(3314); ${waitEnd} COMMIT;`
const race11 = { s1: SEAM_THEN(WAIT_S2_BLOCKED), s2: s2Seam }
const race11Old = { s1: SEAM_THEN(WAIT_S2_DONE), s2: s2Seam }
const check11 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race 11: the send must be refused once the detachment of a sheet it counted was transferred')}
${assert(`(SELECT count(*) FROM public.dmc_sign_tokens) = 0`, 'race 11: no link may be issued for a sheet the client no longer owns')}`

// race 12 (R1-B3 / R3-B3, the one-step save): Generate checked the dates under BATCH and calls dmc_insert_generated_sheet while a move of the store to BATCH2 (whose calendar has
// IDENTICAL dates) is still uncommitted. s1 = the move, committed once s2 is seen waiting on the store row. The save must wait, re-read the store's batch and refuse as stale
// (EWD01), so no sheet is recorded under a batch whose calendar the dates were not checked against. CONTROL: the store lock removed from the function: the save reads BATCH
// from its snapshot, does not wait, saves, and the move commits behind it.
const SAVE_LOCK = 'WHERE d.id = p_detachment_id FOR SHARE;'
if (MIG.split(SAVE_LOCK).length !== 2) throw new Error('control: the store lock of the save was not found exactly once, the control would be vacuous')
const MIG_SAVE_NOLOCK = MIG.replace(SAVE_LOCK, () => 'WHERE d.id = p_detachment_id;')
const PDF = `${DET}/${PERIOD}/payroll/unsigned-1.pdf`
const setup12 = `CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('race.sub', true), '')::uuid $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.objects (bucket_id text, name text, created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO storage.objects (bucket_id, name) VALUES ('dmc-documents', '${PDF}');
ALTER TABLE public.payroll_periods ADD COLUMN status text NOT NULL DEFAULT 'closed';
ALTER TABLE public.dmc_documents ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid(), ADD COLUMN period_type text, ADD COLUMN pdf_path text, ADD COLUMN created_by uuid,
  ADD COLUMN prepared_by_name text, ADD COLUMN reviewed_by_name text, ADD COLUMN group_label text, ADD COLUMN render_props jsonb, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
DELETE FROM public.dmc_documents;
INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH2}', '${PERIOD}', '2026-09-01', '2026-09-15');`
const s2Save = `${S2_GATE_DET}
SELECT set_config('race.sub', '${ADMIN_A}', false);
DO $x$ BEGIN
  INSERT INTO public.race_results (session, outcome)
  SELECT 's2', 'saved' FROM public.dmc_insert_generated_sheet('${DET}', '${CLIENT}', '${PERIOD}', 'payroll', '2026-09-01', '2026-09-15', '${BATCH}', '${PDF}', 'P', NULL, '7', '{}'::jsonb);
EXCEPTION WHEN sqlstate 'EWD01' THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'stale');
END $x$;`
const MOVE = `UPDATE public.detachments SET batch_id = '${BATCH2}' WHERE id = '${DET}';`
const race12 = { s1: `BEGIN; ${MOVE} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Save }
const race12NoLock = { s1: `BEGIN; ${MOVE} ${WAIT_S2_DONE} COMMIT;`, s2: s2Save }
const check12 = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'stale'`, 'race 12: a save queued behind a batch move must be refused as stale')}
${assert(`(SELECT count(*) FROM public.dmc_documents) = 0`, 'race 12: no sheet may be saved under a batch its dates were not checked against')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration loads in the minimal world; one send leaves exactly one live link, a second replaces it',
      check: `SET ROLE service_role; SELECT * FROM ${issue(ADMIN_A)}; SELECT * FROM ${issue(ADMIN_B)}; RESET ROLE;
${assert(`${live} = 1 AND (SELECT count(*) FROM public.dmc_sign_tokens) = 2`, 'smoke: two sends, one live')}`,
      expect: 'pass' },
    { name: 'RACE 1: two concurrent first sends; s2 is seen waiting on s1, then replaces the first link; exactly one live link',
      race: race1, check: check1, expect: 'pass' },
    { name: 'RACE 1 CONTROL: without the advisory lock both first sends commit a live link (proves the arm bites)',
      payload: MIG_NO_LOCK, race: race1NoLock, check: check1,
      expectError: 'exactly one live link after two concurrent first sends' },
    { name: 'RACE 2: a send queued behind a client switching to paper signing is refused when its turn comes',
      race: race2, check: check2, expect: 'pass' },
    { name: 'RACE 2 CONTROL: with the lock after the eligibility checks the queued send still issues a link (proves the arm bites)',
      payload: MIG_LOCK_LATE, race: race2, check: check2,
      expectError: 'the queued send must be refused' },
    { name: 'RACE 3: a send queued on a live token row lock is refused when its rights were withdrawn while it waited; the original link stays live',
      setup: setup3, race: race3, check: check3, expect: 'pass' },
    { name: 'RACE 3 CONTROL: with the token-row lock after the rights check the queued send still replaces the link (proves the arm bites)',
      setup: setup3, payload: MIG_ROWLOCK_LATE, race: race3, check: check3,
      expectError: 'the queued send must be denied once its rights were withdrawn' },
    { name: 'RACE 4: a send queued behind a void of the only live document is refused when its turn comes; no link is issued',
      race: race4, check: check4, expect: 'pass' },
    { name: 'RACE 4 CONTROL: with a plain read of the document the send does not wait and still issues a link for the voided period (proves the arm bites)',
      payload: MIG_DOC_NOLOCK, race: race4NoLock, check: check4,
      expectError: 'the queued send must be refused once the document was voided' },
    { name: 'RACE 5: a send queued behind a regeneration (void + replacement insert) sees the replacement and issues a link',
      race: race5, check: check5, expect: 'pass' },
    { name: 'RACE 5 CONTROL: without the second locking lookup the send is refused although an unsigned replacement exists (proves the arm bites)',
      payload: MIG_NO_REREAD, race: race5, check: check5,
      expectError: 'the queued send must see the replacement document' },
    { name: 'RACE 5b: with a second unsigned sheet present, a send queued behind a regeneration still reports the replacement start',
      setup: setup5b, race: race5, check: check5b, expect: 'pass' },
    { name: 'RACE 5b CONTROL: with the early exit after the first counting pass the send reports the other sheet start (proves the arm bites)',
      setup: setup5b, payload: MIG_EXIT_EARLY, race: race5, check: check5b,
      expectError: 'the queued send must report the earliest start' },
    { name: 'RACE 6: a send queued behind a sheet and calendar edited together is refused when the committed pair disagrees',
      setup: setup6, race: race6, check: check6, expect: 'pass' },
    { name: 'RACE 6 (calendar lock alone): the same with the loop cut short after the first counting pass: the calendar lock still refuses',
      setup: setup6, payload: MIG_EXIT_EARLY, race: race6, check: check6, expect: 'pass' },
    { name: 'RACE 6 CONTROL: without the calendar lock (and the loop cut short) the re-read sheet is paired with the snapshot calendar and a link is issued (proves the arm bites)',
      setup: setup6, payload: MIG_NO_PPLOCK, race: race6, check: check6,
      expectError: 'the queued send must be refused: the committed sheet and calendar disagree' },
    { name: 'RACE 7: a send is queued behind a calendar edit of a batch the client has no sheet or detachment in, and issues once it commits',
      setup: setup7, race: race7, check: check7, expect: 'pass' },
    { name: 'RACE 7 CONTROL: without the calendar lock the send never waits on that calendar row (proves the arm bites)',
      setup: setup7, payload: MIG_NO_PP, race: race7, check: check7,
      expectError: 'race did not happen: s2 never blocked on s1' },
    { name: 'RACE 8: a sheet and the calendar of the batch it was generated under edited together, its store since moved to another batch: the send is refused',
      inject: inject8, payload: MIG_EXIT_EARLY, race: race8, check: check6, expect: 'pass' },
    { name: 'RACE 8 CONTROL: without the calendar lock (and the loop cut short) the re-read sheet is paired with its snapshot calendar and a link is issued (proves the arm bites)',
      inject: inject8, payload: MIG_NO_PPLOCK, race: race8, check: check6,
      expectError: 'the queued send must be refused: the committed sheet and calendar disagree' },
    { name: 'RACE 9: a send queued behind a detachment transfer to another client is refused when its turn comes; no link is issued',
      race: race9, check: check9, expect: 'pass' },
    { name: 'RACE 9 CONTROL: without the detachments lock the send does not wait, reads the old owner and issues a link (proves the arm bites)',
      payload: MIG_NO_DETLOCK, race: race9NoLock, check: check9,
      expectError: 'the queued send must be refused once the detachment was transferred' },
    { name: 'RACE 10: a send is queued behind a new batch calendar row and its first sheet, and issues once they committed',
      setup: setup10, race: race10, check: check10, expect: 'pass' },
    { name: 'RACE 10 CONTROL: with the per-row calendar lock the send never waits on a calendar row an open transaction inserted (proves the arm bites)',
      setup: setup10, payload: MIG_PP_ROWS, race: race10, check: check10,
      expectError: 'race did not happen: s2 never blocked on s1' },
    { name: 'RACE 11: a sheet of another detachment commits between the detachment lock and the aggregate, then that detachment is transferred: the send locks it in a further pass, waits and is refused',
      setup: setup11, payload: MIG_SEAM, race: race11, check: check11, expect: 'pass' },
    { name: 'RACE 11 CONTROL: with the exit after the second pass the send counts the sheet under the old owner and issues a link (proves the arm bites)',
      setup: setup11, payload: MIG_SEAM_OLD_EXIT, race: race11Old, check: check11,
      expectError: 'race 11: the send must be refused once the detachment of a sheet it counted was transferred' },
    { name: 'RACE 12: a one-step save queued behind a move of its store to a batch with identical dates is refused as stale; no sheet is saved',
      setup: setup12, race: race12, check: check12, expect: 'pass' },
    { name: 'RACE 12 CONTROL: without the store lock in the save it does not wait and saves the sheet under the old batch (proves the arm bites)',
      setup: setup12, payload: MIG_SAVE_NOLOCK, race: race12NoLock, check: check12,
      expectError: 'race 12: a save queued behind a batch move must be refused as stale' },
  ],
}
