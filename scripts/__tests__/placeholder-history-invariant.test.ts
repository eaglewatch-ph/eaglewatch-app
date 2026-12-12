import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  buildFkSql, parseInventory, compareInventory, censusProblems, CENSUS_FLOOR, REQUIRED_FKS,
} from '../lib/placeholder-history-invariant.mjs'

const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const INV = { reasonCodes: { staff: 'x' }, checked: [{ table: 'a', column: 'guard_id', seenBy: 'staff' }], skipped: [{ table: 'b', column: 'sa_id', reason: 'staff' }] }
const inv = (o: Partial<typeof INV> = {}) => parseInventory(JSON.stringify({ ...INV, ...o }))

describe('parseInventory', () => {
  it('accepts the real inventory file', () => {
    const real = parseInventory(readFileSync(p('../../lib/dmc/placeholder-history-inventory.json'), 'utf8'))
    expect(real.checked.length + real.skipped.length).toBeGreaterThanOrEqual(CENSUS_FLOOR)
  })
  it('refuses an unsafe identifier', () => {
    expect(() => inv({ checked: [{ table: 'a; drop', column: 'x', seenBy: 'staff' }] })).toThrow(/unsafe identifier/)
  })
  it('refuses an unknown seenBy', () => {
    expect(() => inv({ checked: [{ table: 'a', column: 'x', seenBy: 'everyone' as never }] })).toThrow(/seenBy/)
  })
  it('refuses a skipped reason that is not a reasonCode', () => {
    expect(() => inv({ skipped: [{ table: 'b', column: 'x', reason: 'because' }] })).toThrow(/reason/)
  })
})

describe('compareInventory', () => {
  const fks = (...pairs: string[]) => pairs.map((s) => { const [table, column] = s.split('.'); return { table, column } })
  it('clean when every FK is classified exactly once', () => {
    expect(compareInventory(fks('a.guard_id', 'b.sa_id'), inv())).toEqual([])
  })
  it('an FK in neither list is unclassified', () => {
    expect(compareInventory(fks('a.guard_id', 'b.sa_id', 'c.employee_id'), inv()))
      .toEqual([{ kind: 'unclassified', table: 'c', column: 'employee_id' }])
  })
  it('a checked pair with no FK is stale-checked; a skipped one is stale-skipped', () => {
    expect(compareInventory(fks(), inv())).toEqual([
      { kind: 'stale-checked', table: 'a', column: 'guard_id' },
      { kind: 'stale-skipped', table: 'b', column: 'sa_id' },
    ])
  })
  it('a pair in both lists is reported', () => {
    const both = inv({ skipped: [...INV.skipped, { table: 'a', column: 'guard_id', reason: 'staff' }] })
    expect(compareInventory(fks('a.guard_id', 'b.sa_id'), both)).toContainEqual({ kind: 'both', table: 'a', column: 'guard_id' })
  })
  it('a pair listed twice in one list is reported', () => {
    const dup = inv({ checked: [...INV.checked, ...INV.checked] })
    expect(compareInventory(fks('a.guard_id', 'b.sa_id'), dup)).toContainEqual({ kind: 'duplicate', table: 'a', column: 'guard_id' })
  })
  it('a composite FK reported twice for one column is one live pair', () => {
    expect(compareInventory(fks('a.guard_id', 'a.guard_id', 'b.sa_id'), inv())).toEqual([])
  })
})

describe('censusProblems', () => {
  const many = Array.from({ length: CENSUS_FLOOR }, (_, i) => ({ table: `t${i}`, column: 'c' }))
  it('fails below the floor', () => {
    // CENSUS_FLOOR − 2 others + the required FK = CENSUS_FLOOR − 1 distinct pairs: genuinely below
    expect(censusProblems(many.slice(2).concat(REQUIRED_FKS.map(([table, column]) => ({ table, column })))).join()).toMatch(/floor/)
  })
  it('fails when a required FK is missing', () => {
    expect(censusProblems(many).join()).toMatch(/dmc_added_guards\.guard_id/)
  })
  it('passes at the floor with the required FK present', () => {
    expect(censusProblems(many.slice(1).concat([{ table: 'dmc_added_guards', column: 'guard_id' }]))).toEqual([])
  })
})

describe('buildFkSql', () => {
  it('reads FKs into public.employees, unnesting composite keys', () => {
    const sql = buildFkSql()
    expect(sql).toMatch(/contype = 'f'/)
    expect(sql).toMatch(/confrelid = 'public\.employees'::regclass/)
    expect(sql).toMatch(/unnest\(c\.conkey\)/)
  })
})
