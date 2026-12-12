// Arms for supabase/migrations/20260910200000_revoke_anon_grants_on_public_policy_tables.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260910200000-anon-public-policy-tables.mjs
//
// WHY THIS MIGRATION NEEDS ARMS. It changes production — eight live tables,
// two of which (`ias_records`, `guard_movement_reports`) are load-bearing for
// discipline and deployment — and the failure it could cause is a 42501 in a
// browser, not a red test. `migration-replay.yml` exercises exactly ONE starting
// state: from zero, where the pre-2026-09-07 default ACL granted all eight on
// the way past. It cannot express "and it is still correct on a born-closed
// stack", "and the REVOKE actually removed something", or "and each
// postcondition still FAILS when the thing it watches is broken".
//
// 🔑 THE FIXTURE IS DERIVED FROM THE MIGRATION, not retyped. The table list is
// parsed out of the REVOKE statement, so the world these arms build is exactly
// the world the payload names — a name that drifts in one place drifts in both.
// The POLICIES, by contrast, are transcribed from production's catalog on
// 2026-09-10, because arm (6) of the postcondition judges their predicates and
// a fixture that invented them would be testing nothing. That the `prod state`
// arm passes at all is therefore also a check on that transcription.
//
// What the derivation deliberately does NOT prove is that the eight are the
// right eight; that is settled by two independent derivations agreeing name for
// name (production's live catalog and a from-zero `supabase db reset`, both
// 2026-09-10, each reporting these eight and nothing else anon-granted anywhere
// in `public`), recorded in the migration header.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join(
  'supabase', 'migrations',
  '20260910200000_revoke_anon_grants_on_public_policy_tables.sql',
)

const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
const a = lines.findIndex((l) => l.startsWith('REVOKE ALL PRIVILEGES ON TABLE'))
const m = lines.findIndex((l) => l.startsWith('DO $verify$'))
const b = lines.findIndex((l, i) => i >= m && l.startsWith('$verify$;'))
if (a === -1 || m === -1 || b === -1) {
  throw new Error('anchors not found — did the migration change shape?')
}
const payload = lines.slice(a, m).join('\n')
const check = lines.slice(m, b + 1).join('\n')

/** The eight, read back out of the statement under test. */
const TABLES = payload
  .split('\n')
  .map((l) => /^\s*public\.([a-z_][a-z0-9_]*),?\s*$/.exec(l))
  .filter(Boolean)
  .map((mm) => mm[1])
if (TABLES.length !== 8) {
  throw new Error(`parsed ${TABLES.length} tables out of the REVOKE statement, expected 8`)
}

const SEQ = 'biometric_scans_id_seq'
/** A table NOT in the sweep list, used to drive the class-wide residue arm. */
const FORGOTTEN = 'zz_forgotten_table'

/** An admin-by-identity predicate in production's own shape. */
const ADMIN = `(EXISTS (SELECT 1 FROM public.profiles
    WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)))`

/**
 * The world BEFORE the migration.
 *
 * The eight tables with RLS on and — this is the whole point of the class —
 * at least one PERMISSIVE policy written with NO `TO` clause, i.e. `TO PUBLIC`,
 * so `anon` IS named by a policy and `verify:relation-grants` is satisfied by
 * construction. Predicates are production's: auth.uid()-based, is_active_user()-
 * based, or the literal `false`. `authenticated` and `service_role` are granted,
 * because those are the two roles the postcondition asserts in the positive
 * direction. Deliberately WITHOUT the anon residue: each arm adds the starting
 * state it means to test. Roles are cluster-wide and created by the harness, so
 * no CREATE ROLE here.
 */
const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text);

CREATE FUNCTION public.is_active_user() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active');
$$;

${TABLES.map((t) => `
CREATE TABLE public.${t} (id int, submitted_by uuid);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.${t} TO authenticated;
GRANT ALL ON public.${t} TO service_role;`).join('\n')}

