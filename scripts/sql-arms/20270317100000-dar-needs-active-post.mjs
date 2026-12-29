// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Two-session arms for 20270317100000_dar_needs_active_post.sql (issue #499). The one-session proof is supabase/tests/dar_needs_active_post.test.sql; this spec holds what one transaction cannot show:
// DAR being switched on while the last post goes, two people removing the last two posts at once (also from REPEATABLE READ snapshots), and the merge's lock order.
//
// WORLD. The two tables the triggers read, and the REAL migration file as the payload. Each racing s2 starts once s1 holds advisory lock 317 (taken after s1's first write), and s1 commits once it SEES s2
// blocked on it: nothing is timed by sleeping. `SET CONSTRAINTS ALL IMMEDIATE` runs the deferred check where its session can catch the refusal.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270317100000_dar_needs_active_post.sql', 'utf8')
const LOCK = 'where d.id = old.detachment_id for no key update;'
if (!MIG.includes(LOCK)) throw new Error('control: the site lock was not found, the control would be vacuous')
const MIG_NO_LOCK = MIG.replace(LOCK, () => 'where d.id = old.detachment_id;')

const ISOLATION = "current_setting('transaction_isolation') <> 'read committed'"
if (MIG.split(ISOLATION).length !== 3) throw new Error('control: expected the isolation check in both functions, the control would be vacuous')
// the postcondition asks for the check's text, so the control keeps the words and makes the condition never true (the pattern also matches inside `elsif`)
const MIG_NO_ISOLATION = MIG.replaceAll(`if ${ISOLATION} then`, () => `if false and ${ISOLATION} then`)

const DET = 'd9d9d9d9-0000-4000-8000-000000000001'
const P1 = 'f9f9f9f9-0000-4000-8000-000000000001'
const P2 = 'f9f9f9f9-0000-4000-8000-000000000002'

const OFF_MSG = 'This site has no active posts yet. Add its posts first, then turn DAR on.'
const ON_MSG = 'DAR is on at this site, so it needs at least one active post. Add another post first, or turn DAR off.'
const BUSY_MSG = 'This site is being changed by someone else right now. Nothing was saved. Try again in a moment.'
const ISOLATION_MSG = 'This change needs a READ COMMITTED transaction. Nothing was saved.'

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY, is_dar_enabled boolean NOT NULL DEFAULT false, dar_owns_hours_from date);
CREATE TABLE public.detachment_posts (id uuid PRIMARY KEY, detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE, is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.race_results (session text, outcome text);
-- a sequence is not MVCC: the one way a REPEATABLE READ session can see that the other one has committed
CREATE SEQUENCE public.s1_committed;
`

// one statement, so one transaction: a site inserted with DAR on needs its posts at commit
const site = (darOn, ...posts) => `
DO $s$ BEGIN
  INSERT INTO public.detachments (id, is_dar_enabled) VALUES ('${DET}', ${darOn});
  INSERT INTO public.detachment_posts (id, detachment_id) VALUES ${posts.map((p) => `('${p}', '${DET}')`).join(', ')};
END $s$;`

const READY = 'SELECT pg_advisory_xact_lock(317);'
const GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.objid = 317 AND l.granted AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never made its first write';
END $g$;`
// the second EXISTS only ever fires in the control, where s2 has no lock to wait on and finishes first
const WAIT_S2 = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))
       OR EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`

const OK = (s) => `INSERT INTO public.race_results (session, outcome) VALUES ('${s}', 'ok');`
const s1 = (first) => `BEGIN;
${first}
${READY}
${WAIT_S2}
${OK('s1')}
COMMIT;`
// s2's write; a P0001 refusal is recorded by its sentence, anything else (40P01 included) fails the arm
const s2 = (write) => `${GATE}
DO $x$ BEGIN
  BEGIN
    ${write};
    SET CONSTRAINTS ALL IMMEDIATE;
    ${OK('s2')}
  EXCEPTION WHEN sqlstate 'P0001' THEN
    INSERT INTO public.race_results (session, outcome) VALUES ('s2', SQLERRM);
  END;
END $x$;`

const deactivate = (p) => `UPDATE public.detachment_posts SET is_active = false WHERE id = '${p}'`
const ENABLE = `UPDATE public.detachments SET is_dar_enabled = true WHERE id = '${DET}'`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const outcome = (s, want, msg) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${s}') = '${want}'`, msg)
const active = (n, msg) => assert(`(SELECT count(*) FROM public.detachment_posts WHERE detachment_id = '${DET}' AND is_active) = ${n}`, msg)
const darOn = (want, msg) => assert(`(SELECT is_dar_enabled FROM public.detachments WHERE id = '${DET}') IS ${want}`, msg)

