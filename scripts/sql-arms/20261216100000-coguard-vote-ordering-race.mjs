// scripts/sql-arms/20261216100000-coguard-vote-ordering-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Strict vote ordering (20261216100000, #2272): the CROSS-SESSION proofs. The functional proof (derived seeding, no session INSERT / DELETE, the single-session
// ordering rows, type immutability, the approval stamp) is supabase/tests/rls_coguard_vote_integrity.test.sql; this spec holds what one session cannot show: the
// lock order between a vote-row change and a write of the request row. The world is a minimal stand-in (guard_requests / votes / employees, auth.uid() from the
// claims GUC, is_active_user() true) carrying the REAL column guard, the REAL guard_request_accepts_votes and the REAL coguard_vote_update policy (cut out of
// 20261213100000 / 20261213100001 by markers: a missing marker throws), and the payload is THIS migration's four trigger functions + its trigger block (cut out by
// markers). The vote session runs SET ROLE authenticated with claims; "service role" = the superuser session.
//
// HARNESS: the dblink holder / arm pattern of 20261212100000-guard-slot-atomic-race.mjs. Nothing is timed by sleeping: every wait is "until blocked" or
// "until finished", bounded, and a race that did not happen fails the arm. World: request R (open swap), its vote row X (co-guard C, user U), a second request R2.
//
//   a   (Codex 1) holder = approve UPDATE of R, uncommitted; arm = a CHANGED / SAME-VALUE vote by the co-guard, or a voted_at-only write by the service role: fails
//       at once with 55P03 (it finished while the holder was still open); after the commit the retry updates 0 rows.
//       CONTROL (WHEN OLD.vote IS DISTINCT FROM NEW.vote restored): the same-value PATCH commits a new voted_at while the approve is uncommitted and lands after it.
//   b   holder = a vote-row change (changed / same-value / timestamp-only), uncommitted; arm = the approve: blocked; the holder commits, the arm completes.
//       CONTROL (a plain SELECT, no lock): the approve commits at once and the vote lands after it (the #2268 race).
//   c   holder = R FOR NO KEY UPDATE (the RPC's first step); arm = a vote: 55P03 at once; the holder re-seeds (date UPDATE) and commits: no 40P01.
//       CONTROL (FOR SHARE without NOWAIT): the arm waits holding X, the re-seed waits on X: 40P01.
//   d   holder = a vote uncommitted; arm = the filer's date UPDATE: blocked; after the commit the re-seed resets the vote: one order.
//   e   (stale statement snapshot) h2 holds X FOR UPDATE; the arm's vote blocks on X (its snapshot predates the close); h1 commits an approve; h2 commits;
//       the arm's vote updates 0 rows (R re-read under the lock). CONTROL (no fresh read of R): the vote lands on the approved request.
//   f   (re-seed under a vote) holder = R FOR NO KEY UPDATE + date UPDATE (X deleted, uncommitted); arm = a vote on X: waits holding no request lock; the holder
//       commits: the arm updates 0 rows, no 40P01, the fresh no_response row is present and R is still open.
//   g   (Codex R2-5) the service role re-points a vote to R2 while an uncommitted holder approves R2: 42501 at once, never waits.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20261216100000_coguard_vote_integrity.sql', 'utf8')
const PRE1 = fs.readFileSync('supabase/migrations/20261213100000_guard_request_atomic_writes.sql', 'utf8')
const PRE2 = fs.readFileSync('supabase/migrations/20261213100001_guard_request_write_policies.sql', 'utf8')

// cut a piece of text out by a regex; exactly one match or it throws (a moved marker must fail loudly)
function cut(sql, re, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`marker "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return hits[0]
}
// Each mutation must hit exactly once, or a control could silently become the real payload (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}

const fn = (sql, name, what) => cut(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(\\)[\\s\\S]*?\\n\\$\\$;`), what)
const REAL_ACCEPTS = cut(PRE1, /CREATE OR REPLACE FUNCTION public\.guard_request_accepts_votes\(p_request_id uuid\)[\s\S]*?\n\$\$;/, 'guard_request_accepts_votes')
const REAL_COLUMN_GUARD = fn(PRE1, 'guard_request_coguard_votes_update_guard', 'the column guard')
const REAL_POLICY = cut(PRE2, /CREATE POLICY "coguard_vote_update" ON public\.guard_request_coguard_votes[\s\S]*?\n    \);/, 'the coguard_vote_update policy')
const FUNCS = ['guard_requests_seed_coguard_votes', 'guard_requests_type_immutable', 'guard_requests_approval_stamp', 'guard_request_coguard_votes_open_lock']
  .map((n) => fn(MIG, n, n)).join('\n\n')
