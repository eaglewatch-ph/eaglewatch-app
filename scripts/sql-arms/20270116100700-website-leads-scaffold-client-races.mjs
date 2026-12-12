// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Race arms for the website_leads_scaffold_client RPC (migration 20270116100700, PR #2907 round 6):
//   R6-B3  two leads of ONE company, scaffolded by two sessions at once, must end with ONE client (advisory lock on the normalized company name);
//   R6-B2  a Website Leads edit-right revocation that commits while the RPC waits must make the RPC refuse with 42501
//          (the RPC takes the shared advisory key K, then locks its own profile row FOR SHARE: a restriction write takes K exclusively by statement trigger, a profile write is waited on through the row lock);
//   R7-B1  the same when the caller is GIVEN the restricted classification by a profile UPDATE while the restriction write is still pending (K does not depend on who holds the classification);
//   R9-S1  the RPC refuses (23514) when called from a REPEATABLE READ transaction whose snapshot predates a committed restriction: the waits cannot refresh that snapshot, so the guard is the only gate;
//   R8-B2  a profile writer takes NO K: a reclassify-style transaction (profile row FOR UPDATE, then a roles update) racing a plain status update of the same profile must not deadlock (40P01).
// Every race has a CONTROL with the lock removed that shows the failure the lock prevents. The pgTAP file supabase/tests/rls_clients_edit_right.test.sql holds the single-session proofs.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20270116100700_website_leads_scaffold_client_rpc.sql', 'utf8')

const strip = (re, why) => {
  const out = payload.replace(re, `-- ${why}: removed for the control arm`)
  if (out === payload) throw new Error(`control payload: ${why} not found — the CONTROL would be vacuous`)
  return out
}
const noCompanyLock = strip(/PERFORM pg_advisory_xact_lock\(hashtextextended\('website_leads_scaffold_client:'[^;]*;/, 'company advisory lock')
const noKeyShare = strip(/PERFORM pg_advisory_xact_lock_shared\([^;]*\);/, 'edit-right shared key')
// the caller's own profile row lock: the `FOR SHARE;` closing the profile SELECT, replaced by a bare `;`
// the READ COMMITTED guard (R8-B1): the whole `IF current_setting('transaction_isolation') ... END IF;` block
const noIsolationGuard = payload.replace(/IF current_setting\('transaction_isolation'\)[\s\S]*?END IF;/, '-- isolation guard: removed for the control arm')
if (noIsolationGuard === payload) throw new Error('control payload: READ COMMITTED guard not found — the CONTROL would be vacuous')
const noRowShare = payload.replace(/\n\s*FOR SHARE;/, ';')
if (noRowShare === payload) throw new Error('control payload: profile row FOR SHARE not found — the CONTROL would be vacuous')

const U = '00000000-0000-4000-8000-0000000000a1'
const I1 = '00000000-0000-4000-8000-0000000000b1'
const I2 = '00000000-0000-4000-8000-0000000000b2'

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = ''
  AS $$ SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false) $$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL DEFAULT '{}', admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all',
  PRIMARY KEY (classification, section_key, restricted_action));
CREATE TABLE public.website_inquiries (id uuid PRIMARY KEY, company text, status text NOT NULL, meta jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL);
CREATE TABLE public.race_results (session text, outcome text);
INSERT INTO public.profiles VALUES ('${U}', 'active', ARRAY['admin'], ARRAY['deployment']);
INSERT INTO public.website_inquiries VALUES ('${I1}', 'Acme Inc', 'won', '{}'), ('${I2}', 'ACME Co.', 'won', '{}');
`
const asU = `SELECT set_config('request.jwt.claims', '{"sub":"${U}","role":"authenticated"}', false);`
const rpc = (inq, name) => `public.website_leads_scaffold_client('${inq}', NULL, '${name}')`
// IS NOT TRUE, not NOT (...): a NULL condition (a missing row, an unset stamp) must raise too (R7-S1)
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

// A call that records what happened instead of aborting the session: 'ok' or 'err:<SQLSTATE>'.
const recordedCall = (inq, name) => `DO $c$ BEGIN
  PERFORM ${rpc(inq, name)};
  INSERT INTO public.race_results VALUES ('s2', 'ok');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO public.race_results VALUES ('s2', 'err:' || SQLSTATE);
