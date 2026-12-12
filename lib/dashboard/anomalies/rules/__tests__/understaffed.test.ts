import { describe, it, expect , vi} from 'vitest'
import { isUnderstaffed } from '../understaffed'

describe('isUnderstaffed', () => {
  it('true when present below authorized', () => { expect(isUnderstaffed(3, 5)).toBe(true) })
  it('false when present meets authorized', () => { expect(isUnderstaffed(5, 5)).toBe(false) })
  it('false when authorized unknown (0)', () => { expect(isUnderstaffed(0, 0)).toBe(false) })
})

// ── compute(): saved-count stores are judged (CLAUDE.md invariant #3) ──
const DOW7 = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const permRow = (det: string, start: string, end: string | null) => ({
  id: `i-${det}`, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: start, end_date: end,
  ...Object.fromEntries(DOW7.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]])),
})
const sharedReads = vi.hoisted(() => ({ dets: [] as unknown[], idofToday: [] as unknown[] }))
vi.mock('../../shared-reads', () => ({
  readDetachmentsIdNameStatus: async () => ({ data: sharedReads.dets, error: null }),
  readIdofValidOn: async () => ({ data: sharedReads.idofToday, error: null }),
  readTodaySoundoffs: async () => ({ data: [], error: null }),
}))

function fakeSb(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    from: (table: string) => {
      let rows = tables[table] ?? []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'order']) q[m] = () => q
      q.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q }
      q.in = (c: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[c])); return q }
      q.range = async (a: number, b: number) => ({ data: rows.slice(a, b + 1), error: null, status: 200 })
      return q
    },
  }
}

describe('understaffedRule.compute with saved-count stores', () => {
  const run = async (tables: Record<string, Array<Record<string, unknown>>>, idofToday: unknown[] = []) => {
    vi.useFakeTimers({ now: new Date('2026-11-17T04:00:00Z') }) // 12:00 PHT, inside the assessment window
    sharedReads.dets = [{ id: 'd1', name: 'Store One', status: 'operational' }]
    sharedReads.idofToday = idofToday
    const { understaffedRule } = await import('../understaffed')
    const res = await understaffedRule.compute({ supabase: fakeSb(tables), today: '2026-11-17', soundoffParticipantIds: ['d1'] } as never)
    vi.useRealTimers()
    return res
  }

  // Catches (#2336): an active saved-count store (no IDOF rows) with nobody on duty skipped as "no authoritative count".
  it('flags an active saved-count store (saved 2/0, no IDOF rows) with 0 on duty', async () => {
    const res = await run({ detachments: [{ id: 'd1', ds_count: 2, ns_count: 0 }], idof_entries: [] })
    expect(res.items.map((i) => i.subText)).toEqual(['0/2 present · 2 short'])
  })

  it('still skips a 0/0 store with no rows', async () => {
    const res = await run({ detachments: [{ id: 'd1', ds_count: 0, ns_count: 0 }], idof_entries: [] })
    expect(res.items).toEqual([])
  })

  // Catches (Codex P1-1): the today-only IDOF read hides an ENDED permanent row, so the saved count (3) would revive for a
  // covered store whose ledger reads 0 today.
  it('an active store whose only permanent IDOF ENDED, with saved ds=3, reads 0 (not 3) and is not flagged', async () => {
    const res = await run({ detachments: [{ id: 'd1', ds_count: 3, ns_count: 0 }], idof_entries: [permRow('d1', '2025-01-01', '2026-10-01')] }, [])
    expect(res.items).toEqual([])
  })
})
