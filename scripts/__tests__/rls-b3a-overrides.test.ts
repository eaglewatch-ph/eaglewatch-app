// scripts/__tests__/rls-b3a-overrides.test.ts
// The 3 hand-written overrides of batch B3a differ from prod's text in exactly ONE place: the named admin atom becomes the tier.
// (Plan §3: the engine refuses these policies; if it is ever loosened this pin is re-examined, never silently doubled.)
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import b3a from '../rls-admin-tier/batches/b3a.mjs'
import { norm, rewriteAdminAtoms, hasResidualAdmin, TIER } from '../rls-admin-tier/batch-lib.mjs'

const d = JSON.parse(readFileSync('docs/rls/batches/b3a.prod.json', 'utf8'))
const prod = typeof d.dump === 'string' ? JSON.parse(d.dump) : d
const find = (k: string) => prod.policies.find((p: { table: string; name: string }) => `${p.table}|${p.name}` === k)

const UID = '( SELECT auth.uid() AS uid)'
const ATOM_ADMIN = `(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ${UID})) && ARRAY['admin'::text])`
const ATOM_KPI = `(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (('admin'::text = ANY (profiles.roles)) OR ('super_admin'::text = ANY (profiles.roles)) OR ('department_manager'::text = ANY (profiles.roles)))) LIMIT 1))`
const ACTIVE_PREFIX = '(( SELECT is_active_user() AS is_active_user) AND '
const CASES = [
  { key: 'sa_payroll_cell_overrides|sa_dmc_override: delete own or admin, unlocked', clause: 'using', atom: ATOM_ADMIN, guard: true },
  { key: 'sa_payroll_cell_overrides|sa_dmc_override: insert own or admin, unlocked', clause: 'check', atom: ATOM_ADMIN, guard: true },
  { key: 'kpi_daily_snapshots|kpi_daily_snapshots_admin_read', clause: 'using', atom: ATOM_KPI, guard: false },
] as const

describe('B3a hand overrides (byte-exact atom swap of prod text)', () => {
  it('lists exactly the three overrides', () => {
    expect(Object.keys(b3a.overrides).sort()).toEqual(CASES.map((c) => c.key).sort())
  })
  for (const c of CASES) {
    it(`${c.key}: prod text holds the atom once, and the override is that text with the atom replaced by the tier, byte for byte`, () => {
      const p = find(c.key)
      expect(p).toBeTruthy()
      const prodText = norm(p[c.clause]) as string
      expect(prodText.split(c.atom)).toHaveLength(2) // exactly one occurrence
      expect(b3a.overrides[c.key][c.clause]).toBe(prodText.replace(c.atom, TIER))
      const other = c.clause === 'using' ? 'check' : 'using'
      expect(b3a.overrides[c.key][other]).toBeNull()
      expect(p[other]).toBeNull()
    })
    it(`${c.key}: the override keeps the is_active_user() prefix, names the tier once and has no residual admin literal`, () => {
      const o = b3a.overrides[c.key][c.clause] as string
      expect(o.startsWith(ACTIVE_PREFIX)).toBe(true)
      expect(o.split(TIER)).toHaveLength(2)
      expect(hasResidualAdmin(o)).toBe(false)
    })
    it(`${c.key}: the engine still refuses the prod text (so a loosened guard re-examines the override list)`, () => {
      const p = find(c.key)
      const run = () => rewriteAdminAtoms(p[c.clause])
      if (c.guard) expect(run).toThrow(/non-positive context/)
      else expect(hasResidualAdmin(run().text)).toBe(true)
    })
  }
})
