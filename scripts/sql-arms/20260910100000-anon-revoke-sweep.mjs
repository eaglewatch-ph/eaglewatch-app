// Arms for supabase/migrations/20260910100000_revoke_anon_grants_on_deny_all_tables.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260910100000-anon-revoke-sweep.mjs
//
// WHY THIS MIGRATION NEEDS ARMS MORE THAN MOST. It is the first one in this
// workstream that genuinely changes production — 176 live tables — and the
// failure it could cause (42501 on a read the app depends on) surfaces in the
// browser, not in CI. `migration-replay.yml` exercises exactly ONE starting
// state, from zero, where the pre-2026-09-07 default ACL granted every one of
// these on the way past. It cannot express "and it is still correct on a
// born-closed stack", "and the REVOKE actually removed something", or "and each
// postcondition still FAILS when the thing it watches is broken".
//
// 🔑 THE FIXTURE IS DERIVED FROM THE MIGRATION, not retyped. The table list is
// parsed out of the REVOKE statement, so the world these arms build is exactly
// the world the payload names — a name that drifts in one place drifts in both,
// and the arms keep testing the real thing rather than a stale copy. What that
// deliberately does NOT prove is that the 176 are the right 176; that is settled
// by three independent derivations agreeing (production, a from-zero replay, and
// the baseline file this PR deletes), which is recorded in the migration header.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join(
  'supabase', 'migrations',
  '20260910100000_revoke_anon_grants_on_deny_all_tables.sql',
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

/** The 176, read back out of the statement under test. */
const TABLES = payload
  .split('\n')
  .map((l) => /^\s*public\.([a-z_][a-z0-9_]*),?\s*$/.exec(l))
  .filter(Boolean)
  .map((mm) => mm[1])
if (TABLES.length !== 176) {
  throw new Error(`parsed ${TABLES.length} tables out of the REVOKE statement, expected 176`)
}

const SEQ = 'biometric_scans_id_seq'
/** A table NOT in the sweep list, used to drive the class-wide residue arm. */
const FORGOTTEN = 'zz_forgotten_table'

/**
 * The world BEFORE the migration. Every table exists, has RLS on, has a
 * permissive policy naming `authenticated` ONLY (which is what puts it in the
 * deny-all/anon class in the first place), and is granted to `authenticated`
 * and `service_role` — the two roles the postcondition asserts in the positive
 * direction. Deliberately WITHOUT the anon residue: each arm adds the starting
 * state it means to test. Roles are cluster-wide and created by the harness, so
 * no CREATE ROLE here.
 */
const fixture = [
  ...TABLES.map((t) => `
CREATE TABLE public.${t} (id int);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;
CREATE POLICY ${t}_auth ON public.${t} FOR SELECT TO authenticated USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.${t} TO authenticated;
GRANT ALL ON public.${t} TO service_role;`),
  // The deliberate exception, in the state 20260909000000 left it: USAGE and
  // SELECT to `authenticated`, no setval, nothing for anon.
  `
CREATE SEQUENCE public.${SEQ};
GRANT USAGE, SELECT ON SEQUENCE public.${SEQ} TO authenticated;
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.${SEQ} TO service_role;`,
].join('\n')

/** PROD / from-zero-replay: the full pre-2026-09-07 public-schema default ACL. */
const RESIDUE = `GRANT ALL ON public.${TABLES.join(', public.')} TO anon;`

