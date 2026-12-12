// Head SA widened ctx.detachmentIds (a McDonald's head sends ~223 ids): the two SA-home employee readers
// must chunk their `.in('detachment_id', ids)` filter (Vercel silently truncates a long URL) and merge.
import { describe, it, expect } from 'vitest'
import { getGuardsOnTerminatedDetachments } from '../guards-on-terminated-detachments'
import { getOnDutyGuardsMissingGuardCode } from '../onduty-missing-guard-code'

type Call = { table: string; col: string; ids: string[]; ranged: boolean }

// Chainable fake: one employee row per detachment id in each `.in('detachment_id', chunk)`.
function fake() {
  const calls: Call[] = []
  const sb = {
    from: (table: string) => {
      let ids: string[] | null = null
      const q: Record<string, unknown> = {}
      const chain = () => q
      for (const m of ['select', 'eq', 'not', 'or', 'order', 'limit']) q[m] = chain
      q.in = (col: string, v: string[]) => {
        if (col === 'detachment_id') { ids = v; calls.push({ table, col, ids: v, ranged: false }) }
        return q
      }
      q.range = (a: number, b: number) => {
        const rows = (ids ?? []).map((d) => ({
          id: `e-${d}`, full_name: `Guard ${d}`, guard_code: null, status: 'on_duty',
          detachment_id: d, detachments: { name: `Det ${d}` },
        })).slice(a, b + 1)
        if (calls.length) calls[calls.length - 1].ranged = true
        return Promise.resolve({ data: rows, error: null })
      }
      return q
    },
  }
  return { sb: sb as never, calls }
}

const ids120 = Array.from({ length: 120 }, (_, i) => `d${String(i).padStart(3, '0')}`)

describe.each([
  ['getGuardsOnTerminatedDetachments', getGuardsOnTerminatedDetachments],
  ['getOnDutyGuardsMissingGuardCode', getOnDutyGuardsMissingGuardCode],
] as const)('%s — scoped by detachmentIds', (_name, read) => {
  it('splits 120 ids into chunks of <= 50 and merges every row', async () => {
    const { sb, calls } = fake()
    const rows = await read(sb, { detachmentIds: ids120 })
    expect(calls.length).toBeGreaterThan(1)
    for (const c of calls) expect(c.ids.length).toBeLessThanOrEqual(50)
    expect(calls.flatMap((c) => c.ids).sort()).toEqual(ids120)
    expect(rows).toHaveLength(120)
    expect(new Set(rows.map((r) => r.detachment_id)).size).toBe(120)
    // merged result keeps the full_name ordering the single query used to give
    expect(rows.map((r) => r.full_name)).toEqual([...rows.map((r) => r.full_name)].sort())
  })

  it('an empty scope still returns [] without querying', async () => {
    const { sb, calls } = fake()
    expect(await read(sb, { detachmentIds: [] })).toEqual([])
    expect(calls).toEqual([])
  })
})