const lastTwo = {
  inject: site(true, P1, P2),
  race: { s1: s1(`${deactivate(P1)};\nSET CONSTRAINTS ALL IMMEDIATE;`), s2: s2(deactivate(P2)) },
  check: `${outcome('s1', 'ok', 'last two: the first removal must succeed')}
${outcome('s2', ON_MSG, 'last two: exactly one of the two removals may succeed')}
${active(1, 'last two: one active post must be left')}`,
}

// Both sessions are REPEATABLE READ. s2 reads the posts (taking its snapshot) BEFORE s1 makes its removal, and writes only after s1 has committed: its snapshot still shows s1's post as active, so without
// the isolation refusal its own removal passes and the site is left with none. s1 is refused too (neither may commit).
const rrRemove = (s, p) => `DO $x$ BEGIN
  BEGIN
    ${deactivate(p)};
    SET CONSTRAINTS ALL IMMEDIATE;
    ${OK(s)}
  EXCEPTION WHEN sqlstate 'P0001' THEN
    INSERT INTO public.race_results (session, outcome) VALUES ('${s}', SQLERRM);
  END;
END $x$;`
const SNAPSHOT_TAKEN = 'SELECT pg_advisory_xact_lock(318);'
const WAIT_FOR = (cond, what) => `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    IF ${cond} THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: ${what}';
END $w$;`
const held = (key) => `EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.objid = ${key} AND l.pid <> pg_backend_pid())`
const repeatableRead = {
  inject: site(true, P1, P2),
  race: {
    s1: `${WAIT_FOR(held(318), 's2 never took its snapshot')}
BEGIN ISOLATION LEVEL REPEATABLE READ;
${rrRemove('s1', P1)}
COMMIT;
SELECT nextval('public.s1_committed');`,
    s2: `BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM public.detachment_posts WHERE is_active;
${SNAPSHOT_TAKEN}
${WAIT_FOR('(SELECT is_called FROM public.s1_committed)', 's1 never committed')}
${rrRemove('s2', P2)}
COMMIT;`,
  },
  check: `${outcome('s1', ISOLATION_MSG, 'repeatable read: the first removal must be refused')}
${outcome('s2', ISOLATION_MSG, 'repeatable read: the second removal must be refused')}
${active(2, 'repeatable read: both posts must be left')}`,
}

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: '1: DAR is switched on first: removing the last post waits for it, then is refused',
      inject: site(false, P1),
      race: { s1: s1(`${ENABLE};`), s2: s2(deactivate(P1)) },
      check: `${outcome('s1', 'ok', 'enable first: the switch must succeed')}
${outcome('s2', ON_MSG, 'enable first: the removal must be refused')}
${darOn('TRUE', 'enable first: DAR must be on')}
${active(1, 'enable first: the post must still be active')}`,
      expect: 'pass' },
    { name: '2: the last post is removed first: switching DAR on waits for it, then is refused',
      inject: site(false, P1),
      race: { s1: s1(`${deactivate(P1)};\nSET CONSTRAINTS ALL IMMEDIATE;`), s2: s2(ENABLE) },
      check: `${outcome('s1', 'ok', 'removal first: the removal must succeed')}
${outcome('s2', OFF_MSG, 'removal first: the switch must be refused')}
${darOn('FALSE', 'removal first: DAR must stay off')}`,
      expect: 'pass' },
    { name: '3: two sessions each remove one of the last two posts: exactly one succeeds', ...lastTwo, expect: 'pass' },
    { name: '3 CONTROL: without the site lock both removals go through (proves arm 3 bites)', ...lastTwo, payload: MIG_NO_LOCK,
      expectError: 'last two: exactly one of the two removals may succeed' },
    { name: '3b: two REPEATABLE READ sessions each remove one of the last two posts: both are refused', ...repeatableRead, expect: 'pass' },
    { name: '3b CONTROL: without the isolation check both removals commit and no post is left (the hole arm 3b closes)', ...repeatableRead, payload: MIG_NO_ISOLATION,
      check: `${outcome('s1', 'ok', 'control: the first removal must go through')}
${outcome('s2', 'ok', 'control: the second removal must go through on its old snapshot')}
${active(0, 'control: no active post may be left')}`,
      expect: 'pass' },
    { name: '4: the merge order (site row, then the post): the removal gives up with a plain sentence, the holder finishes, no deadlock',
      inject: site(true, P1, P2),
      race: {
        s1: `BEGIN;
SELECT 1 FROM public.detachments WHERE id = '${DET}' FOR UPDATE;
${READY}
${WAIT_S2}
SELECT 1 FROM public.detachment_posts WHERE id = '${P1}' FOR UPDATE;
${OK('s1')}
COMMIT;`,
        s2: s2(deactivate(P1)),
      },
      check: `${outcome('s1', 'ok', 'merge order: the holder of the site row must finish')}
${outcome('s2', BUSY_MSG, 'merge order: the removal must get the being-changed sentence')}
${active(2, 'merge order: the refused removal must have changed nothing')}`,
      expect: 'pass' },
  ],
}
