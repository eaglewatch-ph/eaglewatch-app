// scripts/sql-arms/20270112100400-no-post-dayoff-home-store.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// #2669 R1-B4: the CROSS-SESSION proof for supabase/migrations/20270112100400_no_post_dayoff_home_store.sql. The one-session proofs (which store a no-post Day-Off gets) are
// supabase/tests/guard_soundoff_locked_writes.test.sql; this holds what one session cannot show: the home-store read waiting for a reassignment of the guard.
// THE WORLD is a mini-schema: public.employees (id, store_id) and public.guard_soundoffs (id, guard_id -> employees, type, detachment_id, store_id); the payload is the migration's
// stamp function (cut by markers) plus the one BEFORE INSERT trigger that runs it.
//   R1-B4  guard G is homed at store A. s1 (a movement-style writer) locks G's employee row FOR UPDATE, moves the home store to B and has not committed; s2 files a no-post
//          Day-Off for G. With the lookup FOR SHARE, s2 waits for s1, then reads the CURRENT row: the Day-Off is stamped B. A plain read took A from the old version, and
//          the foreign-key check (which only waits) left it there.
//   CONTROL (FOR SHARE removed): the same interleaving stamps A, so the race really happened and the old code lost it.
// Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
import { slice, id, asService, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270112100400_no_post_dayoff_home_store.sql'
const FN = slice(MIG, 'create or replace function public.guard_soundoffs_store_from_post()', 'revoke all on function public.guard_soundoffs_store_from_post()')
const TRG = `create trigger guard_soundoffs_store_from_post_trg before insert or update of detachment_id on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_store_from_post();`
const PAYLOAD = `${FN}\n${TRG}`

const SHARE = /(where e\.id = new\.guard_id)\s+for share;/
if (!SHARE.test(PAYLOAD)) throw new Error('control: the FOR SHARE lookup is not in the payload')
const plainRead = PAYLOAD.replace(SHARE, '$1;')

const G = id(701), A = id(601), B = id(602), SO = id(901)

const fixture = `
CREATE TABLE public.employees (id uuid PRIMARY KEY, store_id uuid);
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY, guard_id uuid NOT NULL REFERENCES public.employees (id), type text, detachment_id uuid, store_id uuid);
CREATE TABLE public.race_results (session text, outcome text);
INSERT INTO public.employees VALUES ('${G}', '${A}');
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`

// s2 starts once s1 has written and is waiting (its pg_sleep): s1's row lock is then held
const GATE_SLEEPING = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never reached its wait';
END $g$;`
// s1 commits once s2 is seen BLOCKED by it on a row lock
const WAIT_BLOCKED = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 was never blocked';
END $w$;`

const tryDo = (session, sql) => `DO $x$ BEGIN ${sql}; INSERT INTO public.race_results VALUES ('${session}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${session}', 'refused:' || SQLSTATE || ':' || SQLERRM); END $x$;`
const reassign = `PERFORM 1 FROM public.employees WHERE id = '${G}' FOR UPDATE; UPDATE public.employees SET store_id = '${B}' WHERE id = '${G}'`
const fileDayOff = `INSERT INTO public.guard_soundoffs (id, guard_id, type, detachment_id) VALUES ('${SO}', '${G}', 'day_off', NULL)`
const race = { s1: `BEGIN; ${asService} ${tryDo('s1', reassign)} ${WAIT_BLOCKED} COMMIT;`,
  s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', fileDayOff)}` }
const outcome = (session) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = 'ok'`, `race: ${session} must be ok`)

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'R1-B4 RACE: a no-post Day-Off is filed while the guard\'s home store is being moved A -> B (uncommitted) -> stamped B (the lookup waits and reads the current row)',
      race,
      check: `${asPostgres} ${outcome('s1')} ${outcome('s2')}
        ${assert(`(SELECT store_id FROM public.guard_soundoffs WHERE id = '${SO}') = '${B}'`, 'R1-B4: the Day-Off must be stamped with the NEW home store B')}`,
      expect: 'pass',
    },
    {
      name: 'R1-B4 RACE CONTROL (plain read, no FOR SHARE): the same interleaving stamps the OLD store A, so the race above really happened',
      payload: plainRead,
      race,
      check: `${asPostgres} ${outcome('s1')} ${outcome('s2')}
        ${assert(`(SELECT store_id FROM public.guard_soundoffs WHERE id = '${SO}') = '${A}'`, 'control R1-B4: a plain read must stamp the old store A (the race did not happen)')}`,
      expect: 'pass',
    },
  ],
}
