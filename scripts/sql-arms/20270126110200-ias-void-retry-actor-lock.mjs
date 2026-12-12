// scripts/sql-arms/20270126110200-ias-void-retry-actor-lock.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3273 / PR #3344 R3-B1: the CROSS-SESSION proof for supabase/migrations/20270126110200_ias_void_source_retry.sql. retry_ias_void_source_cleanup tests "may this actor edit Discipline NOW"
// on the actor's profile and then waits for the case lock; without a lock on that profile a deactivation / rights change can commit between the test and the cleanup, and the cleanup
// commits for an editor who no longer holds the right. The function reads the profile FOR SHARE BEFORE the case lock, so a concurrent profile UPDATE is ordered against the call.
// One pgTAP transaction cannot show that (supabase/tests/ias_void_source_retry.test.sql holds the functional allow / deny proofs).
// THE WORLD is a mini-schema (profiles, admin_section_restrictions, the case and the source tables, audit_log); the payload is the LIVE retry body and the LIVE can_edit_admin_section_for, cut verbatim
// out of their migrations. Both controls are the same body with the profile's FOR SHARE removed (the unlocked read R3-B1 reported).
//   DEACTIVATION WAITS    s1 runs the retry and keeps its transaction open; s2 deactivates the editor and is seen BLOCKED on s1; the retry commits first (result 1), then the deactivation lands.
//                         CONTROL (no FOR SHARE): s2 is not blocked, it commits while the retry is still open.
//   RETRY SEES THE CHANGE s1 deactivates the editor and keeps its transaction open; s2 runs the retry and is seen BLOCKED on the profile; after s1 commits the retry is refused 42501, nothing is detached,
//                         no audit row. CONTROL (no FOR SHARE): s2 reads the committed (active) row, is not blocked, and detaches for the editor being deactivated.
// PR #3344 R4-B1: a NEW Discipline write restriction (an INSERT, no row to lock) must be ordered too. The retry takes the shared advisory key K FIRST; the LIVE statement trigger of
// 20270116100700 makes every restriction INSERT / UPDATE take K exclusively. Both controls are the same body with the K line removed.
//   RESTRICTION WAITS     s1 runs the retry (open); s2 inserts the Discipline write restriction and is seen BLOCKED on s1; the retry commits first (result 1), then the restriction lands.
//                         CONTROL (no K): s2 is not blocked, the restriction commits while the retry is still open (the retry is then running on a right it no longer holds).
//   RETRY SEES RESTRICTION s1 inserts the restriction (open); s2 runs the retry and is seen BLOCKED on K; after s1 commits the retry is refused 42501, nothing detached, no audit row.
//                         CONTROL (no K): s2 reads the committed (no restriction yet) rows, is not blocked, and detaches for an editor who is losing the right.
// PR #3344 R5-B1: the waits only refresh the snapshot under READ COMMITTED, so a REPEATABLE READ call is refused (check_violation) BEFORE it takes K and changes nothing; the READ COMMITTED call is the allow arm.
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270126110200_ias_void_source_retry.sql'
const MIG_EDIT = 'supabase/migrations/20270124140100_biometric_audit_in_txn.sql'
const RETRY = slice(MIG, 'create or replace function public.retry_ias_void_source_cleanup(', '$fn$;')
const CAN_EDIT = slice(MIG_EDIT, 'create or replace function public.can_edit_admin_section_for(', '$fn$;')
const MIG_WL = 'supabase/migrations/20270116100700_website_leads_scaffold_client_rpc.sql'
const WL_FN = slice(MIG_WL, 'CREATE OR REPLACE FUNCTION public.website_leads_lock_edit_right()', '$fn$;')
const WL_TRIGGER = slice(MIG_WL, 'CREATE TRIGGER trg_admin_section_restrictions_lock_edit_right', 'EXECUTE FUNCTION')
const KLOCK = "perform pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));"
if (!RETRY.includes(KLOCK)) throw new Error('the shared advisory key K was not found in the retry body (the control would be a silent no-op)')
const NO_K_RETRY = RETRY.replace(KLOCK, () => '-- K removed for the control arm')
const LOCK = "from public.profiles p where p.id = p_actor and p.status = 'active' for share;"
if (!RETRY.includes(LOCK)) throw new Error('the profile FOR SHARE read was not found in the retry body (the control would be a silent no-op)')
const NO_LOCK_RETRY = RETRY.replace(LOCK, () => LOCK.replace(' for share', ''))

const ADM = id(402), CASE = id(701)