-- The PUBLIC-role policies, in production's shapes. One per table is enough to
-- put it in this class; ias_records gets the USING false spelling and
-- employee_offenses the is_active_user() one, because arm (6) treats all three
-- justifications separately and each needs a live example.
CREATE POLICY admin_select ON public.detachment_shift_audit
  FOR SELECT USING ${ADMIN};
CREATE POLICY sa_or_admin_select ON public.detachment_shift_change_requests
  FOR SELECT USING ((submitted_by = (SELECT auth.uid())) OR ${ADMIN});
CREATE POLICY employee_offenses_write ON public.employee_offenses
  FOR ALL USING (is_active_user() AND ${ADMIN}) WITH CHECK (is_active_user() AND ${ADMIN});
CREATE POLICY "gmv: admin delete" ON public.guard_movement_reports
  FOR DELETE USING ${ADMIN};
CREATE POLICY ias_records_no_delete ON public.ias_records
  FOR DELETE USING (false);
CREATE POLICY "Admins can manage notification settings" ON public.notification_settings
  FOR ALL USING ${ADMIN};
CREATE POLICY "sa_inspections_planet_sports_det: sa insert" ON public.sa_inspections_planet_sports_det
  FOR INSERT WITH CHECK (submitted_by = (SELECT auth.uid()));
CREATE POLICY "sa_inspections_planet_sports_sp: sa insert" ON public.sa_inspections_planet_sports_sp
  FOR INSERT WITH CHECK (submitted_by = (SELECT auth.uid()));

-- The deliberate exception, in the state 20260909000000 left it: USAGE and
-- SELECT to \`authenticated\`, no setval, nothing for anon.
CREATE SEQUENCE public.${SEQ};
GRANT USAGE, SELECT ON SEQUENCE public.${SEQ} TO authenticated;
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.${SEQ} TO service_role;
`

/** PROD / from-zero-replay: the full pre-2026-09-07 public-schema default ACL. */
const RESIDUE = `GRANT ALL ON public.${TABLES.join(', public.')} TO anon;`

/** A `check` whose sweep list is one entry short, to drive the size pin. */
const checkWithShortList = (() => {
  // Drop the LAST element together with its leading comma, so the array is still
  // syntactically valid — a shortened list that no longer parses would fail this
  // arm on a syntax error and prove nothing about the size pin.
  const shortened = check.replace(`, '${TABLES.at(-1)}'`, () => '')
  if (shortened === check) throw new Error('could not shorten the swept array — its formatting changed')
  return shortened
})()

