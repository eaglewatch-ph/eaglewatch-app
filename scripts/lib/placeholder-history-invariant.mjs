// Pure half of scripts/check-placeholder-history.mjs: the FK query and the comparison.
// Unit-tested in scripts/__tests__/placeholder-history-invariant.test.ts; the runner's self-test
// proves the SQL actually sees a new FK and a dropped one.
export const CENSUS_FLOOR = 80 // prod 2026-10-06: 91 FK columns. Set to (local replay count − 10) in Step 6 if lower.
export const REQUIRED_FKS = [['dmc_added_guards', 'guard_id']]
const IDENT = /^[a-z_][a-z0-9_]*$/
const SEEN_BY = new Set(['staff', 'supervisor', 'admin', 'service'])

export function buildFkSql() {
  return `SELECT CASE WHEN n.nspname = 'public' THEN r.relname ELSE n.nspname || '.' || r.relname END AS "table",
       a.attname AS "column"
  FROM pg_constraint c
  JOIN pg_class r ON r.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = r.relnamespace
  CROSS JOIN LATERAL unnest(c.conkey) AS k(attnum)
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
 WHERE c.contype = 'f' AND c.confrelid = 'public.employees'::regclass
 ORDER BY 1, 2`
}

export function parseInventory(text) {
  const j = JSON.parse(text)
  if (!j || !Array.isArray(j.checked) || !Array.isArray(j.skipped) || typeof j.reasonCodes !== 'object') {
    throw new Error('placeholder-history inventory: expected { reasonCodes, checked[], skipped[] }')
  }
  for (const e of [...j.checked, ...j.skipped]) {
    if (!IDENT.test(e?.table ?? '') || !IDENT.test(e?.column ?? '')) {
      throw new Error(`placeholder-history inventory: unsafe identifier ${JSON.stringify(e)}`)
    }
  }
  for (const e of j.checked) if (!SEEN_BY.has(e.seenBy)) throw new Error(`placeholder-history inventory: bad seenBy ${JSON.stringify(e)}`)
  for (const e of j.skipped) if (!Object.hasOwn(j.reasonCodes, e.reason)) throw new Error(`placeholder-history inventory: unknown reason ${JSON.stringify(e)}`)
  return j
}

const key = (t, c) => `${t}.${c}`
const split = (k) => { const i = k.indexOf('.'); return { table: k.slice(0, i), column: k.slice(i + 1) } }

export function compareInventory(fks, inv) {
  const live = new Set(fks.map((f) => key(f.table, f.column)))
  const findings = []
  const seen = (list) => {
    const s = new Set()
    for (const e of list) {
      const k = key(e.table, e.column)
      if (s.has(k)) findings.push({ kind: 'duplicate', ...split(k) })
      s.add(k)
    }
    return s
  }
  const checked = seen(inv.checked)
  const skipped = seen(inv.skipped)
  for (const k of checked) if (skipped.has(k)) findings.push({ kind: 'both', ...split(k) })
  for (const k of live) if (!checked.has(k) && !skipped.has(k)) findings.push({ kind: 'unclassified', ...split(k) })
  for (const k of checked) if (!live.has(k)) findings.push({ kind: 'stale-checked', ...split(k) })
  for (const k of skipped) if (!live.has(k)) findings.push({ kind: 'stale-skipped', ...split(k) })
  const order = ['duplicate', 'both', 'unclassified', 'stale-checked', 'stale-skipped']
  return findings.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || key(a.table, a.column).localeCompare(key(b.table, b.column)))
}

export function censusProblems(fks) {
  const live = new Set(fks.map((f) => key(f.table, f.column)))
  const out = []
  if (live.size < CENSUS_FLOOR) out.push(`census: ${live.size} FK columns into employees, below the floor ${CENSUS_FLOOR} — the query is blind or the schema shrank; "no findings" would mean nothing`)
  for (const [t, c] of REQUIRED_FKS) if (!live.has(key(t, c))) out.push(`census: required FK ${t}.${c} not found`)
  return out
}
