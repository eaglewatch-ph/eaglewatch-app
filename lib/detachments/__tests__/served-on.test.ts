import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  isServedInPeriod,
  isServedOn,
  loadClosedPeriods,
  servedOrFilter,
  type ClosedPeriod,
} from '@/lib/detachments/served-on'
import parity from './served-on-parity.json'

type ParityCase = {
  id: string
  status: string
  end_date: string | null
  closures: [string, string][]
  history: unknown[]
  checks: { date: string; served: boolean; kind: string | null }[]
}
const CASES = parity as ParityCase[]

describe('isServedOn: the shared parity table (same cases as supabase/tests/historical_served_stores.test.sql)', () => {
  for (const c of CASES) {
    it(c.id, () => {
      const d = { id: c.id, status: c.status, end_date: c.end_date }
      const closures: ClosedPeriod[] = c.closures.map(([from, to]) => ({
        detachment_id: c.id,
        closed_from: from,
        closed_to: to,
      }))
      for (const chk of c.checks) {
        expect(isServedOn(d, chk.date, closures), `${c.id} on ${chk.date}`).toBe(chk.served)
      }
    })
  }

  it('the pgTAP file embeds exactly this table (one table, two readers)', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/tests/historical_served_stores.test.sql'), 'utf8')
    const m = /-- parity-json-begin\n[\s\S]*?\$json\$([\s\S]*?)\$json\$[\s\S]*?-- parity-json-end/.exec(sql)
    expect(m, 'parity markers present in the pgTAP file').not.toBeNull()
    expect(JSON.parse(m![1])).toEqual(parity)
  })

  it('covers the scenarios the plan names', () => {
    const ids = CASES.map((c) => c.id)
    for (const need of ['S1_CORRECTED_END_DATE', 'S2_MISTAKE_THEN_REAL_TERMINATION', 'S2_GENUINE_REOPEN', 'UNDO_OF_MISTAKEN_CLOSURE']) {
      expect(ids).toContain(need)
    }
  })
})

describe('isServedOn: boundaries', () => {
  const closed = { id: 'a', status: 'terminated', end_date: '2026-02-10' }
  it('end_date itself is served, end_date + 1 is not', () => {
    expect(isServedOn(closed, '2026-02-10', [])).toBe(true)
    expect(isServedOn(closed, '2026-02-11', [])).toBe(false)
  })
  it('a day inside a closure interval is not served, both interval ends included, other stores ignored', () => {
    const closures: ClosedPeriod[] = [
      { detachment_id: 'a', closed_from: '2026-02-03', closed_to: '2026-02-04' },
      { detachment_id: 'other', closed_from: '2026-02-06', closed_to: '2026-02-07' },
    ]
    expect(isServedOn(closed, '2026-02-02', closures)).toBe(true)
    expect(isServedOn(closed, '2026-02-03', closures)).toBe(false)
    expect(isServedOn(closed, '2026-02-04', closures)).toBe(false)
    expect(isServedOn(closed, '2026-02-05', closures)).toBe(true)
    expect(isServedOn(closed, '2026-02-06', closures)).toBe(true)
  })
  it('an undated terminated store is never served', () => {
    expect(isServedOn({ id: 'a', status: 'terminated', end_date: null }, '2020-01-01', [])).toBe(false)
  })
  it('active stores are served on any date; an unknown status is not', () => {
    expect(isServedOn({ id: 'a', status: 'operational', end_date: null }, '2020-01-01', [])).toBe(true)
    expect(isServedOn({ id: 'a', status: 'single_post', end_date: null }, '2030-01-01', [])).toBe(true)
    expect(isServedOn({ id: 'a', status: 'archived', end_date: null }, '2026-01-01', [])).toBe(false)
  })
})

