// Arms for supabase/migrations/20260909000000_revoke_acl_residue_two_tables_six_sequences.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260909000000-acl-residue.mjs
//
// Unlike 20260908040000, this migration is NOT a no-op from zero: the two tables
// carry an explicit `grant ... to authenticated` from their own migrations, and
// `employees_name_audit_id_seq` is explicitly granted by 20260604180001, so
// migration-replay.yml does exercise real work here. What replay still cannot
// exercise is the OTHER starting state — a stack whose default privileges are
// already born-closed (post-20260907140000 for new objects, and every Supabase
// project after 2026-10-30). The `born-closed` arm below is that world, and it is
// the arm that justifies re-granting biometric_scans_id_seq explicitly instead of
// merely asserting a privilege the default ACL used to supply.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join(
  'supabase', 'migrations',
  '20260909000000_revoke_acl_residue_two_tables_six_sequences.sql',
)

const TABLES = ['training_retro_exemptions', 'training_retro_warnings']
const SEQS_CLOSED = [
  'detachment_supervisor_allowance_audit_id_seq', 'employees_name_audit_id_seq',
  'employees_status_audit_id_seq', 'ias_blotter_seq', 'storage_cleanup_log_id_seq',
]
const SEQ_KEPT = 'biometric_scans_id_seq'
const ALL_SEQS = [...SEQS_CLOSED, SEQ_KEPT]

/** The world BEFORE the migration: objects exist, RLS on, service_role granted.
 *  Deliberately WITHOUT the anon/authenticated residue — each arm adds the
 *  starting state it means to test. Roles are cluster-wide and created by the
 *  harness, so no CREATE ROLE here. */
const fixture = [
  ...TABLES.map((t) => `
CREATE TABLE public.${t} (id int);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.${t} TO service_role;`),
  ...ALL_SEQS.map((s) => `
CREATE SEQUENCE public.${s};
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.${s} TO service_role;`),
].join('\n')

const [payload, check] = (() => {
  const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('REVOKE ALL ON TABLE'))
  const m = lines.findIndex((l) => l.startsWith('DO $verify$'))
  const b = lines.findIndex((l) => l.startsWith('$verify$;'))
  if (a === -1 || m === -1 || b === -1) throw new Error('anchors not found — did the migration change shape?')
  return [lines.slice(a, m).join('\n'), lines.slice(m, b + 1).join('\n')]
})()

/** PROD / from-zero-replay: the full pre-2026-09-07 public-schema default. */
const RESIDUE = [
  `GRANT ALL ON public.${TABLES.join(', public.')} TO anon, authenticated;`,
  `GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.${ALL_SEQS.join(', public.')} TO anon, authenticated;`,
].join('\n')

