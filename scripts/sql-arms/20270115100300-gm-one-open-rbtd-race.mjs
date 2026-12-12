// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the one-open-back-to-duty-request-per-guard index (#2609 PR 3a, migration 20270115100300_gm_one_open_rbtd_per_guard.sql).
// The functional proof (allow / deny matrix, the supervisor who cannot see the open row, the real gm_commit_transition refusal) is
// supabase/tests/gm_one_open_rbtd.test.sql; this spec holds what one session cannot show: TWO filers at the same moment, and the
// migration's own pre-flight and postcondition.
//
// WORLD. The one table the migration indexes, in its minimal shape (the three columns the index reads plus two for realism), plus the stub
// tables / functions the migration's review-fix functions and policies name when they are created (profiles, employees, ...). The migration
// under test is the REAL file.
//
// RACE. s1 files an open request for a guard and keeps its transaction open; s2 (started only once s1 holds a row lock on the table, seen in
// pg_locks) files another for the SAME guard. s1 commits only after it OBSERVES s2 blocked on its transaction (pg_stat_activity
// wait_event_type = 'Lock', pg_blocking_pids); nothing is timed by sleeping. s2 then gets 23505 naming the index (caught in a DO block and
// recorded, so the session itself ends clean) and the guard has exactly one open request.
// CONTROL: the same two sessions on the baseline WITHOUT the migration (payload SELECT 1; a stripped migration would fail its own COMMENT
// and postcondition): s2 inserts and COMPLETES while s1 is still open, no wait, and the guard ends with two open requests. That shows the
// race arm's overlap is real and that only the index stops it.
//
// LINKED-ORDER ARMS (#2971, migration 20270121150000_linked_order_table_guard.sql). The two interleavings of "an editor completes a back-to-duty request against an
// assignment order" and "someone changes that order", both under SET ROLE authenticated with jwt claims (a superuser session is the system and is skipped by the
// triggers, so it could prove nothing). Their payload is the one-open-request migration PLUS the linked-order migration, the REAL files: the world models what the
// linked-order migration's predecessor guard demands, so nothing is loosened: the real licence_override_actor_ok / licence_can_override bodies (sliced out of
// 20261227100000, so their md5 pins hold), a stub has_admin_tier_role, and the link column with its real FK (ON DELETE SET NULL) and partial index.
//   RACE-L  (cancel first): s1, an editor, cancels the order and holds the transaction; s2, an editor, completes the request against it and is seen blocked on s1's row lock
//           (the trigger's FOR SHARE); s1 commits; s2 is refused 22023 and the request stays approved_back_to_duty. CONTROL: without the migration s2 completes beside the open
//           cancel (a foreign-key check takes only a KEY SHARE lock, which a non-key update does not conflict with) and the request ends back_to_duty on a cancelled order.
//   RACE-L2 (link first): s1, an editor, completes the request and holds the transaction; s2, a Deployment-read-only admin, cancels the order and is seen blocked on s1's share
//           lock; s1 commits; the guard re-reads in a fresh statement snapshot, sees the committed link and refuses s2 (42501); the order stays acknowledged. This is the arm that
//           breaks if the guard's read becomes STABLE (it would reuse the statement snapshot taken before the wait). CONTROL: without the migration s2 cancels beside the open link.
// s2 starts only once s1 holds a transaction-level advisory lock taken AFTER its write (so the row lock the interleaving needs exists, not merely the table lock); s1 commits
// only after it observes s2 waiting on it (pg_stat_activity, read as the superuser s1 returns to: a SET ROLE session cannot see another session's wait).
import fs from 'node:fs'

// run with NO surrounding BEGIN / COMMIT, the way the Supabase CLI replay applies a file (the migration is one DO block)
const MIG = fs.readFileSync('supabase/migrations/20270115100300_gm_one_open_rbtd_per_guard.sql', 'utf8')
const LINK_MIG = fs.readFileSync('supabase/migrations/20270121150000_linked_order_table_guard.sql', 'utf8')
// the two licence helpers, byte for byte as 20261227100000 defines them (the linked-order migration pins md5(prosrc) of both)
const FOUNDATION = fs.readFileSync('supabase/migrations/20261227100000_licence_posting_foundation.sql', 'utf8')
const HELPERS = (() => {
  const a = FOUNDATION.indexOf('CREATE OR REPLACE FUNCTION public.licence_override_actor_ok(')
  const tail = 'AS $$ SELECT public.licence_override_actor_ok((SELECT auth.uid())) $$;'
  const b = FOUNDATION.indexOf(tail, a)
  if (a < 0 || b < 0) throw new Error('the licence helper definitions moved in 20261227100000: re-slice them')
  return FOUNDATION.slice(a, b + tail.length)
})()