END $c$;`

// A session-level advisory key is s1's "I am past my first statement" marker: it shows in pg_locks at once, whereas s1's own rows are invisible until it commits.
const waitForMarker = (key) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND objsubid = 1 AND classid = 0 AND objid::bigint = ${key}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took its marker lock';
END $g$;`

// s1 stays open until s2 is seen WAITING on s1 (blocked by s1's pid; with advisoryOnly it must be an ungranted advisory lock), otherwise the race did not happen.
const holdUntilS2Blocked = (advisoryOnly) => `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               ${advisoryOnly ? "AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND NOT l.granted)" : ''}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// CONTROL: nothing blocks s2, so s1 stays open until s2 has finished its call.
const holdUntilS2Done = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'control: s2 never finished';
END $w$;`

const M_COMPANY = 424201
const M_RESTRICTION = 424202
const M_PROFILE = 424203
const M_GRANT = 424204
const M_RECLASSIFY = 424205
const M_RR_SNAP = 424206
const M_RR_REVOKED = 424207
const M_RR_DONE = 424208
const finish = `COMMIT; SELECT pg_advisory_unlock_all();`

// ---- R6-B3: two leads of one company
const companyRace = (hold) => ({
  s1: `BEGIN; ${asU} SELECT ${rpc(I1, 'Acme Inc')}; SELECT pg_advisory_lock(${M_COMPANY}); ${hold} ${finish}`,
  s2: `${waitForMarker(M_COMPANY)} ${asU} ${recordedCall(I2, 'ACME Co.')}`,
})
const companyCheck = `DO $t$ DECLARE n int; BEGIN
  SELECT count(*) INTO n FROM public.clients;
  IF n <> 1 THEN RAISE EXCEPTION 'race: expected one client for the company, found %', n; END IF;
END $t$;
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'race: s2 must succeed')}
${assert(`(SELECT meta -> 'client_scaffold' ->> 'client_id' FROM public.website_inquiries WHERE id = '${I2}') = (SELECT id::text FROM public.clients)`, 'race: the second lead must be stamped with the one client')}
${assert(`(SELECT (meta -> 'client_scaffold' ->> 'matched')::boolean FROM public.website_inquiries WHERE id = '${I2}')`, 'race: the second lead must be stamped matched = true')}`

// ---- R6-B2: a revocation commits while the RPC waits
const revocationCheck = `${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'err:42501'`, 'race: expected the RPC refused with 42501 after the revocation committed')}
${assert(`NOT EXISTS (SELECT 1 FROM public.clients)`, 'race: the refused RPC must not leave a client')}
${assert(`(SELECT meta FROM public.website_inquiries WHERE id = '${I1}') = '{}'::jsonb`, 'race: the refused RPC must not stamp the lead')}`
const revocationRace = (revoke, marker, hold) => ({
  s1: `BEGIN; ${revoke} SELECT pg_advisory_lock(${marker}); ${hold} ${finish}`,
  s2: `${waitForMarker(marker)} ${asU} ${recordedCall(I1, 'Acme Inc')}`,
})
const restrictionInsert = `INSERT INTO public.admin_section_restrictions (classification, section_key, restricted_action) VALUES ('deployment', 'website-leads', 'write');`
// the retired R7 profiles statement trigger, put back for the R8-B2 control
const addProfileTrigger = `CREATE TRIGGER trg_profiles_lock_edit_right BEFORE UPDATE OF roles, status, admin_classifications OR DELETE ON public.profiles
  FOR EACH STATEMENT EXECUTE FUNCTION public.website_leads_lock_edit_right();`
// R7-B1: the caller starts with an unrestricted classification and is given 'deployment' (restricted by s1's pending write) by a profile UPDATE of s2's, then calls the RPC
const callerStartsOps = `UPDATE public.profiles SET admin_classifications = ARRAY['ops'] WHERE id = '${U}';`
const grantRace = (hold) => ({
  s1: revocationRace(restrictionInsert, M_GRANT, hold).s1,
  s2: `${waitForMarker(M_GRANT)} UPDATE public.profiles SET admin_classifications = ARRAY['deployment'] WHERE id = '${U}'; ${asU} ${recordedCall(I1, 'Acme Inc')}`,
})
const profileDeactivate = `UPDATE public.profiles SET status = 'inactive' WHERE id = '${U}';`
// R8-B2: s1 = reclassify_employee's order (profile row FOR UPDATE, then a roles update), s2 = a plain status update of the same profile; both record their outcome.
const recordedUpdate = (session, stmt) => `DO $u$ BEGIN
  ${stmt}
  INSERT INTO public.race_results VALUES ('${session}', 'ok');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO public.race_results VALUES ('${session}', 'err:' || SQLSTATE);