const TRIGGERS = cut(MIG, /  -- >>> arm:triggers-begin\n[\s\S]*?  -- <<< arm:triggers-end/, 'the trigger block')
const PAYLOAD = `${FUNCS}\n\nDO $arm$\nBEGIN\n${TRIGGERS}\nEND\n$arm$;`

// controls
const OPEN_LOCK_TRIGGER = /FOR EACH ROW EXECUTE FUNCTION public\.guard_request_coguard_votes_open_lock\(\);/
const PAYLOAD_WHEN = mutate(PAYLOAD, OPEN_LOCK_TRIGGER, 'FOR EACH ROW WHEN (OLD.vote IS DISTINCT FROM NEW.vote) EXECUTE FUNCTION public.guard_request_coguard_votes_open_lock();', 'WHEN restored')
const PAYLOAD_NO_LOCK = mutate(PAYLOAD, /\n   FOR SHARE OF r NOWAIT;/, ';', 'a plain SELECT, no lock')
const PAYLOAD_WAITING_SHARE = mutate(PAYLOAD, /\n   FOR SHARE OF r NOWAIT;/, '\n   FOR SHARE OF r;', 'FOR SHARE without NOWAIT')
const PAYLOAD_NO_REREAD = mutate(PAYLOAD, /PERFORM 1 FROM public\.guard_requests r[\s\S]*?FOR SHARE OF r NOWAIT;/, 'PERFORM 1;', 'no fresh read of R')

const R = 'f1f1f1f1-0000-4000-8000-000000000001'
const R2 = 'f1f1f1f1-0000-4000-8000-000000000002'
const STORE = 'd1d1d1d1-0000-4000-8000-0000000000a1'
const E_SUBJ = 'e1e1e1e1-0000-4000-8000-000000000001'
const E_C = 'e1e1e1e1-0000-4000-8000-000000000002'
const U = 'a1a1a1a1-0000-4000-8000-000000000001'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=cv_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE public.employees (id uuid PRIMARY KEY, detachment_id uuid, status text NOT NULL DEFAULT 'on_duty', user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.guard_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_type text NOT NULL, status text NOT NULL DEFAULT 'pending',
  subject_guard_id uuid NOT NULL REFERENCES public.employees(id), detachment_id uuid NOT NULL, start_date date NOT NULL, end_date date,
  approved_at timestamptz, approved_by uuid);
CREATE TABLE public.guard_request_coguard_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  coguard_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, vote text NOT NULL DEFAULT 'no_response' CHECK (vote IN ('agree','disagree','no_response')),
  voted_at timestamptz, notified_at timestamptz NOT NULL DEFAULT now(), UNIQUE (request_id, coguard_id));
-- stand-ins the seed trigger's "votes reset" audit row needs (a re-seed that discards cast votes writes it; the CHECK is the real table's)
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE TABLE public.guard_request_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE, from_status text, to_status text NOT NULL,
  actor_id uuid, actor_role text NOT NULL CHECK (actor_role IN ('supervisor','admin','cron')), reason text, occurred_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT ON public.employees TO authenticated;
GRANT SELECT, UPDATE ON public.guard_request_coguard_votes TO authenticated;
ALTER TABLE public.guard_request_coguard_votes ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped_read ON public.guard_request_coguard_votes FOR SELECT TO authenticated USING (true);
${REAL_ACCEPTS}
${REAL_COLUMN_GUARD}
CREATE TRIGGER guard_request_coguard_votes_update_guard BEFORE UPDATE ON public.guard_request_coguard_votes FOR EACH ROW EXECUTE FUNCTION public.guard_request_coguard_votes_update_guard();
${REAL_POLICY.replace(/^ +/, '  ')};

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'cv_' || p_waiter AND h.application_name = 'cv_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
-- readers (the committed state)
CREATE FUNCTION fx.req_status(p_id uuid) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.guard_requests WHERE id = p_id $f$;
CREATE FUNCTION fx.vote() RETURNS text LANGUAGE sql AS $f$ SELECT vote FROM public.guard_request_coguard_votes WHERE request_id = '${R}' AND coguard_id = '${E_C}' $f$;
CREATE FUNCTION fx.voted_at_set() RETURNS boolean LANGUAGE sql AS $f$ SELECT voted_at IS NOT NULL FROM public.guard_request_coguard_votes WHERE request_id = '${R}' AND coguard_id = '${E_C}' $f$;
CREATE FUNCTION fx.vote_rows(p_req uuid) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_coguard_votes WHERE request_id = p_req $f$;
`

// the world every arm starts from (the seed trigger is not installed yet: the vote row X is inserted by hand)
const world = `
INSERT INTO public.employees (id, detachment_id, status, user_id) VALUES ('${E_SUBJ}', '${STORE}', 'on_duty', NULL), ('${E_C}', '${STORE}', 'on_duty', '${U}');
INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id, start_date, end_date) VALUES
  ('${R}', 'swap_day_off', 'pending', '${E_SUBJ}', '${STORE}', current_date + 20, current_date + 20),
  ('${R2}', 'swap_day_off', 'pending', '${E_SUBJ}', '${STORE}', current_date + 20, current_date + 20);
INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote) VALUES ('${R}', '${E_C}', 'no_response');`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`
const got = (...steps) => steps.map((s) => `coalesce(${out(s)}, 'null') || ' ' || coalesce(${detail(s)}, 'null')`).join(` || ' | ' || `)

// the vote session = the co-guard as a REAL role; the service role = the superuser session 'svc'
const asCoguard = (label) => `SELECT fx.exec('${label}', 'SET ROLE authenticated'); SELECT fx.exec('${label}', $q$SET request.jwt.claims = '{"sub":"${U}","role":"authenticated"}'$q$);`
const UPD = (set) => `$q$WITH u AS (UPDATE public.guard_request_coguard_votes SET ${set} WHERE request_id = '${R}' AND coguard_id = '${E_C}' RETURNING 1) SELECT count(*)::text FROM u$q$`
const CHANGED = UPD(`vote = 'agree'`)
const SAME = UPD(`vote = vote`)
const TS_ONLY = UPD(`voted_at = now()`)
const APPROVE = (id) => `UPDATE public.guard_requests SET status = 'approved', approved_by = '${U}' WHERE id = '${id}'`
const REDATE = `UPDATE public.guard_requests SET start_date = start_date + 1, end_date = end_date + 1 WHERE id = '${R}'`

// ---- a: holder = approve R (uncommitted); the arm must fail at once, and after the commit update 0 rows
const armA = (step, vote, who) => `
${open('holder', 'arm')}
${who === 'co' ? asCoguard('arm') : ''}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', ${`$q$${APPROVE(R)}$q$`});
SELECT fx.send('arm', '${step}', ${vote});
SELECT fx.finish('arm', '${step}');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.send('arm', '${step}_retry', ${vote});
SELECT fx.finish('arm', '${step}_retry');`
const checkA = (step) => `
${assert(`${out(step)} = '55P03'`, `ordering a: the vote against an uncommitted approve must fail at once with 55P03`)}
${assert(`${out(`${step}_retry`)} = 'ok' AND ${detail(`${step}_retry`)} = '0' AND fx.req_status('${R}') = 'approved'`, `ordering a: after the approve commits the retry must update 0 rows`)}
${assert(`fx.vote() = 'no_response' AND NOT fx.voted_at_set()`, `ordering a: the vote row must be untouched`)}`

// ---- b: holder = a vote-row change (uncommitted); the arm = the approve
const holdB = (vote, who) => `
${open('holder', 'arm')}
${who === 'co' ? asCoguard('holder') : ''}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${vote});
SELECT fx.send('arm', 'b_approve', $q$${APPROVE(R)}$q$);`
const scheduleB = (vote, who) => `${holdB(vote, who)}
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'b_approve');`
const scheduleBControl = (vote, who) => `${holdB(vote, who)}
SELECT fx.finish('arm', 'b_approve');
SELECT fx.exec('holder', 'COMMIT');`

// ---- c: holder = R FOR NO KEY UPDATE, arm = vote, then the holder re-seeds
const scheduleC = (shouldBlock) => `
${open('holder', 'arm')}
${asCoguard('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', $q$SELECT id::text FROM public.guard_requests WHERE id = '${R}' FOR NO KEY UPDATE$q$);
SELECT fx.send('arm', 'c_vote', ${CHANGED});
${shouldBlock ? `SELECT fx.wait_blocked('arm', 'holder');` : `SELECT fx.finish('arm', 'c_vote');`}
SELECT fx.send('holder', 'c_reseed', $q$${REDATE}$q$);
SELECT fx.finish('holder', 'c_reseed');
SELECT fx.exec('holder', 'COMMIT');
${shouldBlock ? `SELECT fx.finish('arm', 'c_vote');` : ''}`