const G = 'e8e8e8e8-0000-4000-8000-000000000001'
const DAY = '2031-03-05'
// linked-order arms: a guard with an assignment order and an approved request, an editor and a Deployment-read-only admin
const G2 = 'e8e8e8e8-0000-4000-8000-000000000002'
const ORDER = 'e8e8e8e8-0000-4000-8000-0000000000a1'
const REQ = 'e8e8e8e8-0000-4000-8000-0000000000a2'
const EDITOR = 'e8e8e8e8-0000-4000-8000-0000000000e1'
const NONEDITOR = 'e8e8e8e8-0000-4000-8000-0000000000e2'

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, movement_type text NOT NULL, review_status text NOT NULL,
  detachment_id uuid, effective_date date NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  returned_at timestamptz, prior_detachment_id uuid, applied_to_status boolean,
  resulting_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL);
CREATE INDEX guard_movement_reports_resulting_movement_id_idx ON public.guard_movement_reports (resulting_movement_id) WHERE resulting_movement_id IS NOT NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.guard_movement_reports TO authenticated;
CREATE TABLE public.race_results (session text, outcome text, message text);
GRANT SELECT, INSERT ON public.race_results TO authenticated;
-- What the review-fix objects in the migration read when they are CREATED (LANGUAGE sql bodies and policy expressions are resolved at create time).
-- Only the columns they name; the race itself runs as the connecting superuser, so none of these are consulted by the two filers.
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text, roles text[], admin_classifications text[]);
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[], detachment_id uuid);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
-- the linked-order arms: the helpers' real bodies over stub profiles. EDITOR holds a classification no restriction names; NONEDITOR one restricted from Deployment write.
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin']::text[], false) $$;
${HELPERS}
INSERT INTO public.profiles (id, status, roles, admin_classifications) VALUES
  ('${EDITOR}', 'active', ARRAY['admin'], ARRAY['deployment']),
  ('${NONEDITOR}', 'active', ARRAY['admin'], ARRAY['accounting']);
INSERT INTO public.admin_section_restrictions VALUES ('accounting', 'deployment', 'write');
`
const OPEN = `('pending', 'needs_review', 'flagged', 'approved_back_to_duty')`
const insertRbtd = (status = 'pending') => `INSERT INTO public.guard_movement_reports (guard_id, movement_type, review_status, effective_date)
  VALUES ('${G}', 'request_back_to_duty', '${status}', '${DAY}')`
const openCount = `(SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = '${G}' AND movement_type = 'request_back_to_duty' AND review_status IN ${OPEN})`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

// s2 files the second request; a unique violation is caught and recorded so the session ends clean (the runner judges stderr)
const s2Body = `DO $b$ DECLARE v_msg text; BEGIN
  BEGIN
    ${insertRbtd()};
    INSERT INTO public.race_results VALUES ('s2', 'inserted', NULL);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    INSERT INTO public.race_results VALUES ('s2', '23505', v_msg);
  END;
END $b$;`
// s2 starts only once another backend holds a row lock on the table (s1 inside its insert)
const s2 = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.guard_movement_reports'::regclass AND l.granted
               AND l.mode = 'RowExclusiveLock' AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote guard_movement_reports';
END $g$;
${s2Body}`
// s1 files and holds. Real arm: commit only after s2 is OBSERVED waiting on this transaction. Control: commit only after s2's
// result row is visible (it completed while s1 was still open: nothing made it wait).
const s1 = (until) => `BEGIN;
${insertRbtd()};
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF ${until} THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: ${until.includes('race_results') ? 's2 never completed beside s1' : 's2 never blocked on s1'}';
END $w$;
COMMIT;`
const s2Waiting = `EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))`
const s2Done = `EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2')`