END $u$;`
const reclassifyRace = {
  s1: `BEGIN; SELECT id FROM public.profiles WHERE id = '${U}' FOR UPDATE; SELECT pg_advisory_lock(${M_RECLASSIFY}); ${holdUntilS2Blocked(false)}
    ${recordedUpdate('s1', `UPDATE public.profiles SET roles = ARRAY['admin', 'department_manager'] WHERE id = '${U}';`)} ${finish}`,
  s2: `${waitForMarker(M_RECLASSIFY)} ${recordedUpdate('s2', `UPDATE public.profiles SET status = 'active', admin_classifications = ARRAY['ops'] WHERE id = '${U}';`)}`,
}
const reclassifyCheck = `${assert(`(SELECT count(*) FROM public.race_results WHERE outcome = 'ok') = 2`, 'race: a reclassify and a concurrent profile update must both commit, no 40P01 deadlock')}`
// R9-S1: s1 takes its REPEATABLE READ snapshot, s2 commits the restriction, s1 then calls the RPC on its stale snapshot. The markers are session advisory locks (pg_locks is not
// snapshot-bound); s1 outlives its last marker by a second so that s2, which holds M_RR_REVOKED until it sees M_RR_DONE, cannot miss it.
const staleSnapshotRace = {
  s1: `BEGIN ISOLATION LEVEL REPEATABLE READ; ${asU} SELECT count(*) FROM public.admin_section_restrictions; SELECT pg_advisory_lock(${M_RR_SNAP});
    ${waitForMarker(M_RR_REVOKED)}
    ${recordedUpdate('s1', `PERFORM ${rpc(I1, 'Acme Inc')};`)} SELECT pg_advisory_lock(${M_RR_DONE}); SELECT pg_sleep(1); ${finish}`,
  s2: `${waitForMarker(M_RR_SNAP)} ${restrictionInsert} SELECT pg_advisory_lock(${M_RR_REVOKED}); ${waitForMarker(M_RR_DONE)}`,
}
const staleSnapshotCheck = `${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'err:23514'`, 'race: expected the RPC refused with 23514 under REPEATABLE READ')}
${assert(`NOT EXISTS (SELECT 1 FROM public.clients)`, 'race: the refused RPC must not leave a client')}
${assert(`(SELECT meta FROM public.website_inquiries WHERE id = '${I1}') = '{}'::jsonb`, 'race: the refused RPC must not stamp the lead')}`
const blockedByS1 = holdUntilS2Blocked(false)
const doneByS2 = holdUntilS2Done

export default {
  fixture,
  payload,
  arms: [
    { name: 'the RPC runs on the fixture world: one client for a won lead, the lead stamped',
      check: `${asU} SELECT ${rpc(I1, 'Acme Inc')};
        ${assert(`(SELECT count(*) FROM public.clients) = 1`, 'expected one client')}
        ${assert(`(SELECT meta -> 'client_scaffold' ->> 'client_id' FROM public.website_inquiries WHERE id = '${I1}') = (SELECT id::text FROM public.clients)`, 'lead not stamped')}`,
      expect: 'pass' },

    // R6-B3
    { name: 'RACE (R6-B3): two leads of one company at once -> s2 waits on the company advisory lock, then links the first client; one client at the end',
      race: companyRace(holdUntilS2Blocked(true)), check: companyCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R6-B3): without the company advisory lock s2 does not wait and inserts a duplicate client',
      payload: noCompanyLock, race: companyRace(holdUntilS2Done), check: companyCheck,
      expectError: 'race: expected one client for the company, found 2' },

    // R6-B2, restriction writer (trigger path)
    { name: 'RACE (R6-B2): a website-leads write restriction committing while the RPC waits -> the RPC is refused with 42501, nothing written',
      race: revocationRace(restrictionInsert, M_RESTRICTION, blockedByS1), check: revocationCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R6-B2): without the RPC shared key the RPC does not wait and scaffolds for the revoked caller',
      payload: noKeyShare, race: revocationRace(restrictionInsert, M_RESTRICTION, doneByS2), check: revocationCheck,
      expectError: 'race: expected the RPC refused with 42501 after the revocation committed' },
    { name: 'RACE CONTROL (R6-B2): without the restriction trigger the restriction writer takes no lock, the RPC does not wait and scaffolds for the revoked caller',
      inject: 'DROP TRIGGER trg_admin_section_restrictions_lock_edit_right ON public.admin_section_restrictions;',
      race: revocationRace(restrictionInsert, M_RESTRICTION, doneByS2), check: revocationCheck,
      expectError: 'race: expected the RPC refused with 42501 after the revocation committed' },

    // R6-B2, profile writer (the profiles statement trigger)
    { name: 'RACE (R6-B2): the caller being deactivated while the RPC waits (on the profile row lock) -> the RPC is refused with 42501, nothing written',
      race: revocationRace(profileDeactivate, M_PROFILE, blockedByS1), check: revocationCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R6-B2): without the profile row FOR SHARE the RPC reads the old committed profile, does not wait and scaffolds for the deactivated caller',
      payload: noRowShare, race: revocationRace(profileDeactivate, M_PROFILE, doneByS2), check: revocationCheck,
      expectError: 'race: expected the RPC refused with 42501 after the revocation committed' },

    // R7-B1: the caller is given the restricted classification while the restriction write is pending
    { name: 'RACE (R7-B1): a profile UPDATE gives the caller the classification a pending restriction write targets -> the RPC is refused with 42501 once it commits',
      setup: callerStartsOps, race: grantRace(blockedByS1), check: revocationCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R7-B1): without the shared key the grant commits at once, the RPC passes against the uncommitted restriction and scaffolds',
      setup: callerStartsOps, payload: noKeyShare, race: grantRace(doneByS2), check: revocationCheck,
      expectError: 'race: expected the RPC refused with 42501 after the revocation committed' },

    // R9-S1: a REPEATABLE READ snapshot older than a committed restriction
    { name: 'RACE (R9-S1): a REPEATABLE READ caller whose snapshot predates a committed restriction -> the RPC is refused with 23514, nothing written',
      race: staleSnapshotRace, check: staleSnapshotCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R9-S1): without the READ COMMITTED guard the stale snapshot authorises the scaffold',
      payload: noIsolationGuard, race: staleSnapshotRace, check: staleSnapshotCheck,
      expectError: 'race: expected the RPC refused with 23514 under REPEATABLE READ' },

    // R8-B2: profile writers take no K, so they cannot deadlock with a writer that locks the profile row first
    { name: 'RACE (R8-B2): a reclassify (profile row FOR UPDATE, then roles update) and a concurrent status update of the same profile both commit, no 40P01',
      race: reclassifyRace, check: reclassifyCheck, expect: 'pass' },
    { name: 'RACE CONTROL (R8-B2): with a K-taking profiles statement trigger the same two writers deadlock (40P01)',
      inject: addProfileTrigger, race: reclassifyRace, check: reclassifyCheck,
      expectError: 'race: a reclassify and a concurrent profile update must both commit, no 40P01 deadlock' },
  ],
}
