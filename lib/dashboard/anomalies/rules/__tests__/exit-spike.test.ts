import { describe, it, expect } from 'vitest'
import { exitSpikeRule } from '../exit-spike'
import { EXIT_SPIKE_AWAITING_NOTE } from '@/lib/deployment-stats/exit-spike'

// Synthetic data only: a 20-day history of 2 exits/day and one 9-exit day.
const TODAY = '2026-10-20'
const SPIKE_DAY = '2026-10-19'

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function statRows() {
  const rows: Array<{ day: string; metric_key: string; dim: string; value: string }> = []
  for (let i = 20; i >= 1; i--) {
    const day = addDays(SPIKE_DAY, -i)
    rows.push({ day, metric_key: 'resigned', dim: 'total', value: '2' })
    rows.push({ day, metric_key: 'dismissed', dim: 'total', value: '0' })
    rows.push({ day, metric_key: 'awol_notice', dim: '4th', value: '0' })
  }
  rows.push({ day: SPIKE_DAY, metric_key: 'resigned', dim: 'total', value: '9' })
  rows.push({ day: SPIKE_DAY, metric_key: 'dismissed', dim: 'total', value: '0' })
  rows.push({ day: SPIKE_DAY, metric_key: 'awol_notice', dim: '4th', value: '0' })
  return rows
}

type Reply = { data: unknown; error: { code?: string; message: string } | null }

/** A thenable query builder: every filter returns itself; awaiting yields `reply`. */
function builder(reply: Reply, log: Array<[string, unknown[]]>) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'gte', 'lt']) {
    b[m] = (...args: unknown[]) => { log.push([m, args]); return b }
  }
  b.then = (resolve: (r: Reply) => unknown) => resolve(reply)
  return b
}

function fakeSupabase(state: Reply) {
  const stateCalls: Array<[string, unknown[]]> = []
  const sb = {
    from(table: string) {
      if (table === 'deployment_stat_daily') return builder({ data: statRows(), error: null }, [])
      if (table === 'deployment_stat_import_state') return builder(state, stateCalls)
      throw new Error(`unexpected table ${table}`)
    },
  }
  return { sb: sb as never, stateCalls }
}

describe('exitSpikeRule — import state', () => {
  it('labels a spike on a day still awaiting an import as "may still rise"', async () => {
    const { sb, stateCalls } = fakeSupabase({ data: [{ day: SPIKE_DAY }], error: null })
    const r = await exitSpikeRule.compute({ supabase: sb, today: TODAY })
    expect(r.unavailable).toBeUndefined()
    expect(r.items.map((i) => i.id)).toEqual([SPIKE_DAY])
    expect(r.items[0].subText).toContain(EXIT_SPIKE_AWAITING_NOTE)
    expect(r.subtitle).toContain('may still rise')
    // only awaiting days are asked for, and only the ones the rule can evaluate
    expect(stateCalls.some(([m, a]) => m === 'eq' && a[0] === 'awaiting' && a[1] === true)).toBe(true)
    expect(stateCalls.some(([m, a]) => m === 'lt' && a[0] === 'day' && a[1] === TODAY)).toBe(true)
  })

  it('does not label a spike on a day an import already covered', async () => {
    const { sb } = fakeSupabase({ data: [], error: null })
    const r = await exitSpikeRule.compute({ supabase: sb, today: TODAY })
    expect(r.items).toHaveLength(1)
    expect(r.items[0].subText).not.toContain('may still rise')
    expect(r.subtitle).not.toContain('may still rise')
  })

  it.each(['PGRST205', '42P01'])('still finds the spike, unmarked, on the old schema (%s: no state table)', async (code) => {
    const { sb } = fakeSupabase({ data: null, error: { code, message: 'relation does not exist' } })
    const r = await exitSpikeRule.compute({ supabase: sb, today: TODAY })
    expect(r.unavailable).toBeUndefined()
    expect(r.items.map((i) => i.id)).toEqual([SPIKE_DAY])
    expect(r.items[0].subText).not.toContain('may still rise')
  })

  it('reports unavailable (not a clean list) when the state read fails for any other reason', async () => {
    const { sb } = fakeSupabase({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const r = await exitSpikeRule.compute({ supabase: sb, today: TODAY })
    expect(r.unavailable).toBe(true)
    expect(r.items).toEqual([])
  })
})