describe('isServedInPeriod', () => {
  const closed = { id: 'a', status: 'terminated', end_date: '2026-10-14' }
  it('a store that ran 1-14 Oct is in the 1-15 Oct period, and in a period that starts on its last day', () => {
    expect(isServedInPeriod(closed, [], '2026-10-01', '2026-10-15')).toBe(true)
    expect(isServedInPeriod(closed, [], '2026-10-14', '2026-10-28')).toBe(true)
  })
  it('a period that starts after the last day is not served', () => {
    expect(isServedInPeriod(closed, [], '2026-10-15', '2026-10-31')).toBe(false)
  })
  it('a period fully inside a closure is not served; one that touches a served day is', () => {
    const closures: ClosedPeriod[] = [{ detachment_id: 'a', closed_from: '2026-10-01', closed_to: '2026-10-10' }]
    expect(isServedInPeriod(closed, closures, '2026-10-02', '2026-10-09')).toBe(false)
    expect(isServedInPeriod(closed, closures, '2026-10-02', '2026-10-11')).toBe(true)
  })
  it('looks past 31 days: closed for the first 31+ days of a 93-day window, served after (the raw export window)', () => {
    const store = { id: 'a', status: 'terminated', end_date: '2026-10-20' }
    const closures: ClosedPeriod[] = [{ detachment_id: 'a', closed_from: '2026-09-01', closed_to: '2026-10-01' }]
    expect(isServedInPeriod(store, closures, '2026-09-01', '2026-10-31')).toBe(true)
    expect(isServedInPeriod(store, closures, '2026-08-01', '2026-10-31')).toBe(true)
  })
  it('several closures that cover the whole window leave nothing served, however long; a gap of one day is enough', () => {
    const store = { id: 'a', status: 'terminated', end_date: '2026-10-31' }
    const covering: ClosedPeriod[] = [
      { detachment_id: 'a', closed_from: '2026-08-01', closed_to: '2026-09-10' },
      { detachment_id: 'a', closed_from: '2026-09-11', closed_to: '2026-10-31' },
      { detachment_id: 'b', closed_from: '2026-08-01', closed_to: '2026-08-01' },
    ]
    expect(isServedInPeriod(store, covering, '2026-08-01', '2026-10-31')).toBe(false)
    const gap = covering.map((c) => (c.closed_from === '2026-09-11' ? { ...c, closed_from: '2026-09-12' } : c))
    expect(isServedInPeriod(store, gap, '2026-08-01', '2026-10-31')).toBe(true)
  })
  it('active stores are always in; undated terminated never', () => {
    expect(isServedInPeriod({ id: 'a', status: 'operational', end_date: null }, [], '2026-10-01', '2026-10-15')).toBe(true)
    expect(isServedInPeriod({ id: 'a', status: 'terminated', end_date: null }, [], '2026-10-01', '2026-10-15')).toBe(false)
  })
})

describe('servedOrFilter', () => {
  it('builds the coarse PostgREST filter', () => {
    expect(servedOrFilter('2026-11-10')).toBe(
      'status.in.(operational,single_post),and(status.eq.terminated,end_date.gte.2026-11-10)',
    )
  })
  it.each(['2026-11-10),status.eq.terminated', '', '2026-1-1', 'today', '2026-02-30', '2026-13-01', '2026-11-10T00:00:00Z'])(
    'refuses %j',
    (bad) => {
      expect(() => servedOrFilter(bad)).toThrow()
    },
  )
})

type Row = { id: number; detachment_id: string; closed_from: string; closed_to: string }

/** A fake Supabase client for the one query shape loadClosedPeriods issues: select().in().order().range(). */
function fakeClient(rows: Row[], opts: { failOn?: number; pageCap?: number } = {}) {
  const calls: { ids: string[]; from: number; to: number }[] = []
  const sb = {
    from(table: string) {
      expect(table).toBe('detachment_closures')
      let ids: string[] = []
      const q = {
        select: () => q,
        in: (_col: string, chunk: string[]) => {
          ids = chunk
          return q
        },
        order: () => q,
        range: async (from: number, to: number) => {
          calls.push({ ids, from, to })
          if (opts.failOn !== undefined && calls.length === opts.failOn) {
            return { data: null, error: { message: 'boom', code: 'XX000' }, status: 500 }
          }
          const cap = opts.pageCap ?? Infinity
          const matching = rows.filter((r) => ids.includes(r.detachment_id)).sort((a, b) => a.id - b.id)
          return { data: matching.slice(from, Math.min(to + 1, from + cap)), error: null, status: 200 }
        },
      }
      return q
    },
  }
  return { sb: sb as unknown as SupabaseClient, calls }
}

describe('loadClosedPeriods', () => {
  it('no ids: no query', async () => {
    const { sb, calls } = fakeClient([])
    expect(await loadClosedPeriods(sb, [])).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('chunks ids (50 per request), dedupes, and returns every row', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `det-${i}`)
    const rows: Row[] = ids.map((id, i) => ({ id: i + 1, detachment_id: id, closed_from: '2026-01-01', closed_to: '2026-01-02' }))
    const { sb, calls } = fakeClient(rows)
    const out = await loadClosedPeriods(sb, [...ids, ...ids.slice(0, 10)])
    expect(out).toHaveLength(120)
    expect(Math.max(...calls.map((c) => c.ids.length))).toBeLessThanOrEqual(50)
    expect(new Set(calls.map((c) => c.ids.join()))).toHaveProperty('size', 3)
  })

  it('pages past the 1000-row response ceiling', async () => {
    const rows: Row[] = Array.from({ length: 2300 }, (_, i) => ({
      id: i + 1,
      detachment_id: 'det-0',
      closed_from: '2026-01-01',
      closed_to: '2026-01-02',
    }))
    const { sb } = fakeClient(rows, { pageCap: 1000 })
    expect(await loadClosedPeriods(sb, ['det-0'])).toHaveLength(2300)
  })

  it('throws on a read error instead of returning a short list', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `det-${i}`)
    const { sb } = fakeClient([], { failOn: 2 })
    await expect(loadClosedPeriods(sb, ids)).rejects.toThrow('boom')
  })
})