// ---- the linked-order arms (see the header) --------------------------------------------------------------------------------------------
const asUser = (u) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${u}","role":"authenticated"}', false);`
// the order is APPLIED, as gm_file_movement files a live order (R1-B2: the link guard refuses an order that is no longer applied)
const linkSeed = `INSERT INTO public.guard_movement_reports (id, guard_id, movement_type, review_status, effective_date, applied_to_status) VALUES
  ('${ORDER}', '${G2}', 'assignment_order', 'acknowledged', '${DAY}', true),
  ('${REQ}', '${G2}', 'request_back_to_duty', 'approved_back_to_duty', '${DAY}', NULL);`
const complete = `UPDATE public.guard_movement_reports SET review_status = 'back_to_duty', resulting_movement_id = '${ORDER}' WHERE id = '${REQ}'`
const cancel = `UPDATE public.guard_movement_reports SET review_status = 'cancelled' WHERE id = '${ORDER}'`
const retype = `UPDATE public.guard_movement_reports SET movement_type = 'on_sick_leave' WHERE id = '${ORDER}'`
const linkPayload = `${MIG}\n${LINK_MIG}`
// s2 starts only once another backend holds a transaction-level advisory lock: s1 takes it AFTER its write statement, so the row lock the interleaving needs exists
const waitForS1 = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took its advisory lock';
END $g$;`
// s1 (an editor): write, take the advisory lock, return to the superuser (so pg_stat_activity shows s2's wait), hold until `until`, commit
const linkS1 = (write, until) => `${asUser(EDITOR)}
BEGIN;
${write};
SELECT pg_advisory_xact_lock(7101);
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF ${until} THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: ${until.includes('race_results') ? 's2 never completed beside s1' : 's2 never blocked on s1'}';
END $w$;
COMMIT;`
// s2: the write, its refusal (if any) caught and recorded so the session ends clean
const linkS2 = (user, write, refusedState) => `${asUser(user)}
${waitForS1}
DO $b$ DECLARE v_msg text; BEGIN
  BEGIN
    ${write};
    INSERT INTO public.race_results VALUES ('s2', 'done', NULL);
  EXCEPTION WHEN SQLSTATE '${refusedState}' THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    INSERT INTO public.race_results VALUES ('s2', '${refusedState}', v_msg);
  END;
END $b$;
RESET ROLE;`
// R1-B1: the caller's snapshot is fixed at its first statement, so a REPEATABLE READ session can miss a link committed after it (the guard's EXISTS reads that snapshot)
const rrAs = (user, write) => `${asUser(user)}
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM public.guard_movement_reports;
${write};
COMMIT;
RESET ROLE;`
const rowState = `(SELECT string_agg(id::text || '=' || review_status || '/' || coalesce(resulting_movement_id::text, '-'), ' ' ORDER BY id) FROM public.guard_movement_reports WHERE guard_id = '${G2}')`
const s2Outcome = `(SELECT outcome FROM public.race_results WHERE session = 's2')`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'RACE: two filers for the same guard at once; s2 is seen waiting on s1, then gets 23505 naming the index and the guard has ONE open request',
      race: { s1: s1(s2Waiting), s2 },
      check: `${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = '23505'`, 'the second filer must be refused with 23505')}
${assert(`(SELECT message FROM public.race_results WHERE session = 's2') LIKE '%gmr_one_open_rbtd_per_guard%'`, 'the refusal must name the index')}
${assert(`${openCount} = 1`, 'exactly one open request must remain')}`,
      expect: 'pass' },
    { name: 'RACE CONTROL: without the migration s2 does NOT wait, completes beside the still-open s1, and the guard ends with TWO open requests (proves the arm bites)',
      payload: 'SELECT 1;',
      race: { s1: s1(s2Done), s2 },
      check: `${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'inserted'`, 'without the index the second filer must get its request in')}