const fixture = `
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', admin_classifications text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
${WL_FN}
${WL_TRIGGER}
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $f$;
CREATE TABLE public.ias_records (id uuid PRIMARY KEY, source_type text, parent_movement_id uuid, voided_at timestamptz);
CREATE TABLE public.single_post_recon_escalations (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, ias_id uuid);
CREATE TABLE public.biometric_violations (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, ias_id uuid, status text);
CREATE TABLE public.guard_movement_reports (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, rbtd_ias_record_id uuid);
CREATE TABLE public.audit_log (created_at timestamptz, actor_id uuid, actor_email text, actor_role text, action text, resource_type text, resource_id text, ip text, user_agent text, metadata jsonb);
`
const setup = `
INSERT INTO public.profiles VALUES ('${ADM}', ARRAY['admin'], ARRAY['discipline'], 'active');
INSERT INTO public.ias_records VALUES ('${CASE}', 'single_post_recon', NULL, now());
INSERT INTO public.single_post_recon_escalations (ias_id) VALUES ('${CASE}');
`
const CTX = `'{"actor_email":"synthetic@arms.invalid","actor_role":"admin"}'::jsonb`
const RETRY_CALL = `public.retry_ias_void_source_cleanup('${CASE}', '${ADM}', ${CTX}, NULL)`
// s1 holds its transaction until s2 is seen BLOCKED on it (recorded 'blocked') or has finished ('done')
const WAIT = `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN INSERT INTO public.race_results VALUES ('wait', 'done'); RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN INSERT INTO public.race_results VALUES ('wait', 'blocked'); RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished';
END $w$;`
const S2_GATE = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`

// arm 1: the retry runs first and stays open; the deactivation arrives and has to wait for it
const S1_RETRY = `BEGIN;
  INSERT INTO public.race_results VALUES ('s1', ${RETRY_CALL}::text);
  ${WAIT}
COMMIT;`
const S2_DEACTIVATE = `${S2_GATE}
UPDATE public.profiles SET status = 'inactive' WHERE id = '${ADM}';
INSERT INTO public.race_results VALUES ('s2', 'deactivated');`
// arm 2: the deactivation is in flight; the retry arrives and has to wait for it, then sees it
const S1_DEACTIVATE = `BEGIN;
  UPDATE public.profiles SET status = 'inactive' WHERE id = '${ADM}';
  ${WAIT}
