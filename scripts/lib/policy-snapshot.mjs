// scripts/lib/policy-snapshot.mjs
//
// The whole policy catalog (public + storage) as a committed, reviewable file. A from-zero replay must
// reproduce docs/rls/policies.snapshot.json exactly, so every policy change shows up as a readable
// diff in review. The weekly prod job diffs PROD against it, minus the explained differences in
// docs/rls/policies.prod-only.json. Text is pg_policies' own deparse; nothing is normalised beyond
// sorting, so a difference is always real.
export const CENSUS_FLOOR = 400
export const SNAPSHOT_SQL = `SELECT schemaname::text AS schema, tablename::text AS "table", policyname::text AS name, cmd,
  permissive, (SELECT coalesce(array_agg(r::text ORDER BY r::text), ARRAY[]::text[]) FROM unnest(roles) r) AS roles,
  qual AS "using", with_check AS "check"
FROM pg_policies WHERE schemaname IN ('public', 'storage')
ORDER BY schemaname, tablename, policyname`

const FIELDS = ['cmd', 'permissive', 'roles', 'using', 'check']
export const policyKey = (p) => `${p.schema}.${p.table}|${p.name}`
const sortPolicies = (ps) => [...ps].sort((a, b) => (policyKey(a) < policyKey(b) ? -1 : policyKey(a) > policyKey(b) ? 1 : 0))
const norm = (p) => ({ schema: p.schema, table: p.table, name: p.name, cmd: p.cmd, permissive: p.permissive, roles: [...(p.roles ?? [])].sort(), using: p.using ?? null, check: p.check ?? null })

export function serializeSnapshot(policies) {
  return JSON.stringify({
    about: 'Every RLS policy in public + storage after a from-zero replay. Regenerate: npm run snapshot:policies (see docs/rls/README.md).',
    policies: sortPolicies(policies.map(norm)),
  }, null, 2) + '\n'
}
export const parseSnapshot = (text) => sortPolicies(JSON.parse(text).policies.map(norm))

export function diffPolicies(expected, actual) {
  const e = new Map(expected.map((p) => [policyKey(p), norm(p)]))
  const a = new Map(actual.map((p) => [policyKey(p), norm(p)]))
  const added = sortPolicies([...a.values()].filter((p) => !e.has(policyKey(p))))
  const removed = sortPolicies([...e.values()].filter((p) => !a.has(policyKey(p))))
  const changed = []
  for (const [key, ep] of [...e].sort()) {
    const ap = a.get(key)
    if (!ap) continue
    const fields = FIELDS.filter((f) => JSON.stringify(ep[f]) !== JSON.stringify(ap[f]))
      .map((f) => ({ field: f, from: ep[f], to: ap[f] }))
    if (fields.length) changed.push({ key, fields })
  }
  return { added, removed, changed }
}

export function formatDiff({ added, removed, changed }) {
  const show = (v) => (Array.isArray(v) ? v.join(',') : String(v))
  const lines = []
  for (const p of added) lines.push(`+ ${p.schema}.${p.table} | ${p.name}  (${p.cmd}, ${p.permissive}, roles: ${show(p.roles)})\n    using: ${show(p.using)}\n    check: ${show(p.check)}`)
  for (const p of removed) lines.push(`- ${p.schema}.${p.table} | ${p.name}  (${p.cmd})`)
  for (const c of changed) {
    const [st, name] = c.key.split('|')
    lines.push(`~ ${st} | ${name}\n` + c.fields.map((f) => `    ${f.field}: ${show(f.from)}\n      → ${show(f.to)}`).join('\n'))
  }
  return lines.join('\n')
}

// A known-drift entry suppresses a difference only while BOTH sides still equal the definitions pinned
// in the entry. Identity alone is not enough: a later widening (USING (true), roles, cmd, permissive) of
// an accepted prod-only policy must fail, not stay suppressed. `actual` = the side being audited (prod),
// `expected` = the committed snapshot (replay).
export function applyKnownDrift(diff, entries, actual, expected) {
  const key = (e) => `${e.schema}.${e.table}|${e.name}`
  const same = (a, b) => a && b && JSON.stringify(norm(a)) === JSON.stringify(norm(b))
  const actualBy = new Map(actual.map((p) => [policyKey(p), p]))
  const expectedBy = new Map(expected.map((p) => [policyKey(p), p]))
  for (const e of entries) {
    if (!e.reason || !String(e.reason).trim()) throw new Error(`known-drift entry ${key(e)} needs a reason`)
    if (e.kind !== 'replay-only' && !e.prod) throw new Error(`known-drift entry ${key(e)} needs the accepted prod definition (prod)`)
    if (e.kind !== 'prod-only' && !e.replay) throw new Error(`known-drift entry ${key(e)} needs the accepted replay definition (replay)`)
  }
  const used = new Set()
  const mismatched = []
  const matches = (e) => {
    const okProd = e.kind === 'replay-only' ? !actualBy.has(key(e)) : same(actualBy.get(key(e)), e.prod)
    const okReplay = e.kind === 'prod-only' ? !expectedBy.has(key(e)) : same(expectedBy.get(key(e)), e.replay)
    if (!okProd || !okReplay) {
      const now = actualBy.get(key(e))
      const fields = now && e.prod ? diffPolicies([e.prod], [now]).changed.flatMap((c) => c.fields.map((f) => f.field)) : []
      mismatched.push(`${key(e)} (${e.kind}) no longer matches its accepted definition${fields.length ? `: ${fields.join(', ')} changed` : ''}`)
    }
    return okProd && okReplay
  }
  const pick = (k, kind) => entries.find((e) => key(e) === k && e.kind === kind)
  const keep = (list, kind) => list.filter((p) => {
    const hit = pick(policyKey(p), kind)
    if (!hit) return true
    used.add(key(hit))
    return !matches(hit)
  })
  const remaining = {
    added: keep(diff.added, 'prod-only'),
    removed: keep(diff.removed, 'replay-only'),
    changed: diff.changed.filter((c) => {
      const hit = pick(c.key, 'differs')
      if (!hit) return true
      used.add(key(hit))
      return !matches(hit)
    }),
  }
  return { remaining, mismatched, stale: entries.filter((e) => !used.has(key(e))) }
}