${assert(`${openCount} = 2`, 'without the index two open requests exist')}`,
      expect: 'pass' },
    { name: 'PRE-FLIGHT: a guard that already has two open requests makes the migration raise its own sentence and create no index',
      setup: `${insertRbtd('pending')}; ${insertRbtd('flagged')};`,
      expectError: 'resolve them first, nothing changed' },
    { name: 'WRONG-KEY: a same-named unique index on (guard_id, id) already exists; IF NOT EXISTS accepts it, the postcondition raises',
      setup: `CREATE UNIQUE INDEX gmr_one_open_rbtd_per_guard ON public.guard_movement_reports (guard_id, id)
        WHERE movement_type = 'request_back_to_duty' AND review_status IN ${OPEN};`,
      expectError: 'index key is 2 column(s)' },
    { name: 'RACE-L (cancel first): an editor cancels the order, a second editor completing the request against it is seen waiting, then refused 22023; the request stays approved_back_to_duty',
      setup: linkSeed, payload: linkPayload,
      race: { s1: linkS1(cancel, s2Waiting), s2: linkS2(EDITOR, complete, '22023') },
      check: `${assert(`${s2Outcome} = '22023'`, 'the completion must be refused 22023')}
${assert(`${rowState} = '${ORDER}=cancelled/- ${REQ}=approved_back_to_duty/-'`, 'the order is cancelled and the request must be untouched')}`,
      expect: 'pass' },
    { name: 'RACE-L CONTROL: without the migration s2 does NOT wait, completes beside the open cancel, and the request ends back_to_duty on a CANCELLED order (proves the arm bites)',
      setup: linkSeed,
      race: { s1: linkS1(cancel, s2Done), s2: linkS2(EDITOR, complete, '22023') },
      check: `${assert(`${s2Outcome} = 'done'`, 'without the guard the completion must get through')}
${assert(`${rowState} = '${ORDER}=cancelled/- ${REQ}=back_to_duty/${ORDER}'`, 'without the guard the request links to the cancelled order')}`,
      expect: 'pass' },
    { name: 'RACE-L2 (link first): an editor completes the request, a read-only Deployment admin cancelling the order is seen waiting, then refused 42501 by a fresh read of the committed link; the order stays acknowledged',
      setup: linkSeed, payload: linkPayload,
      race: { s1: linkS1(complete, s2Waiting), s2: linkS2(NONEDITOR, cancel, '42501') },
      check: `${assert(`${s2Outcome} = '42501'`, 'the cancel must be refused 42501')}
${assert(`${rowState} = '${ORDER}=acknowledged/- ${REQ}=back_to_duty/${ORDER}'`, 'the order must stay acknowledged under its link')}`,
      expect: 'pass' },
    { name: 'RACE-L2 CONTROL: without the migration s2 does NOT wait, cancels the order beside the open link, and the completed request points at a CANCELLED order (proves the arm bites)',
      setup: linkSeed,
      race: { s1: linkS1(complete, s2Done), s2: linkS2(NONEDITOR, cancel, '42501') },
      check: `${assert(`${s2Outcome} = 'done'`, 'without the guard the cancel must get through')}
${assert(`${rowState} = '${ORDER}=cancelled/- ${REQ}=back_to_duty/${ORDER}'`, 'without the guard the link points at a cancelled order')}`,
      expect: 'pass' },
    { name: 'ISOLATION (R1-B1, R2-S1): a Deployment-read-only admin changing an UNLINKED assignment order inside REPEATABLE READ is refused with the isolation sentence (the refusal comes before the link read, which would use a stale snapshot that can predate a link committed meanwhile)',
      setup: linkSeed, payload: linkPayload,
      inject: rrAs(NONEDITOR, cancel),
      expectError: 'READ COMMITTED' },
    { name: 'ISOLATION editor retype (R2-B1): a Deployment editor changing the TYPE of an assignment order inside REPEATABLE READ is refused with the isolation sentence (the link read would use a stale snapshot)',
      setup: linkSeed, payload: linkPayload,
      inject: rrAs(EDITOR, retype),
      expectError: 'READ COMMITTED' },
    { name: 'ISOLATION allow: a Deployment editor cancelling an order inside REPEATABLE READ is not refused',
      setup: linkSeed, payload: linkPayload,
      inject: rrAs(EDITOR, cancel),
      check: assert(`${rowState} = '${ORDER}=cancelled/- ${REQ}=approved_back_to_duty/-'`, 'the editor cancel must go through'),
      expect: 'pass' },
  ],
}