// ---- d: holder = a vote (uncommitted), arm = the filer's date UPDATE
const scheduleD = `
${open('holder', 'arm')}
${asCoguard('holder')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${CHANGED});
SELECT fx.send('arm', 'd_redate', $q$${REDATE}$q$);
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'd_redate');`

// ---- e: h2 holds X FOR UPDATE; the arm's vote blocks on X; h1 commits an approve; h2 commits
const scheduleE = `
${open('h1', 'h2', 'arm')}
${asCoguard('arm')}
SELECT fx.exec('h2', 'BEGIN');
SELECT fx.call('h2', $q$SELECT id::text FROM public.guard_request_coguard_votes WHERE request_id = '${R}' AND coguard_id = '${E_C}' FOR UPDATE$q$);
SELECT fx.send('arm', 'e_vote', ${CHANGED});
SELECT fx.wait_blocked('arm', 'h2');
SELECT fx.exec('h1', $q$${APPROVE(R)}$q$);
SELECT fx.exec('h2', 'COMMIT');
SELECT fx.finish('arm', 'e_vote');`

// ---- f: holder = R FOR NO KEY UPDATE + re-seed (X deleted, uncommitted); arm = a vote on X
const scheduleF = `
${open('holder', 'arm')}
${asCoguard('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', $q$SELECT id::text FROM public.guard_requests WHERE id = '${R}' FOR NO KEY UPDATE$q$);
SELECT fx.exec('holder', $q$${REDATE}$q$);
SELECT fx.send('arm', 'f_vote', ${CHANGED});
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'f_vote');`

// ---- g: the service role re-points a vote to R2 while R2 is being approved
const scheduleG = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${APPROVE(R2)}$q$);
SELECT fx.send('arm', 'g_move', $q$WITH u AS (UPDATE public.guard_request_coguard_votes SET request_id = '${R2}' WHERE request_id = '${R}' AND coguard_id = '${E_C}' RETURNING 1) SELECT count(*)::text FROM u$q$);
SELECT fx.finish('arm', 'g_move');
SELECT fx.exec('holder', 'COMMIT');`

const variantsA = [['a1', CHANGED, 'co', 'a changed vote by the co-guard'], ['a2', SAME, 'co', 'a SAME-VALUE vote by the co-guard'], ['a3', TS_ONLY, 'svc', 'a voted_at-only write by the service role']]
const variantsB = [['b1', CHANGED, 'co', 'a changed vote'], ['b2', SAME, 'co', 'a same-value vote'], ['b3', TS_ONLY, 'svc', 'a voted_at-only write']]

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'SMOKE: the payload loads: four trigger functions and the five triggers exist',
      setup: world,
      check: assert(`(SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('guard_requests_seed_coguard_votes_ins', 'guard_requests_seed_coguard_votes_upd', 'guard_requests_type_immutable', 'guard_requests_z_approval_stamp', 'guard_request_coguard_votes_open_lock')) = 5`, 'smoke: the five triggers must exist'),
      expect: 'pass' },

    // ---- a ---------------------------------------------------------------------------------------------------------------------------
    ...variantsA.map(([s, vote, who, label]) => ({
      name: `a. ${label} against an UNCOMMITTED approve: 55P03 at once, 0 rows after the commit`,
      setup: world, check: `${armA(s, vote, who)}\n${checkA(s)}`, expect: 'pass' })),
    { name: 'a. CONTROL (WHEN restored): a same-value PATCH commits a new voted_at while the approve is uncommitted',
      payload: PAYLOAD_WHEN, setup: world,
      check: `${armA('a2', SAME, 'co')}
${verdict(`${out('a2')} = 'ok' AND ${detail('a2')} = '1' AND fx.voted_at_set() AND fx.req_status('${R}') = 'approved'`, 'ordering a: the same-value PATCH committed a new voted_at on a request that is approved', got('a2', 'a2_retry'))}`,
      expectError: 'ordering a: the same-value PATCH committed a new voted_at' },

    // ---- b ---------------------------------------------------------------------------------------------------------------------------
    ...variantsB.map(([s, vote, who, label]) => ({
      name: `b. HOLDER = ${label} (uncommitted): the approve blocks, then completes after the holder commits`,
      setup: world, check: `${scheduleB(vote, who)}
${assert(`${out('b_approve')} = 'ok' AND fx.req_status('${R}') = 'approved'`, `ordering b: the approve must complete after the holder commits`)}`, expect: 'pass' })),
    { name: 'b. CONTROL (plain SELECT, no lock): the approve commits at once and the vote lands after it',
      payload: PAYLOAD_NO_LOCK, setup: world,
      check: `${scheduleBControl(CHANGED, 'co')}