export default {
  fixture,
  payload,
  check,
  arms: [
    // ---------------------------------------------------------------- passes
    {
      name: 'passes on the prod / from-zero ACL state — and the REVOKE does real work',
      setup: RESIDUE,
      expect: 'pass',
    },
    {
      name: 'passes born-closed (no default-ACL residue anywhere) — every REVOKE a no-op',
      // Post-2026-09-07 for new objects, and every Supabase project after
      // 2026-10-30. Replay-from-zero can never build this state, so without this
      // arm "the migration is idempotent" would be an assertion nothing checks.
      expect: 'pass',
    },
    {
      name: 'passes when re-applied on a database it has already swept',
      setup: `${RESIDUE}\nREVOKE ALL PRIVILEGES ON TABLE public.${TABLES.join(', public.')} FROM anon;`,
      expect: 'pass',
    },

    // ---------------------------------------------------------- faithfulness
    // Prove the fixture reproduces the real starting state rather than a world
    // invented to make the arms pass. Two things have to be true at once for
    // this class to exist at all, and if either is false every arm below is
    // worth nothing: anon really holds the full bundle, AND a permissive policy
    // really does name PUBLIC — which is what makes verify:relation-grants
    // structurally unable to report the table.
    // replay-ok: this file is a verify-sql-arms SPEC, not a migration generator.
    // The DO block below is an arm payload that runs only inside the harness's
    // throwaway postgres:17-alpine container, is never emitted into
    // supabase/migrations/, and is never replayed by `db reset`. Its
    // unconditional RAISE is the point — the harness asserts on the error text.
    {
      name: 'FIXTURE FAITHFULNESS the anon residue AND the PUBLIC-policy shape are really present pre-migration',
      setup: RESIDUE,
      payload: `DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM pg_class c, aclexplode(c.relacl) acl
  WHERE c.oid = 'public.ias_records'::regclass AND acl.grantee = 'anon'::regrole;
  IF n < 7 THEN RAISE EXCEPTION 'fixture unfaithful: anon holds only % privileges on ias_records, not the full bundle', n; END IF;
  IF NOT has_table_privilege('anon', 'public.ias_records', 'TRUNCATE')
  THEN RAISE EXCEPTION 'fixture unfaithful: anon does not hold TRUNCATE, which RLS does not gate and which is half the reason this file exists'; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ias_records'::regclass)
  THEN RAISE EXCEPTION 'fixture unfaithful: RLS is off, so this is the rls-off class, not the PUBLIC-policy class'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.ias_records'::regclass AND p.polpermissive
      AND EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr = 0)
  ) THEN RAISE EXCEPTION 'fixture unfaithful: no PERMISSIVE policy names PUBLIC, so verify:relation-grants COULD report this table and it is not in this class'; END IF;
  RAISE EXCEPTION 'fixture is faithful';
END $$;`,
      check: '',
      expectError: 'fixture is faithful',
    },
    {
      name: 'FIXTURE FAITHFULNESS the invariant really cannot report these tables (it is satisfied by construction)',
      // The claim the whole PR rests on, run as the guard's own query shape:
      // the `deny-all-table-granted / anon` arm from
      // scripts/lib/relation-grant-invariant.mjs must return ZERO rows over the
      // fully-granted fixture. If it ever returns one, these tables were
      // reportable all along and belonged in 20260910100000.
      setup: RESIDUE,
      payload: `DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM pg_class c
  JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = 'public' AND c.relkind IN ('r','p') AND c.relrowsecurity
    AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = 0 OR acl.grantee = 'anon'::regrole)
    AND NOT EXISTS (
      SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive
        AND EXISTS (SELECT 1 FROM unnest(p.polroles) pr
                    WHERE CASE WHEN pr = 0 THEN true ELSE pg_has_role('anon'::regrole, pr, 'USAGE') END));
  IF n <> 0 THEN RAISE EXCEPTION 'the invariant reports % of these tables — they are NOT the unreportable class', n; END IF;
  RAISE EXCEPTION 'invariant reports 0 findings over the fully-granted fixture — satisfied by construction, as claimed';
END $$;`,
      check: '',
      expectError: 'satisfied by construction, as claimed',
    },

    // ------------------------------------------------- what a REVOKE reaches
    // Two measured facts the header states, each with its own arm, because both
    // were guesses until they were run (first on 20260910100000, re-run here
    // because this file's REVOKE is a different statement over different tables).
    {
      name: 'MEASURED a pre-existing anon COLUMN grant is cleared by the table-level REVOKE',
      setup: `${RESIDUE}\nGRANT SELECT (id) ON public.ias_records TO anon;`,
      expect: 'pass',
    },
    {
      name: 'MEASURED a grant to PUBLIC is NOT cleared by `... FROM anon`, and is caught',
      // PUBLIC reaches anon, and a REVOKE naming anon leaves it standing. This
      // is the one shape that would let the sweep look complete and not be, so
      // it is a `setup` (the migration must fail to remove it) rather than an
      // `inject` (sabotage after the fact).
      setup: `${RESIDUE}\nGRANT SELECT ON public.ias_records TO PUBLIC;`,
      expectError: 'anon STILL holds privileges on: ias_records',
    },

    // ------------------------------------------------------------- controls
    // Each sabotages something the migration itself sets, so all of them use
    // `inject` (after the DDL, before the postcondition) — sabotage in `setup`
    // is silently repaired by the migration and the arm reads as a toothless
    // pass rather than a control.
    {
      name: 'CONTROL 🚨 a surviving TRUNCATE-only anon grant is caught (RLS does not gate TRUNCATE)',
      // The verb this file actually takes away. RLS consults no policy for
      // TRUNCATE, so the "anon reads zero rows" argument says nothing about it.
      setup: RESIDUE,
      inject: 'GRANT TRUNCATE ON public.guard_movement_reports TO anon;',
      expectError: 'anon STILL holds privileges on: guard_movement_reports',
    },
    {
      name: 'CONTROL a surviving anon COLUMN grant is caught (attacl, not just relacl)',
      setup: RESIDUE,
      inject: 'GRANT SELECT (id) ON public.employee_offenses TO anon;',
      expectError: 'anon STILL holds privileges on: employee_offenses',
    },
    {
      name: 'CONTROL 🚨 authenticated losing SELECT is caught — the outage this file could cause',
      setup: RESIDUE,
      inject: 'REVOKE ALL ON public.ias_records FROM authenticated;',
      expectError: 'authenticated LOST SELECT on: ias_records',
    },
    {
      name: 'CONTROL service_role losing SELECT is caught',
      setup: RESIDUE,
      inject: 'REVOKE ALL ON public.notification_settings FROM service_role;',
      expectError: 'service_role LOST SELECT on: notification_settings',
    },
    {
      name: 'CONTROL a table losing RLS is caught (that is the strictly worse rls-off shape)',
      setup: RESIDUE,
      inject: 'ALTER TABLE public.detachment_shift_audit DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: detachment_shift_audit',
    },
    {
      name: 'CONTROL 🔑 a table with NO anon/PUBLIC policy is caught as belonging in the OTHER file',
      // Membership. If a name in this list is an ordinary deny-all table, then
      // verify:relation-grants CAN report it and it belonged in 20260910100000 —
      // and the eight were assembled from the wrong question.
      setup: RESIDUE,
      inject: 'DROP POLICY ias_records_no_delete ON public.ias_records;',
      expectError: 'no PERMISSIVE policy names anon or PUBLIC on: ias_records',
    },
    {
      name: 'CONTROL 🚨 a PUBLIC policy that could be TRUE for anon is caught — the licence, re-derived',
      // The whole safety argument is "every predicate anon lands on rests on
      // identity". `USING (true)` is the shape that breaks it outright.
      setup: RESIDUE,
      inject: 'CREATE POLICY zz_wide ON public.notification_settings FOR SELECT USING (true);',
      expectError: 'rests on neither auth.uid() nor is_active_user() nor the literal false: notification_settings.zz_wide',
    },
    {
      name: 'CONTROL 🚨 …and so is one that is merely SILENT about identity, not obviously wide',
      // `USING (is_published)` is the realistic version: no auth function
      // anywhere, perfectly reasonable-looking, and true for anon on its own
      // terms. A matcher that only looked for the literal `true` would miss it.
      setup: RESIDUE,
      inject: `ALTER TABLE public.employee_offenses ADD COLUMN is_published boolean DEFAULT true;
               CREATE POLICY zz_published ON public.employee_offenses FOR SELECT USING (is_published);`,
      expectError: 'rests on neither auth.uid() nor is_active_user() nor the literal false: employee_offenses.zz_published',
    },
    {
      name: 'CONTROL a policy naming anon EXPLICITLY is judged too, not only TO PUBLIC ones',
      // pg_has_role, not a literal role-name test: `TO anon` and `TO PUBLIC` are
      // two spellings of the same exposure and arm (6) must walk both.
      setup: RESIDUE,
      inject: 'CREATE POLICY zz_anon ON public.detachment_shift_audit FOR SELECT TO anon USING (true);',
      expectError: 'rests on neither auth.uid() nor is_active_user() nor the literal false: detachment_shift_audit.zz_anon',
    },
    {
      name: 'CONTROL 🔑 an anon grant ANYWHERE in public is caught class-wide — including on a VIEW',
      // Everything else judges the eight names in the file. This is the arm that
      // judges the DATABASE, and it is what makes "anon holds nothing in public"
      // a fact rather than a tautology. A view is the deliberate choice of
      // subject: when this file shipped, views were OUT of
      // verify:relation-grants' scope entirely, so this arm reached a shape no
      // other guard in the repo covered. 🔑 It is no longer alone — the anon zero
      // ratchet (2026-09-11) took the same reading permanently, judging every
      // relkind on every replay, and cites this arm as its precedent. The arm
      // stays: it asserts the state at THIS migration's position in the history,
      // which the guard structurally cannot (a later migration could re-open it).
      setup: `${RESIDUE}
CREATE TABLE public.${FORGOTTEN} (id int);
CREATE VIEW public.zz_forgotten_view AS SELECT id FROM public.${FORGOTTEN};
GRANT SELECT ON public.zz_forgotten_view TO anon;`,
      expectError: 'anon still holds privileges somewhere in public (relkind:name): v:zz_forgotten_view',
    },
    {
      name: 'CONTROL a table named in the list but absent from the database is caught',
      // The REVOKE statement and the `swept` array are two copies of one list.
      // A name that exists in the array and not in the database is the direction
      // that matters, and this is the arm that reports it rather than skipping.
      setup: RESIDUE,
      inject: 'DROP TABLE public.sa_inspections_planet_sports_sp CASCADE;',
      expectError: 'named in the sweep list but not a relation in public: sa_inspections_planet_sports_sp',
    },
    {
      name: 'CONTROL a shortened sweep list is caught by the size pin',
      // Drives the arm no sabotage of the DATABASE can reach: an edit that drops
      // a name from the array would silently assert less and still report clean.
      setup: RESIDUE,
      check: checkWithShortList,
      expectError: 'the sweep list holds 7 entries, not the 8',
    },

    // ------------------------------------------- 🚨 the deliberate exception
    // The failure a "revoke everything from every session role" reading of this
    // file would cause: the CrossChex import dies with 42501 on the next upload.
    {
      name: 'CONTROL 🚨 revoking the load-bearing CrossChex sequence grant is caught',
      setup: RESIDUE,
      inject: `REVOKE ALL ON SEQUENCE public.${SEQ} FROM authenticated;`,
      expectError: 'authenticated LOST USAGE on biometric_scans_id_seq',
    },
    {
      name: 'CONTROL a too-wide re-grant (setval) on the kept sequence is caught',
      setup: RESIDUE,
      inject: `GRANT UPDATE ON SEQUENCE public.${SEQ} TO authenticated;`,
      expectError: 'holds UPDATE (setval) on biometric_scans_id_seq',
    },
    {
      name: 'CONTROL anon gaining a sequence grant is caught by the class-wide arm',
      setup: RESIDUE,
      inject: `GRANT USAGE ON SEQUENCE public.${SEQ} TO anon;`,
      expectError: `anon still holds privileges somewhere in public (relkind:name): S:${SEQ}`,
    },

    // ----------------------------------------------------------- accumulator
    {
      name: 'REGRESSION both biometric_scans_id_seq arms reach the accumulator, not a crash',
      // The two arms above assert a SUBSTRING of the message, and a crash inside
      // the append echoes that same message verbatim (`text[] || 'bare literal'`
      // resolves to anyarray||anyarray and dies with `malformed array literal`).
      // Counting the accumulator is what separates the two: a crash never
      // reaches the RAISE and so can never say "2 postcondition(s) failed".
      setup: RESIDUE,
      inject: `
        REVOKE ALL ON SEQUENCE public.${SEQ} FROM authenticated;
        GRANT UPDATE ON SEQUENCE public.${SEQ} TO authenticated;`,
      expectError: '2 postcondition(s) failed',
    },
    {
      name: 'ACCUMULATOR independent categories are reported in ONE failure, as a worklist',
      setup: RESIDUE,
      inject: `
        GRANT SELECT ON public.ias_records TO anon;
        REVOKE ALL ON public.notification_settings FROM service_role;
        REVOKE ALL ON public.employee_offenses FROM authenticated;
        ALTER TABLE public.detachment_shift_audit DISABLE ROW LEVEL SECURITY;`,
      // anon-still-granted, authenticated lost, service_role lost, RLS off, and
      // the class-wide residue arm firing on ias_records — five, in one exception.
      expectError: '5 postcondition(s) failed',
    },
  ],
}
