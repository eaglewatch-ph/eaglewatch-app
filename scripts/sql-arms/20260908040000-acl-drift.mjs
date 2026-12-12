// Arms for supabase/migrations/20260908040000_revoke_anon_authenticated_acl_drift_on_four_tables.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260908040000-acl-drift.mjs
//
// Same two-worlds problem as 20260908010000: from zero these four tables are
// already closed (their own migrations revoke anon+authenticated), so the
// REVOKE here is a no-op and `migration-replay.yml` can only ever exercise the
// no-op path. Production is the world where the statement actually does
// something, and CI never sees it. The `prod-drift` arm is that world.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join(
  'supabase', 'migrations',
  '20260908040000_revoke_anon_authenticated_acl_drift_on_four_tables.sql',
)
const TABLES = [
  'arrival_discipline_escalation_dates', 'arrival_discipline_escalations',
  'rate_limit_buckets', 'single_post_recon_escalations',
]

/** FROM ZERO: each table created, RLS on, no policies, service_role only. */
const fixture = TABLES.map((t) => `
CREATE TABLE public.${t} (id int);
ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.${t} TO service_role;`).join('\n')

const [payload, check] = (() => {
  const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('REVOKE ALL ON TABLE'))
  const m = lines.findIndex((l) => l.startsWith('DO $verify$'))
  const b = lines.findIndex((l) => l.startsWith('$verify$;'))
  if (a === -1 || m === -1 || b === -1) throw new Error('anchors not found — did the migration change shape?')
  return [lines.slice(a, m).join('\n'), lines.slice(m, b + 1).join('\n')]
})()

/** The full pre-2026-09-07 public-schema default, i.e. what prod actually has. */
const PROD_DRIFT = TABLES.map((t) => `GRANT ALL ON public.${t} TO anon, authenticated;`).join('\n')

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'passes from zero (the REVOKE is a no-op there)', expect: 'pass' },
    {
      name: 'passes on the prod ACL state — and the REVOKE actually does the work',
      setup: PROD_DRIFT,
      expect: 'pass',
    },

    // Without this the arm above proves nothing: if the REVOKE silently failed
    // to reach these tables, the postcondition must say so.
    {
      name: 'CONTROL the drift is caught when a grant survives the revoke',
      inject: 'GRANT SELECT ON public.rate_limit_buckets TO anon;',
      expectError: 'anon/authenticated still hold privileges on: rate_limit_buckets',
    },
    {
      name: 'CONTROL a surviving TRUNCATE-only grant is caught (RLS does not gate TRUNCATE)',
      inject: 'GRANT TRUNCATE ON public.arrival_discipline_escalations TO authenticated;',
      expectError: 'anon/authenticated still hold privileges on: arrival_discipline_escalations',
    },
    {
      name: 'CONTROL service_role losing SELECT is caught',
      inject: 'REVOKE ALL ON public.single_post_recon_escalations FROM service_role;',
      expectError: 'service_role lost SELECT on: single_post_recon_escalations',
    },
    {
      name: 'CONTROL a table losing RLS is caught',
      inject: 'ALTER TABLE public.rate_limit_buckets DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: rate_limit_buckets',
    },
    {
      name: 'ACCUMULATOR all three categories are reported in one failure',
      inject: `
        GRANT SELECT ON public.rate_limit_buckets TO anon;
        REVOKE ALL ON public.single_post_recon_escalations FROM service_role;
        ALTER TABLE public.arrival_discipline_escalations DISABLE ROW LEVEL SECURITY;`,
      expectError: '3 postcondition(s) failed',
    },
  ],
}