/** A `check` whose sweep list is one entry short, to drive the size arm. */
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
    // invented to make the arms pass: before the payload runs, anon must really
    // hold the full bundle, and the table must really be deny-all for anon.
    // replay-ok: this file is a verify-sql-arms SPEC, not a migration generator.
    // The DO block below is an arm payload that runs only inside the harness's
    // throwaway postgres:17-alpine container, is never emitted into
    // supabase/migrations/, and is never replayed by `db reset`. Its
    // unconditional RAISE is the point — the harness asserts on the error text.
    {
      name: 'FIXTURE FAITHFULNESS the anon residue and the deny-all shape are really present pre-migration',
      setup: RESIDUE,
      payload: `DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM pg_class c, aclexplode(c.relacl) acl
  WHERE c.oid = 'public.clients'::regclass AND acl.grantee = 'anon'::regrole;
  IF n < 7 THEN RAISE EXCEPTION 'fixture unfaithful: anon holds only % privileges on clients, not the full bundle', n; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.clients'::regclass)
  THEN RAISE EXCEPTION 'fixture unfaithful: RLS is off, so this is the rls-off class, not deny-all'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.clients'::regclass AND p.polpermissive
      AND EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE'))
  ) THEN RAISE EXCEPTION 'fixture unfaithful: a policy admits anon, so this table is not deny-all for anon'; END IF;
  RAISE EXCEPTION 'fixture is faithful';
END $$;`,
      check: '',
      expectError: 'fixture is faithful',
    },

    // ------------------------------------------------- what a REVOKE reaches
    // Two measured facts the header states, each with its own arm, because both
    // were guesses until they were run.
    {
      name: 'MEASURED a pre-existing anon COLUMN grant is cleared by the table-level REVOKE',
      // `REVOKE ALL PRIVILEGES ON TABLE t FROM anon` does clear anon's own
      // column-level ACLs. If a future Postgres stops doing that, this arm goes
      // red here rather than leaving a column grant live on production.
      setup: `${RESIDUE}\nGRANT SELECT (id) ON public.clients TO anon;`,
      expect: 'pass',
    },
    {
      name: 'MEASURED a grant to PUBLIC is NOT cleared by `... FROM anon`, and is caught',
      // PUBLIC reaches anon, and a REVOKE naming anon leaves it standing. This
      // is the one shape that would let the sweep look complete and not be, so
      // it is a `setup` (the migration must fail to remove it) rather than an
      // `inject` (sabotage after the fact).
      setup: `${RESIDUE}\nGRANT SELECT ON public.clients TO PUBLIC;`,
      expectError: 'anon STILL holds privileges on: clients',
    },

    // ------------------------------------------------------------- controls
    // Each sabotages something the migration itself sets, so all of them use
    // `inject` (after the DDL, before the postcondition) — sabotage in `setup`
    // is silently repaired by the migration and the arm reads as a toothless
    // pass rather than a control.
    {
      name: 'CONTROL a surviving TRUNCATE-only anon grant is caught (RLS does not gate TRUNCATE)',
      setup: RESIDUE,
      inject: 'GRANT TRUNCATE ON public.clients TO anon;',
      expectError: 'anon STILL holds privileges on: clients',
    },
    {
      name: 'CONTROL a surviving anon COLUMN grant is caught (attacl, not just relacl)',
      setup: RESIDUE,
      inject: 'GRANT SELECT (id) ON public.holidays TO anon;',
      expectError: 'anon STILL holds privileges on: holidays',
    },
    {
      name: 'CONTROL 🚨 authenticated losing SELECT is caught — the outage this file could cause',
      setup: RESIDUE,
      inject: 'REVOKE ALL ON public.dtr_entries FROM authenticated;',
      expectError: 'authenticated LOST SELECT on: dtr_entries',
    },
    {
      name: 'CONTROL service_role losing SELECT is caught',
      setup: RESIDUE,
      inject: 'REVOKE ALL ON public.holidays FROM service_role;',
      expectError: 'service_role LOST SELECT on: holidays',
    },
    {
      name: 'CONTROL a table losing RLS is caught (that is the strictly worse rls-off shape)',
      setup: RESIDUE,
      inject: 'ALTER TABLE public.stores DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: stores',
    },
    {
      name: 'CONTROL 🚨 a policy that ADMITS anon is caught — the licence, re-derived at apply time',
      // The whole safety argument is "RLS admits anon no rows here". If that has
      // stopped being true for any of the 176 between the audit and the apply,
      // this file would be taking a read someone meant to work.
      setup: RESIDUE,
      inject: 'CREATE POLICY zz_anon ON public.holidays FOR SELECT TO anon USING (true);',
      expectError: 'a PERMISSIVE policy admits anon on: holidays',
    },
    {
      name: 'CONTROL a PUBLIC-role policy also counts as admitting anon',
      // A policy written with no TO clause is TO PUBLIC, which reaches anon —
      // the eight tables the invariant excuses today are exactly this shape, and
      // a matcher that only looked for the literal role `anon` would miss them.
      setup: RESIDUE,
      inject: 'CREATE POLICY zz_public ON public.stores FOR SELECT USING (true);',
      expectError: 'a PERMISSIVE policy admits anon on: stores',
    },
    {
      name: 'CONTROL 🔑 a deny-all/anon table the list FORGOT is caught class-wide',
      // Everything else judges the 176 names in the file. This is the arm that
      // judges the DATABASE, and it is what makes `verify:relation-grants`
      // reporting zero afterwards a fact rather than a tautology.
      setup: `${RESIDUE}
CREATE TABLE public.${FORGOTTEN} (id int);
ALTER TABLE public.${FORGOTTEN} ENABLE ROW LEVEL SECURITY;
CREATE POLICY ${FORGOTTEN}_auth ON public.${FORGOTTEN} FOR SELECT TO authenticated USING (true);
GRANT ALL ON public.${FORGOTTEN} TO anon;`,
      expectError: `the deny-all/anon class is not empty afterwards — still granted: ${FORGOTTEN}`,
    },
    {
      name: 'CONTROL a table named in the list but absent from the database is caught',
      // The REVOKE statement and the `swept` array are two copies of one list.
      // A name that exists in the array and not in the database is the direction
      // that matters, and this is the arm that reports it rather than skipping.
      setup: RESIDUE,
      inject: 'DROP TABLE public.website_leads_trash CASCADE;',
      expectError: 'named in the sweep list but not a relation in public: website_leads_trash',
    },
    {
      name: 'CONTROL a shortened sweep list is caught by the size pin',
      // Drives the arm no sabotage of the DATABASE can reach: an edit that drops
      // a name from the array would silently assert less and still report clean.
      setup: RESIDUE,
      check: checkWithShortList,
      expectError: 'the sweep list holds 175 entries, not the 176',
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
      name: 'CONTROL anon gaining a sequence grant is caught (RLS cannot gate a sequence)',
      setup: RESIDUE,
      inject: `GRANT USAGE ON SEQUENCE public.${SEQ} TO anon;`,
      expectError: `anon holds privileges on public sequence(s): ${SEQ}`,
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
        GRANT SELECT ON public.clients TO anon;
        REVOKE ALL ON public.holidays FROM service_role;
        REVOKE ALL ON public.dtr_entries FROM authenticated;
        ALTER TABLE public.stores DISABLE ROW LEVEL SECURITY;`,
      // anon-still-granted, service_role lost, authenticated lost, RLS off, and
      // the class-wide residue arm firing on `clients` — five, in one exception.
      expectError: '5 postcondition(s) failed',
    },
  ],
}
