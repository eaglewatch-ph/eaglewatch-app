import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase, type TableScript } from '@/lib/soundoff/__tests__/fake-supabase'

const m = vi.hoisted(() => ({ client: null as unknown, saOrAdmin: vi.fn(), inScope: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.client }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: m.saOrAdmin }))
vi.mock('@/lib/dmc/cell-scope', () => ({
  gateFor: async () => ({ ok: true }),
  inScope: m.inScope,
  isRealDate: (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s),
}))

import { loadGuardUirMonth } from '../guard-uir-month-action'

const input = {
  guardId: '11111111-1111-4111-8111-111111111111', storeId: '22222222-2222-4222-8222-222222222222', date: '2026-10-15', month: '2026-10',
}
const so = (id: string, type: string, at: string) => ({ id, type, submitted_at: `${at}:00+08:00`, detachment_id: input.storeId })

function use(over: { counts?: unknown; soundoffs?: unknown[]; owed?: string[]; tables?: Record<string, TableScript> } = {}) {
  const fake = fakeSupabase({
    tables: {
      guard_soundoffs: { select: { data: over.soundoffs ?? [] } },
      v_uir_shortfall_daily: { select: { data: (over.owed ?? []).map((report_date) => ({ report_date })) } },
      guard_uirs: { select: { data: [] } },
      ...over.tables,
    },
    rpc: { uir_guard_day_counts: (over.counts ?? { data: [], error: null }) as never },
  })
  m.client = fake.client
  return fake
}
const days = async () => {
  const res = await loadGuardUirMonth(input)
  if (!('ok' in res)) throw new Error(res.error)
  return new Map(res.data.days.map((d) => [d.date, d]))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-20T15:00:00+08:00'))
  m.saOrAdmin.mockReset().mockResolvedValue({})
  m.inScope.mockReset().mockResolvedValue(new Map())
})
afterEach(() => vi.useRealTimers())

describe('loadGuardUirMonth — access', () => {
  it('allows an SA with the store in scope', async () => {
    use()
    expect(await loadGuardUirMonth(input)).toMatchObject({ ok: true })
  })

  it('refuses a supervisor-only viewer, and a store outside the scope, without reading', async () => {
    const fake = use()
    m.saOrAdmin.mockRejectedValueOnce(new Error('Forbidden: SA or admin role required'))
    expect(await loadGuardUirMonth(input)).toHaveProperty('error')
    m.inScope.mockResolvedValueOnce(null)
    expect(await loadGuardUirMonth(input)).toHaveProperty('error')
    expect(fake.calls).toHaveLength(0)
    expect(fake.rpcCalls).toHaveLength(0)
  })
})

describe('loadGuardUirMonth — days', () => {
  const counted = (rows: [string, number][]) => ({ data: rows.map(([duty_date, uir_count]) => ({ duty_date, uir_count })), error: null })

  it('a day off with no report is not short; a duty on a filed day off is a duty and is judged', async () => {
    use({
      soundoffs: [
        so('o1', 'day_off', '2026-10-05T08:00'),
        so('o2', 'day_off', '2026-10-06T08:00'), so('s1', 'start', '2026-10-06T19:00'), so('e1', 'end', '2026-10-07T07:00'),
      ],
      counts: counted([['2026-10-06', 1]]),
      owed: ['2026-10-06'],
    })
    const d = await days()
    expect(d.get('2026-10-05')).toMatchObject({ kind: 'off', short: false, count: null })
    expect(d.get('2026-10-06')).toMatchObject({ kind: 'duty', short: true, count: 1 })
    expect(d.get('2026-10-08')).toMatchObject({ kind: 'none', short: false })
  })

  it('is not short while the duty is still open, nor where no report is owed', async () => {
    use({
      soundoffs: [so('s1', 'start', '2026-10-20T07:00'), so('s2', 'start', '2026-10-12T07:00'), so('e2', 'end', '2026-10-12T19:00')],
      counts: counted([['2026-10-20', 0], ['2026-10-12', 0]]),
      owed: ['2026-10-20'],
    })
    const d = await days()
    expect(d.get('2026-10-20')).toMatchObject({ kind: 'duty', short: false, owed: true })
    expect(d.get('2026-10-12')).toMatchObject({ kind: 'duty', short: false, owed: false })
  })

  it('a failed read is an error, never zeros', async () => {
    use({ counts: { data: null, error: { message: 'boom' } } })
    expect(await loadGuardUirMonth(input)).toHaveProperty('error')
  })
})