export default {
  fixture,
  payload,
  check,
  arms: [
    {
      name: 'passes on the prod ACL state — and the REVOKEs actually do the work',
      setup: RESIDUE,
      expect: 'pass',
    },

    // THE ARM THAT DROVE THE DESIGN. Here nothing ever granted the sequences, so
    // an assert-only treatment of biometric_scans_id_seq would fail. It passes
    // only because the migration re-GRANTs explicitly.
    {
      name: 'passes born-closed (no default-ACL residue anywhere) — the re-grant carries it',
      expect: 'pass',
    },

    // FAITHFULNESS. Prove the fixture reproduces the real starting state rather
    // than a world I invented: before the payload runs, the residue must actually
    // be visible on both an anon table grant and an anon sequence grant.
    // replay-ok: this file is a verify-sql-arms SPEC, not a migration generator —
    // the DO block below is an arm payload that runs only inside the harness's
    // throwaway postgres:17-alpine container against the fixture above, is never
    // emitted into supabase/migrations/, and is never replayed by `db reset`. Its
    // unconditional RAISE is the point: the harness asserts on the error text.
    {
      name: 'FIXTURE FAITHFULNESS the residue is really present pre-migration',
      setup: RESIDUE,
      payload: `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                       WHERE c.oid='public.training_retro_exemptions'::regclass AND a.grantee='anon'::regrole)
        THEN RAISE EXCEPTION 'fixture unfaithful: no anon table residue'; END IF;
        IF NOT has_sequence_privilege('anon','public.${SEQ_KEPT}','USAGE')
        THEN RAISE EXCEPTION 'fixture unfaithful: no anon sequence residue'; END IF;
        RAISE EXCEPTION 'fixture is faithful';
      END $$;`,
      check: '',
      expectError: 'fixture is faithful',
    },

    // --- Controls. Each sabotages something the migration itself sets, so all of
    // them must use `inject` (after the DDL, before the postcondition) or the
    // migration silently repairs them and the arm reads as a toothless pass.
    {
      name: 'CONTROL a surviving TRUNCATE-only table grant is caught (RLS does not gate TRUNCATE)',
      setup: RESIDUE,
      inject: 'GRANT TRUNCATE ON public.training_retro_warnings TO authenticated;',
      expectError: 'anon/authenticated still hold privileges on: training_retro_warnings',
    },
    {
      name: 'CONTROL service_role losing table SELECT is caught',
      setup: RESIDUE,
      inject: 'REVOKE ALL ON public.training_retro_exemptions FROM service_role;',
      expectError: 'service_role lost SELECT on: training_retro_exemptions',
    },
    {
      name: 'CONTROL a table losing RLS is caught',
      setup: RESIDUE,
      inject: 'ALTER TABLE public.training_retro_exemptions DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: training_retro_exemptions',
    },
    {
      name: 'CONTROL a surviving grant on a closed sequence is caught',
      setup: RESIDUE,
      inject: `GRANT USAGE ON SEQUENCE public.ias_blotter_seq TO authenticated;`,
      expectError: 'anon/authenticated still hold privileges on sequence(s): ias_blotter_seq',
    },
    {
      name: 'CONTROL anon surviving on the KEPT sequence is caught',
      setup: RESIDUE,
      inject: `GRANT USAGE ON SEQUENCE public.${SEQ_KEPT} TO anon;`,
      expectError: `anon still holds privileges on sequence(s): ${SEQ_KEPT}`,
    },
    {
      name: 'CONTROL service_role losing sequence USAGE is caught',
      setup: RESIDUE,
      inject: `REVOKE ALL ON SEQUENCE public.storage_cleanup_log_id_seq FROM service_role;`,
      expectError: 'service_role lost USAGE on sequence(s): storage_cleanup_log_id_seq',
    },

    // THE LOAD-BEARING ARM, in the negative. This is the failure a future
    // "revoke everything from authenticated" sweep would cause: the CrossChex
    // import dies with 42501. It must be caught here, not in production.
    {
      name: 'CONTROL revoking the load-bearing CrossChex grant is caught',
      setup: RESIDUE,
      inject: `REVOKE ALL ON SEQUENCE public.${SEQ_KEPT} FROM authenticated;`,
      expectError: 'authenticated LOST USAGE on biometric_scans_id_seq',
    },
    {
      name: 'CONTROL a too-wide re-grant (setval) on the kept sequence is caught',
      setup: RESIDUE,
      inject: `GRANT UPDATE ON SEQUENCE public.${SEQ_KEPT} TO authenticated;`,
      expectError: 'still holds UPDATE (setval) on biometric_scans_id_seq',
    },

    // REGRESSION ARM. The two arms above assert a substring of the message, and a
    // crash INSIDE the append echoes that same message verbatim — so on their own
    // they read as passes even when the block dies. (That really happened: the
    // first draft appended a bare literal, `text[] || 'unknown'` resolved to
    // array||array, and both arms "matched" a `malformed array literal` error.)
    // Counting the accumulator is what separates the two: a crash never reaches
    // the RAISE and so can never say "2 postcondition(s) failed".
    {
      name: 'REGRESSION both biometric_scans_id_seq arms reach the accumulator, not a crash',
      setup: RESIDUE,
      inject: `
        REVOKE ALL ON SEQUENCE public.${SEQ_KEPT} FROM authenticated;
        GRANT UPDATE ON SEQUENCE public.${SEQ_KEPT} TO authenticated;`,
      expectError: '2 postcondition(s) failed',
    },

    {
      name: 'ACCUMULATOR independent categories are reported in one failure',
      setup: RESIDUE,
      inject: `
        GRANT SELECT ON public.training_retro_exemptions TO anon;
        REVOKE ALL ON SEQUENCE public.ias_blotter_seq FROM service_role;
        ALTER TABLE public.training_retro_warnings DISABLE ROW LEVEL SECURITY;`,
      expectError: '3 postcondition(s) failed',
    },
  ],
}
