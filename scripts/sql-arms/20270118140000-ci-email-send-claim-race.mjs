// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the Critical Incident one-send-at-a-time claim (#2915, migration 20270118140000_ci_email_send_claim.sql).
// The functional proof (outcomes, lease takeover, token fence, deny cases, grants) is supabase/tests/ci_email_send_claim.test.sql, run as the real
// session roles in ONE session; this spec holds what one session cannot show: TWO admins claiming the same incident at the same moment.
//
// WORLD. A minimal sa_critical_incidents (id, status, deleted_at), stand-ins for auth.uid() and is_admin_tier(), and a results table. The migration under
// test is the REAL file: the three columns, the CHECK, the guard trigger and both functions; its own postcondition runs in the payload.
//
// RACE. s1 (admin A) claims the incident and keeps its transaction open; s2 (admin B, started only once s1 holds a row lock on the incident) claims the
// same row. s1 then waits until it OBSERVES s2 blocked on its transaction (pg_stat_activity wait_event_type = 'Lock', pg_blocking_pids) before it commits;
// nothing is timed by sleeping. When s1 commits, s2's UPDATE re-reads the row, finds the live claim and matches nothing: s2 is told `in_flight`.
// Exactly one session wins and the row carries the winner's token.
// CONTROL: the claim UPDATE without its "no live claim" predicate: s2's re-evaluated UPDATE still matches, both win, the arm's check fails.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270118140000_ci_email_send_claim.sql', 'utf8')
const LEASE_PRED = "       AND (c.email_send_claim IS NULL OR c.email_send_claimed_at < now() - interval '10 minutes')\n"
if (MIG.split(LEASE_PRED).length !== 2) throw new Error('control: the claim UPDATE lease predicate was not found exactly once, the control would be vacuous')
const MIG_NO_LEASE_PRED = MIG.replace(LEASE_PRED, () => '')

const ADMIN_A = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const ADMIN_B = 'a9a9a9a9-0000-4000-8000-0000000000a2'
const INC = 'c9c9c9c9-0000-4000-8000-000000000001'
const REV = 'd9d9d9d9-0000-4000-8000-000000000001'
const asAdmin = (u) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: u, role: 'authenticated' })}', false);`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '')::uuid $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IN ('${ADMIN_A}'::uuid, '${ADMIN_B}'::uuid) $$;
CREATE TABLE public.sa_critical_incidents (id uuid PRIMARY KEY, status text NOT NULL, deleted_at timestamptz, last_emailed_at timestamptz);
-- the two tables the migration's can_edit_reports_sa_section() reads; both admins are super_admins (always allowed to edit)
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[]);
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
INSERT INTO public.profiles (id, status, roles) VALUES ('${ADMIN_A}', 'active', ARRAY['super_admin']), ('${ADMIN_B}', 'active', ARRAY['super_admin']);
CREATE TABLE public.race_results (session text, outcome text, token uuid);
GRANT USAGE ON SCHEMA auth, public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
INSERT INTO public.sa_critical_incidents (id, status) VALUES ('${INC}', 'email_sent');
`

const claim = (s) => `INSERT INTO public.race_results SELECT '${s}', outcome, token FROM public.ci_claim_email_send('${INC}', 'email_sent', NULL);`

// s1: claims and holds; commits only after it OBSERVES s2 blocked on its transaction (a Lock wait, blocked by s1's pid)
const s1 = `${asAdmin(ADMIN_A)}
BEGIN;
${claim('s1')}
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;
COMMIT;`
// s2: starts only once another backend holds a row lock on the incident table (s1 inside its claim)
const s2 = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.sa_critical_incidents'::regclass AND l.granted AND l.mode = 'RowExclusiveLock' AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote the incident';
END $g$;
${asAdmin(ADMIN_B)}
${claim('s2')}`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const check = `
${assert(`(SELECT count(*) FROM public.race_results WHERE outcome = 'won') = 1`, 'exactly one of the two concurrent claims must win')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'won' AND (SELECT outcome FROM public.race_results WHERE session = 's2') = 'in_flight'`, 's1 must win and s2 must be told in_flight')}
${assert(`(SELECT token FROM public.race_results WHERE session = 's2') IS NULL`, 'the loser must get no token')}
${assert(`(SELECT email_send_claim FROM public.sa_critical_incidents WHERE id = '${INC}') = (SELECT token FROM public.race_results WHERE session = 's1')`, 'the row must carry the winner token')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration loads in the minimal world (its postcondition passes) and applying it twice is safe; one claim wins and the row holds its token',
      payload: MIG + '\n' + MIG,
      check: `${asAdmin(ADMIN_A)}
${claim('s1')}
RESET ROLE;
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'won'`, 'smoke: the first claim wins')}
${assert(`(SELECT email_send_claim FROM public.sa_critical_incidents WHERE id = '${INC}') = (SELECT token FROM public.race_results WHERE session = 's1')`, 'smoke: the row holds the token')}`,
      expect: 'pass' },
    { name: 'RACE: two admins claim the same incident together; s2 is seen waiting on s1, then is told in_flight; exactly one wins',
      race: { s1, s2 },
      check,
      expect: 'pass' },
    { name: 'RACE CONTROL: without the "no live claim" predicate s2 wins too (proves the arm bites)',
      payload: MIG_NO_LEASE_PRED,
      race: { s1, s2 },
      check,
      expectError: 'exactly one of the two concurrent claims must win' },
  ],
}
