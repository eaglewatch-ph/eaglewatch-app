// scripts/sql-arms/20270105110400-guard-soundoff-store-from-post.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW item 8 (R3-B2): the CROSS-SESSION proof for supabase/migrations/20270105110400_guard_soundoff_store_from_post.sql. The one-session proofs (every stamp case) are
// supabase/tests/guard_soundoff_locked_writes.test.sql; this holds what one session cannot show: a lock wait that ends with the post's store set changed.
// THE WORLD is a mini-schema: public.stores (id, detachment_id, status) and public.guard_soundoffs (id, detachment_id, store_id); the payload is the migration's mark function,
// stamp function and the two triggers (cut by markers).
//   R3-B2  post P has one ACTIVE store A. s1 moves A out of P and active store B into P and has not committed; s2 inserts a sound-off at P: its first lock pass waits on A, s1
//          commits, A no longer matches and B was never in the first look. The repeated pass finds B: the sound-off is stamped B, not null.
//   CONTROL (the repeat removed, one pass only): the same interleaving stamps null (the race really happened and the old code lost it).
// Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
import { slice, id, asService, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270105110400_guard_soundoff_store_from_post.sql'
const PAYLOAD = slice(MIG, '-- 1. The mark', 'for each row execute function public.guard_soundoffs_store_from_post();')

const ONE_PASS = /exit when v_try >= 3\s+or not exists/
if (!ONE_PASS.test(PAYLOAD)) throw new Error('control: the repeat condition is not in the payload')
const onePass = PAYLOAD.replace(ONE_PASS, 'exit when true or not exists')

const P = id(501), OTHER = id(502), A = id(601), B = id(602), SO = id(901)

const fixture = `
CREATE TABLE public.stores (id uuid PRIMARY KEY, detachment_id uuid, status text NOT NULL DEFAULT 'active');
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY, detachment_id uuid, store_id uuid);
CREATE TABLE public.race_results (session text, outcome text);
INSERT INTO public.stores VALUES ('${A}', '${P}', 'active'), ('${B}', '${OTHER}', 'active');
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`

// s2 starts once s1 has written and is waiting (its pg_sleep): s1's rows are then locked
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
const swap = `UPDATE public.stores SET detachment_id = '${OTHER}' WHERE id = '${A}'; UPDATE public.stores SET detachment_id = '${P}' WHERE id = '${B}';`
const insertAtP = `INSERT INTO public.guard_soundoffs (id, detachment_id, store_id) VALUES ('${SO}', '${P}', '${A}')`
const race = { s1: `BEGIN; ${asService} ${swap} ${tryDo('s1', 'PERFORM 1')} ${WAIT_BLOCKED} COMMIT;`,
  s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', insertAtP)}` }
const outcome = (session) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = 'ok'`, `race: ${session} must be ok`)

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'R3-B2 RACE: one commit moves store A out of the post and store B into it while a sound-off is filed at the post -> stamped B (the repeated pass finds B), not null',
      race,
      check: `${asPostgres} ${outcome('s1')} ${outcome('s2')}
        ${assert(`(SELECT store_id FROM public.guard_soundoffs WHERE id = '${SO}') = '${B}'`, 'R3-B2: the sound-off must be stamped with store B')}`,
      expect: 'pass',
    },
    {
      name: 'R3-B2 RACE CONTROL (one pass only): the same interleaving stamps null, so the race above really happened',
      payload: onePass,
      race,
      check: `${asPostgres} ${outcome('s1')} ${outcome('s2')}
        ${assert(`(SELECT store_id IS NULL FROM public.guard_soundoffs WHERE id = '${SO}')`, 'control R3-B2: one pass must stamp null (the race did not happen)')}`,
      expect: 'pass',
    },
  ],
}
