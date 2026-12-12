// scripts/lib/ai-grammar-read-all-invariant.mjs
//
// The expected, COMPLETE definitions behind public.ai_grammar_viewer_reads_all() (#1650), and the pure
// evaluation of what a catalog read returned. Consumed by scripts/check-ai-grammar-read-all.mjs.
//
// WHY. The helper is a COPY of one arm of each of two SELECT policies:
//   'uir' = the admin-tier arm of "guard_uirs: read scoped"                     (20261201100200; before it, the role-wide supervisor/admin arm)
//   'ci'  = the read-all arm of "sa_critical_incidents: read own or higher"     (20261029100100)
// When a viewer's helper answer is true the TypeScript layer skips the readable-id pre-read and the service-role
// rates/coaching functions return counts and narrative text for EVERY report. If a later migration tightens either
// policy (the admin-tier batches B3-B5 rewrite them), or a RESTRICTIVE policy is added, the helper silently becomes
// wider than RLS and a viewer reads text the policy would hide. A migration-local DO block cannot see a later
// migration, so this is asserted over the composed catalog after a from-zero replay (migration-replay.yml).
//
// WHAT IS PINNED (compared EXACTLY after whitespace normalisation, never by substring):
//   * for each policy: pg_get_expr(polqual), polpermissive, polcmd, polroles, and that it has NO WITH CHECK;
//   * no OTHER policy on either table applies to SELECT (polcmd r or *) unless listed in ALLOWED_OTHER_SELECT;
//   * no RESTRICTIVE policy applies to SELECT (polcmd r or *, i.e. SELECT or ALL) on either table;
//   * the helper's own pg_get_functiondef.
// Any difference fails with "revisit ai_grammar_viewer_reads_all (#1650)": change the helper and the pins TOGETHER,
// proving the new policy's read-all arm still equals the helper (scripts/test_ai_grammar_3d.sql part 6).
//
// The other policies that exist today are all non-SELECT, so ALLOWED_OTHER_SELECT is empty:
//   guard_uirs:            "guard_uirs: guard insert" (INSERT), "guard_uirs: update" (UPDATE)
//   sa_critical_incidents: "sa_critical_incidents: sa insert" (INSERT), "sa_critical_incidents: own or admin update" (UPDATE)
// A new PERMISSIVE SELECT policy can only widen reads, so it never makes the helper's true answer wrong, but it is
// reported too: it is exactly the moment to re-read this file and decide, and an exact allow-list is the only shape
// that cannot go blind.

export const HINT = 'revisit ai_grammar_viewer_reads_all (#1650) and update scripts/lib/ai-grammar-read-all-invariant.mjs in the same PR'

/** Whitespace-normalised, so a reflow of pg_get_expr output between Postgres versions does not matter; any token does. */
export const normalize = (s) => (s ?? '').replace(/\s+/g, ' ').trim()

export const PINNED_POLICIES = [
  {
    table: 'guard_uirs',
    name: 'guard_uirs: read scoped',
    polcmd: 'r',
    polpermissive: true,
    roles: ['authenticated'],
    check: null,
    using: 
    "(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR ( SELECT is_admin_tier() AS is_admin_tier) OR (detachment_id = ANY (( SELECT viewer_scope_detachment_ids() AS viewer_scope_detachment_ids)::uuid[])) OR ((detachment_id IS NULL) AND (store_id = ANY (( SELECT viewer_scope_store_ids() AS viewer_scope_store_ids)::uuid[]))) OR ((detachment_id = ANY (( SELECT viewer_coverage_detachment_ids() AS viewer_coverage_detachment_ids)::uuid[])) AND (EXISTS ( SELECT 1 FROM UNNEST(( SELECT viewer_coverage_window_detachments() AS viewer_coverage_window_detachments), ( SELECT viewer_coverage_window_froms() AS viewer_coverage_window_froms), ( SELECT viewer_coverage_window_untils() AS viewer_coverage_window_untils)) w(d, f, u) WHERE ((w.d = guard_uirs.detachment_id) AND (((((guard_uirs.incident_date AT TIME ZONE 'Asia/Manila'::text))::date >= w.f) AND (((guard_uirs.incident_date AT TIME ZONE 'Asia/Manila'::text))::date <= w.u)) OR (((((guard_uirs.incident_date - '12:00:00'::interval) AT TIME ZONE 'Asia/Manila'::text))::date >= w.f) AND ((((guard_uirs.incident_date - '12:00:00'::interval) AT TIME ZONE 'Asia/Manila'::text))::date <= w.u)))))))))"
  },
  {
    table: 'sa_critical_incidents',
    name: 'sa_critical_incidents: read own or higher',
    polcmd: 'r',
    polpermissive: true,
    roles: ['authenticated'],
    check: null,
    using: 
    "(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (assigned_to = ( SELECT auth.uid() AS uid)) OR ( SELECT is_admin_tier() AS is_admin_tier) OR (sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR ((shared_audience IS NOT NULL) AND (deleted_at IS NULL) AND (((shared_audience = ANY (ARRAY['admins_sa'::text, 'admins_sa_supervisors'::text])) AND (( SELECT p.roles FROM profiles p WHERE (p.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text])) OR ((shared_audience = 'admins_sa_supervisors'::text) AND (( SELECT p.roles FROM profiles p WHERE (p.id = ( SELECT auth.uid() AS uid))) && ARRAY['supervisor'::text])))) OR ((detachment_id IS NOT NULL) AND (deleted_at IS NULL) AND (detachment_id = ANY (( SELECT ci_viewer_detachment_ids() AS ci_viewer_detachment_ids)::uuid[])))))",
  },
]

