// Arms for supabase/migrations/20260908010000_revoke_anon_on_employees_and_invoker_views.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260908010000-revoke-anon.mjs
//
// The migration's postcondition asserts a different thing about `authenticated`
// for two disjoint sets of views, so it has to hold in TWO worlds that CI can
// only ever show one of:
//   * FROM ZERO — what `migration-replay.yml` builds. The three service-role-
//     only views carry no `authenticated` grant, because 20260531010100 and
//     20260602010000 revoked it.
//   * PROD — where all three carry a leftover `authenticated` grant no
//     migration issued (default-privilege drift).
// The `pre-fix` arm is the fidelity proof: it runs the ORIGINAL postcondition
// against the from-zero fixture and must reproduce CI's exact error string. If
// that arm ever stops matching, the fixture has drifted and every other arm
// below is worth nothing.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join(
  'supabase', 'migrations',
  '20260908010000_revoke_anon_on_employees_and_invoker_views.sql',
)

const VIEWS = [
  'detachment_areas', 'v_admin_inbox', 'v_dtr_noncompliance_incidents',
  'v_dtr_noncompliance_summary', 'v_duty_extensions_deviation',
  'v_employee_effective_status', 'v_employee_name_hygiene',
  'v_guard_experience_days', 'v_guard_request_queue', 'v_manhour_archive',
  'v_misfiled_guards', 'v_notification_center', 'v_overdue_movements',
  'v_rate_limit_hits_recent', 'v_single_post_dtr', 'v_single_post_soundoffs',
  'v_undertime_reports_deviation', 'v_unmanned_post_reviews_deviation',
]
const SVC_ONLY = ['v_manhour_archive', 'v_single_post_dtr', 'v_single_post_soundoffs']

/** The FROM-ZERO world: every view born with the public-schema default grants,
 *  then the three service-role-only ones revoked by their own migrations. */
const fixture = `
CREATE TABLE public.employees (id int);
GRANT ALL ON public.employees TO anon, authenticated, service_role;
${VIEWS.map((v) => `
CREATE VIEW public.${v} WITH (security_invoker = true) AS SELECT 1 AS x;
GRANT ALL ON public.${v} TO anon, authenticated, service_role;`).join('')}
${SVC_ONLY.map((v) => `REVOKE ALL ON public.${v} FROM authenticated;`).join('\n')}
`

/** The migration split in two: the DDL it applies, and the postcondition that
 *  judges the result. Kept apart so a control can inject a defect BETWEEN them —
 *  sabotaging before the DDL would just be undone by the migration's own
 *  REVOKEs and the arm would read as a pass. */
const [payload, check] = (() => {
  const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('REVOKE ALL ON TABLE public.employees FROM anon;'))
  const m = lines.findIndex((l) => l.startsWith('DO $verify$'))
  const b = lines.findIndex((l) => l.startsWith('$verify$;'))
  if (a === -1 || m === -1 || b === -1) throw new Error('anchors not found — did the migration change shape?')
  return [lines.slice(a, m).join('\n'), lines.slice(m, b + 1).join('\n')]
})()

/** The postcondition as it stood BEFORE the fix: `authenticated` on all 18, and
 *  a raise on the first failing arm. Kept verbatim as the fidelity control. */
const prefixCheck = check
  .replace(/^REVOKE SELECT ON public\.v_(manhour_archive|single_post_dtr|single_post_soundoffs) FROM authenticated;$/gm, '')
  .replace(
    /    IF v = ANY \(svc_only\) THEN[\s\S]*?    ELSIF NOT has_table_privilege\('authenticated','public\.'\|\|v,'select'\) THEN\n      lost_auth := lost_auth \|\| ' ' \|\| v;\n    END IF;/,
    `    IF NOT has_table_privilege('authenticated','public.'||v,'select') THEN
      lost_auth := lost_auth || ' ' || v;
    END IF;`,
  )
  .replace(
    /  IF lost_auth <> '' THEN\n    problems := problems \|\| format\('authenticated lost SELECT on:%s — the revoke was too broad', lost_auth\);\n  END IF;/,
    `  IF lost_auth <> '' THEN
    RAISE EXCEPTION 'authenticated lost SELECT on:% — the revoke was too broad', lost_auth;
  END IF;`,
  )

export default {
  fixture,
  payload,
  check,
  arms: [
    // --- fidelity: the fixture must reproduce the real CI failure ------------
    {
      name: 'pre-fix postcondition on the from-zero fixture reproduces CI exactly',
      check: prefixCheck,
      // The pre-fix block asserted authenticated on all 18, so the three
      // REVOKEs the fix added must be absent too — they are in `payload`,
      // which this arm overrides only for the check half, so strip them here.
      payload: payload.replace(/^REVOKE SELECT ON public\.v_\w+ FROM authenticated;$/gm, ''),
      expectError: 'authenticated lost SELECT on: v_manhour_archive v_single_post_dtr v_single_post_soundoffs',
    },

    // --- the two worlds the fixed block must both satisfy --------------------
    { name: 'passes from zero', expect: 'pass' },
    {
      name: 'passes on the prod ACL state (the 3 carry the drifted grant)',
      setup: `GRANT SELECT ON ${SVC_ONLY.map((v) => `public.${v}`).join(', ')} TO authenticated;`,
      expect: 'pass',
    },

    // --- every control must still FAIL when broken ---------------------------
    {
      name: 'CONTROL a non-excluded view losing authenticated is caught',
      setup: 'REVOKE ALL ON public.v_admin_inbox FROM authenticated;',
      expectError: 'authenticated lost SELECT on: v_admin_inbox',
    },
    {
      name: 'CONTROL anon keeping a view grant is caught',
      // inject, not setup: the migration REVOKEs anon on all 18, so a grant
      // made beforehand is undone and the arm would silently pass.
      inject: 'GRANT SELECT ON public.v_guard_request_queue TO anon;',
      expectError: 'anon still holds SELECT on: v_guard_request_queue',
    },
    {
      name: 'CONTROL anon keeping a grant on employees is caught',
      inject: 'GRANT SELECT ON public.employees TO anon;',
      expectError: 'anon still holds privileges on public.employees',
    },
    {
      name: 'CONTROL service_role losing a view is caught',
      setup: 'REVOKE ALL ON public.v_manhour_archive FROM service_role;',
      expectError: 'service_role lost SELECT on: v_manhour_archive',
    },
    {
      name: 'CONTROL a view losing security_invoker is caught',
      setup: 'ALTER VIEW public.v_misfiled_guards RESET (security_invoker);',
      expectError: 'these views are NOT security_invoker',
    },
    {
      name: 'CONTROL a missing authenticated REVOKE is caught (not just SELECT — any privilege)',
      // INSERT only: a SELECT-only assertion would pass here and the block
      // would claim the view is service-role-only while it is not.
      inject: 'GRANT INSERT ON public.v_manhour_archive TO authenticated;',
      expectError: 'authenticated still holds privileges on service-role-only views: v_manhour_archive',
    },

    // --- the accumulator: ONE run must report ALL the problems ---------------
    {
      name: 'ACCUMULATOR three independent defects are all named in one failure',
      inject: `
        GRANT SELECT ON public.v_guard_request_queue TO anon;
        REVOKE ALL ON public.v_admin_inbox FROM authenticated;
        ALTER VIEW public.v_misfiled_guards RESET (security_invoker);`,
      expectError: '3 postcondition(s) failed',
    },
  ],
}
