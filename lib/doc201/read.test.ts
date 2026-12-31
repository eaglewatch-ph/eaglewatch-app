import { describe, it, expect, vi, afterEach } from 'vitest'
import { doc201WindowStartIso, getDoc201Freshness, getDoc201LastImport } from './read'

describe('doc201WindowStartIso — PHT-correct lower bound for the rejected/renewed windows', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('anchors "days: 0" (since the start of today) at PHT midnight, not UTC midnight', () => {
    // 2026-09-28T23:30:00Z is 07:30 on 2026-09-29 in Manila (UTC+8) — the PHT
    // calendar day has already rolled over even though the UTC date has not.
    // The naive `${date}T00:00:00.000Z` shape this replaces would have used
    // the UTC date (28th) and produced 2026-09-28T00:00:00.000Z — 16h early.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-28T23:30:00Z'))
    expect(doc201WindowStartIso(0)).toBe('2026-09-28T16:00:00.000Z')
  })

  it('subtracts whole PHT calendar days for a rolling window (e.g. the 30-day rejected window)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-28T23:30:00Z')) // PHT: 2026-09-29
    // 30 days back from the PHT day 2026-09-29 is 2026-08-30, whose PHT
    // midnight is 2026-08-29T16:00:00.000Z UTC.
    expect(doc201WindowStartIso(30)).toBe('2026-08-29T16:00:00.000Z')
  })

  it('matches phtDayBoundsUtc(addDaysPHT(todayPHT(), -days)).gteUtc exactly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T04:00:00Z')) // PHT: 2026-01-01 12:00
    const { phtDayBoundsUtc, addDaysPHT, todayPHT } = await import('@/lib/datetime/pht')
    expect(doc201WindowStartIso(7)).toBe(phtDayBoundsUtc(addDaysPHT(todayPHT(), -7)).gteUtc)
  })
})

// A supervisor's screen runs these two reads with the service role, so they ask only for what they show.

type Batch = { imported_at: string; file_date: string | null; source_filename: string; stats: Record<string, unknown> }

/** Answers a select list the way PostgREST would: plain columns and `alias:column->key` paths. */
function batchClient(batches: Batch[]) {
  const selects: string[] = []
  const project = (b: Batch, cols: string) =>
    Object.fromEntries(cols.split(',').map((c) => c.trim()).map((c) => {
      const path = /^(\w+):(\w+)->(\w+)$/.exec(c)
      if (!path) return [c, b[c as keyof Batch]]
      const [, alias, column, key] = path
      return [alias, (b[column as keyof Batch] as Record<string, unknown>)[key] ?? null]
    }))
  const from = () => {
    let cols = ''
    const rows = () => batches.map((b) => project(b, cols))
    const q: Record<string, unknown> = {
      select: (c: string) => { cols = c; selects.push(c); return q },
      eq: () => q,
      not: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res),
    }
    return q
  }
  return { client: { from }, selects }
}

const zero = { inserted: 0, updated: 0, unchanged: 0 }
// Newest first. The newer batch predates the training certificate (no training_sbr in perType); the older one carries it with zero counts.
const BATCHES: Batch[] = [
  {
    imported_at: '2026-11-20T02:00:00Z', file_date: '2026-11-19', source_filename: 'synthetic-b.xlsx',
    stats: { perType: { nbi_clearance: zero }, absentOptionalColumns: ['chest_xray'] },
  },
  {
    imported_at: '2026-11-05T02:00:00Z', file_date: '2026-11-04', source_filename: 'synthetic-a.xlsx',
    stats: { perType: { nbi_clearance: zero, training_sbr: zero }, absentOptionalColumns: [] },
  },
]

describe('getDoc201Freshness column list', () => {
  // Catches: the whole stats object coming back, or per_type not reaching unrecordedColumns as perType (Training then shows "never").
  it('selects the two stats keys only, and dates each column as before', async () => {
    const { client, selects } = batchClient(BATCHES)
    const freshness = await getDoc201Freshness(client)
    const cols = selects[0].split(',').map((c) => c.trim())
    expect(cols).not.toContain('stats')
    expect(cols).not.toContain('*')
    const type = (key: string) => freshness.types.find((t) => t.key === key)
    expect(type('training_sbr')).toMatchObject({ asOf: '2026-11-05', lagging: false })
    expect(type('chest_xray')).toMatchObject({ asOf: '2026-11-05', droppedFrom: 1 })
    expect(type('nbi_clearance')).toMatchObject({ asOf: '2026-11-20', dataAsOf: '2026-11-19' })
  })
})

describe('getDoc201LastImport column list', () => {
  // Catches: the import file name being read for a screen that never shows it.
  it('never selects source_filename', async () => {
    const { client, selects } = batchClient(BATCHES)
    await expect(getDoc201LastImport(client)).resolves.toEqual({ importedAt: '2026-11-20T02:00:00Z', fileDate: '2026-11-19' })
    expect(selects[0]).not.toMatch(/source_filename|\*/)
  })
})