${verdict(`${out('b_approve')} = 'ok' AND fx.req_status('${R}') = 'approved' AND fx.vote() = 'agree'`, 'ordering b: the approve committed first and the vote landed after it', got('b_approve'))}`,
      expectError: 'ordering b: the approve committed first and the vote landed after it' },

    // ---- c ---------------------------------------------------------------------------------------------------------------------------
    { name: 'c. HOLDER = R FOR NO KEY UPDATE: the vote fails at once with 55P03; the holder re-seeds and commits, no 40P01',
      setup: world,
      check: `${scheduleC(false)}
${assert(`${out('c_vote')} = '55P03'`, 'ordering c: the vote must fail at once with 55P03')}
${assert(`${out('c_reseed')} = 'ok' AND fx.vote_rows('${R}') = 1 AND fx.vote() = 'no_response'`, 'ordering c: the re-seed must complete and reset the vote (no deadlock)')}`,
      expect: 'pass' },
    { name: 'c. CONTROL (FOR SHARE without NOWAIT): the vote waits holding X, the re-seed waits on X: 40P01',
      payload: PAYLOAD_WAITING_SHARE, setup: world,
      check: `${scheduleC(true)}
${verdict(`${out('c_vote')} = '40P01' OR ${out('c_reseed')} = '40P01'`, 'ordering c: one of the two sessions was killed as a deadlock victim', got('c_vote', 'c_reseed'))}`,
      expectError: 'ordering c: one of the two sessions was killed as a deadlock victim' },

    // ---- d ---------------------------------------------------------------------------------------------------------------------------
    { name: 'd. HOLDER = a vote (uncommitted): the filer\'s date UPDATE blocks; after the commit the re-seed resets the vote (one order)',
      setup: world,
      check: `${scheduleD}
${assert(`${out('d_redate')} = 'ok' AND fx.vote() = 'no_response' AND fx.vote_rows('${R}') = 1 AND fx.req_status('${R}') = 'pending'`, 'ordering d: the date change must wait for the vote and then reset it')}`,
      expect: 'pass' },

    // ---- e ---------------------------------------------------------------------------------------------------------------------------
    { name: 'e. STALE STATEMENT SNAPSHOT: the vote waited on its row while an approve committed: 0 rows (R re-read under the lock)',
      setup: world,
      check: `${scheduleE}
${assert(`${out('e_vote')} = 'ok' AND ${detail('e_vote')} = '0' AND fx.req_status('${R}') = 'approved' AND fx.vote() = 'no_response'`, 'ordering e: a vote that waited across a committed approve must update 0 rows')}`,
      expect: 'pass' },
    { name: 'e. CONTROL (no fresh read of R): the vote lands on the approved request',
      payload: PAYLOAD_NO_REREAD, setup: world,
      check: `${scheduleE}
${verdict(`${out('e_vote')} = 'ok' AND ${detail('e_vote')} = '1' AND fx.req_status('${R}') = 'approved' AND fx.vote() = 'agree'`, 'ordering e: the vote landed on an approved request', got('e_vote'))}`,
      expectError: 'ordering e: the vote landed on an approved request' },

    // ---- f ---------------------------------------------------------------------------------------------------------------------------
    { name: 'f. RE-SEED UNDER A VOTE: the vote waits on the deleted row holding no request lock; 0 rows, no 40P01, the fresh row is there, R is open',
      setup: world,
      check: `${scheduleF}
${assert(`${out('f_vote')} = 'ok' AND ${detail('f_vote')} = '0'`, 'ordering f: the vote must update 0 rows after the re-seed commits (no deadlock)')}
${assert(`fx.vote() = 'no_response' AND fx.vote_rows('${R}') = 1 AND fx.req_status('${R}') = 'pending'`, 'ordering f: the fresh no_response row must be present and the request still open')}`,
      expect: 'pass' },

    // ---- g ---------------------------------------------------------------------------------------------------------------------------
    { name: 'g. RE-POINTING: the service role moves a vote to a request being approved: 42501 at once, never waits',
      setup: world,
      check: `${scheduleG}
${assert(`${out('g_move')} = '42501'`, 'ordering g: re-pointing a vote must fail at once with 42501')}
${assert(`fx.vote_rows('${R}') = 1 AND fx.vote_rows('${R2}') = 0 AND fx.req_status('${R2}') = 'approved'`, 'ordering g: the source row stays and the approved request got none')}`,
      expect: 'pass' },
  ],
}