COMMIT;`
const S2_RETRY = `${S2_GATE}
DO $e$ BEGIN
  BEGIN INSERT INTO public.race_results VALUES ('s2', 'ok ' || ${RETRY_CALL});
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('s2', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`

// arm 3: the retry is open; the restriction insert arrives and has to wait for it
const RESTRICTION = `INSERT INTO public.admin_section_restrictions VALUES ('discipline', 'discipline', 'write');`
const S2_RESTRICT = `${S2_GATE}
${RESTRICTION}
INSERT INTO public.race_results VALUES ('s2', 'restricted');`
// arm 4: the restriction insert is in flight; the retry arrives and has to wait for it, then sees it
const S1_RESTRICT = `BEGIN;
  ${RESTRICTION}
  ${WAIT}
COMMIT;`

const res = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`
const linked = `(SELECT count(*) FROM public.single_post_recon_escalations WHERE ias_id = '${CASE}')`
const audits = `(SELECT count(*) FROM public.audit_log)`
const inactive = `(SELECT status = 'inactive' FROM public.profiles WHERE id = '${ADM}')`
const restricted = `(SELECT count(*) FROM public.admin_section_restrictions) = 1`

export default {
  fixture,
  payload: `${CAN_EDIT}\n${RETRY}`,
  arms: [
    {
      name: 'R3-B1 DEACTIVATION WAITS: the retry (open) holds the editor FOR SHARE; the deactivation is seen BLOCKED on it, the retry commits first (1 row, 1 audit row), then the editor is inactive',
      setup, race: { s1: S1_RETRY, s2: S2_DEACTIVATE },
      check: `${assert(`${res('wait')} = 'blocked'`, 'deactivation waits: s2 must have been blocked on the retry (the race must have happened)')}
        ${assert(`${res('s1')} = '1' AND ${res('s2')} = 'deactivated'`, 'deactivation waits: the retry returns 1 and the deactivation then lands')}
        ${assert(`${linked} = 0 AND ${audits} = 1 AND ${inactive}`, 'deactivation waits: the escalation is detached, one audit row, the editor is inactive')}`,
      expect: 'pass',
    },
    {
      name: 'R3-B1 DEACTIVATION WAITS CONTROL (the profile read without FOR SHARE): the deactivation is not blocked, it commits while the retry is still open (the bug)',
      setup, payload: `${CAN_EDIT}\n${NO_LOCK_RETRY}`, race: { s1: S1_RETRY, s2: S2_DEACTIVATE },
      check: assert(`${res('wait')} = 'done' AND ${res('s2')} = 'deactivated'`, 'control: s2 must have finished without waiting for the retry'),
      expect: 'pass',
    },
    {
      name: 'R3-B1 RETRY SEES THE CHANGE: a deactivation in flight; the retry is seen BLOCKED on the editor, then refused 42501 after it commits: nothing detached, no audit row',
      setup, race: { s1: S1_DEACTIVATE, s2: S2_RETRY },
      check: `${assert(`${res('wait')} = 'blocked'`, 'retry sees the change: s2 must have been blocked on the profile (the race must have happened)')}
        ${assert(`${res('s2')} = '42501 ias_void_retry_not_discipline_editor'`, 'retry sees the change: the retry must be refused for the deactivated editor')}
        ${assert(`${linked} = 1 AND ${audits} = 0`, 'retry sees the change: nothing detached, no audit row')}`,
      expect: 'pass',
    },
    {
      name: 'R3-B1 RETRY SEES THE CHANGE CONTROL (the profile read without FOR SHARE): the retry reads the still-active row, is not blocked, and detaches for the editor being deactivated (the bug)',
      setup, payload: `${CAN_EDIT}\n${NO_LOCK_RETRY}`, race: { s1: S1_DEACTIVATE, s2: S2_RETRY },
      check: assert(`${res('wait')} = 'done' AND ${res('s2')} = 'ok 1' AND ${linked} = 0`, 'control: s2 must have detached the source without waiting for the deactivation'),
      expect: 'pass',
    },
    {
      name: 'R4-B1 RESTRICTION WAITS: the retry (open) holds K shared; the new Discipline write restriction is seen BLOCKED on it, the retry commits first (1 row, 1 audit row), then the restriction lands',
      setup, race: { s1: S1_RETRY, s2: S2_RESTRICT },
      check: `${assert(`${res('wait')} = 'blocked'`, 'restriction waits: s2 must have been blocked on the retry (the race must have happened)')}
        ${assert(`${res('s1')} = '1' AND ${res('s2')} = 'restricted'`, 'restriction waits: the retry returns 1 and the restriction then lands')}
        ${assert(`${linked} = 0 AND ${audits} = 1 AND ${restricted}`, 'restriction waits: the escalation is detached, one audit row, the restriction is saved')}`,
      expect: 'pass',
    },
    {
      name: 'R4-B1 RESTRICTION WAITS CONTROL (K removed): the restriction insert is not blocked, it commits while the retry is still open (the bug)',
      setup, payload: `${CAN_EDIT}\n${NO_K_RETRY}`, race: { s1: S1_RETRY, s2: S2_RESTRICT },
      check: assert(`${res('wait')} = 'done' AND ${res('s2')} = 'restricted'`, 'control: s2 must have finished without waiting for the retry'),
      expect: 'pass',
    },
    {
      name: 'R4-B1 RETRY SEES RESTRICTION: a Discipline write restriction in flight; the retry is seen BLOCKED on K, then refused 42501 after it commits: nothing detached, no audit row',
      setup, race: { s1: S1_RESTRICT, s2: S2_RETRY },
      check: `${assert(`${res('wait')} = 'blocked'`, 'retry sees restriction: s2 must have been blocked on K (the race must have happened)')}
        ${assert(`${res('s2')} = '42501 ias_void_retry_not_discipline_editor'`, 'retry sees restriction: the retry must be refused for the now write-restricted editor')}
        ${assert(`${linked} = 1 AND ${audits} = 0 AND ${restricted}`, 'retry sees restriction: nothing detached, no audit row, the restriction is saved')}`,
      expect: 'pass',
    },
    {
      name: 'R4-B1 RETRY SEES RESTRICTION CONTROL (K removed): the retry reads the rows without the restriction, is not blocked, and detaches for an editor who is losing the right (the bug)',
      setup, payload: `${CAN_EDIT}\n${NO_K_RETRY}`, race: { s1: S1_RESTRICT, s2: S2_RETRY },
      check: assert(`${res('wait')} = 'done' AND ${res('s2')} = 'ok 1' AND ${linked} = 0`, 'control: s2 must have detached the source without waiting for the restriction'),
      expect: 'pass',
    },
    {
      name: 'R5-B1 ISOLATION: a REPEATABLE READ call is refused ias_void_retry_needs_read_committed (a stale snapshot would pass the editor check) and detaches nothing, no audit row',
      setup,
      inject: `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM public.profiles;
        DO $x$ BEGIN
          BEGIN INSERT INTO public.race_results VALUES ('rr', 'ok ' || ${RETRY_CALL});
          EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('rr', SQLSTATE || ' ' || SQLERRM); END;
        END $x$;
        COMMIT;`,
      check: `${assert(`${res('rr')} = '23514 ias_void_retry_needs_read_committed'`, 'isolation: the repeatable-read call must be refused with the isolation error')}
        ${assert(`${linked} = 1 AND ${audits} = 0`, 'isolation: nothing detached, no audit row')}`,
      expect: 'pass',
    },
    {
      name: 'R5-B1 ISOLATION CONTROL: the same call in READ COMMITTED passes the guard and detaches (1 row, 1 audit row)',
      setup,
      inject: `BEGIN; INSERT INTO public.race_results VALUES ('rc', 'ok ' || ${RETRY_CALL}); COMMIT;`,
      check: `${assert(`${res('rc')} = 'ok 1'`, 'isolation control: the read-committed call must return 1')}
        ${assert(`${linked} = 0 AND ${audits} = 1`, 'isolation control: detached with one audit row')}`,
      expect: 'pass',
    },
  ],
}