/** Other policies allowed to apply to SELECT on the two tables, as 'table|policy name'. Empty today (see the header). */
export const ALLOWED_OTHER_SELECT = []

export const HELPER_SIGNATURE = 'public.ai_grammar_viewer_reads_all(text)'
export const HELPER_DEF = 
    "CREATE OR REPLACE FUNCTION public.ai_grammar_viewer_reads_all(p_kind text) RETURNS boolean LANGUAGE sql STABLE SET search_path TO '' AS $function$ select coalesce( case p_kind when 'uir' then (select public.is_active_user()) and (select public.is_admin_tier()) when 'ci' then (select public.is_active_user()) and (select public.is_admin_tier()) else false end, false) $function$"

export const TABLES = ['guard_uirs', 'sa_critical_incidents']

/** One row per policy on the two tables, plus the helper definition. */
export function buildCatalogSql() {
  return `SELECT 'policy' AS kind, c.relname::text AS "table", p.polname::text AS name, p.polcmd::text AS polcmd,
       p.polpermissive AS polpermissive,
       coalesce((SELECT json_agg(CASE WHEN r = 0 THEN 'public' ELSE (SELECT rolname::text FROM pg_roles WHERE oid = r) END ORDER BY r)
                   FROM unnest(p.polroles) r), '[]'::json) AS roles,
       pg_get_expr(p.polqual, p.polrelid) AS "using", pg_get_expr(p.polwithcheck, p.polrelid) AS "check", NULL::text AS def
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
 WHERE p.polrelid IN ('public.guard_uirs'::regclass, 'public.sa_critical_incidents'::regclass)
UNION ALL
SELECT 'helper', NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       (SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.oid = to_regprocedure('${HELPER_SIGNATURE}'))`
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const label = (p) => `${p.table}: "${p.name}"`

/**
 * @param {Array<Record<string, any>>} rows the result of buildCatalogSql()
 * @returns {Array<{kind: string, object: string, detail: string}>} findings; [] = the helper still equals RLS
 */
export function evaluate(rows) {
  const out = []
  const policies = rows.filter((r) => r.kind === 'policy')
  for (const pin of PINNED_POLICIES) {
    const live = policies.find((p) => p.table === pin.table && p.name === pin.name)
    if (!live) { out.push({ kind: 'policy-missing', object: label(pin), detail: 'the pinned policy no longer exists' }); continue }
    const diffs = []
    if (live.polcmd !== pin.polcmd) diffs.push(`polcmd ${live.polcmd} (expected ${pin.polcmd})`)
    if (live.polpermissive !== pin.polpermissive) diffs.push(`polpermissive ${live.polpermissive} (expected ${pin.polpermissive})`)
    if (!same(live.roles, pin.roles)) diffs.push(`roles ${JSON.stringify(live.roles)} (expected ${JSON.stringify(pin.roles)})`)
    if (normalize(live.check) !== normalize(pin.check)) diffs.push('WITH CHECK differs')
    if (normalize(live.using) !== normalize(pin.using)) diffs.push(`USING differs: ${normalize(live.using).slice(0, 400)}`)
    if (diffs.length) out.push({ kind: 'policy-definition', object: label(pin), detail: diffs.join('; ') })
  }
  for (const p of policies) {
    if (PINNED_POLICIES.some((pin) => pin.table === p.table && pin.name === p.name)) continue
    const readsRows = p.polcmd === 'r' || p.polcmd === '*'
    if (!readsRows) continue
    if (!p.polpermissive) {
      out.push({ kind: 'restrictive-select-policy', object: label(p), detail: `RESTRICTIVE policy for ${p.polcmd === '*' ? 'ALL' : 'SELECT'}: the read-all arm is no longer read-all` })
    } else if (!ALLOWED_OTHER_SELECT.includes(`${p.table}|${p.name}`)) {
      out.push({ kind: 'extra-select-policy', object: label(p), detail: `permissive policy for ${p.polcmd === '*' ? 'ALL' : 'SELECT'} that is not in ALLOWED_OTHER_SELECT` })
    }
  }
  const helper = rows.find((r) => r.kind === 'helper')
  if (!helper?.def) out.push({ kind: 'helper-missing', object: HELPER_SIGNATURE, detail: 'the helper function does not exist' })
  else if (normalize(helper.def) !== normalize(HELPER_DEF)) {
    out.push({ kind: 'helper-body', object: HELPER_SIGNATURE, detail: `definition differs: ${normalize(helper.def).slice(0, 400)}` })
  }
  return out
}

/** A read that returned nothing reports a clean run exactly like a compliant database: demand the census. */
export function censusProblems(rows) {
  const out = []
  for (const pin of PINNED_POLICIES) {
    if (!rows.some((r) => r.kind === 'policy' && r.table === pin.table && r.name === pin.name)) {
      // evaluate() reports the missing policy; the census only guards the READ itself.
      if (!rows.some((r) => r.kind === 'policy')) out.push(`census saw no policy on ${TABLES.join(' / ')}: the catalog read is blind`)
    }
  }
  if (!rows.some((r) => r.kind === 'helper')) out.push('census: the query returned no helper row; the catalog read is blind')
  return [...new Set(out)]
}
