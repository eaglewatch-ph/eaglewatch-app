// lib/idof/__tests__/history-filters.test.ts
import { describe, it, expect } from 'vitest'
import { vi, afterEach } from 'vitest'
import { todayPHT } from '@/lib/datetime/pht'
import { applyWaitingOnAccounting, parseHistoryFilters, activeFilterChips, waitingOnAccountingCutoff, type HistoryFilters } from '../history-filters'

describe('parseHistoryFilters', () => {
  it('defaults everything to unset', () => {
    expect(parseHistoryFilters({})).toEqual<HistoryFilters>({
      year: null, clientId: null, detachmentId: null, requestType: null,
      postType: null, source: null, flagged: false, missingPaperTrail: false, waitingOnAccounting: false, q: null,
    })
  })
  it('parses known values and ignores junk', () => {
    const f = parseHistoryFilters({
      year: '2024', client: 'c1', det: 'd1', type: 'decrease', post: 'temporary',
      source: 'sheet', flagged: '1', missingpt: '1', q: '  ayala  ', junk: 'x',
    })
    expect(f.year).toBe(2024)
    expect(f.clientId).toBe('c1')
    expect(f.detachmentId).toBe('d1')
    expect(f.requestType).toBe('decrease')
    expect(f.postType).toBe('temporary')
    expect(f.source).toBe('sheet')
    expect(f.flagged).toBe(true)
    expect(f.missingPaperTrail).toBe(true)
    expect(f.q).toBe('ayala')
  })
  it('rejects invalid enum values', () => {
    const f = parseHistoryFilters({ type: 'sideways', post: 'weekly', source: 'ftp', year: 'abcd' })
    expect(f.requestType).toBeNull()
    expect(f.postType).toBeNull()
    expect(f.source).toBeNull()
    expect(f.year).toBeNull()
  })
})

describe('Waiting on Accounting filter', () => {
  it('reads waiting=1 and nothing else', () => {
    expect(parseHistoryFilters({ waiting: '1' }).waitingOnAccounting).toBe(true)
    expect(parseHistoryFilters({ waiting: '0' }).waitingOnAccounting).toBe(false)
    expect(parseHistoryFilters({ waiting: 'true' }).waitingOnAccounting).toBe(false)
    expect(parseHistoryFilters({}).waitingOnAccounting).toBe(false)
  })
  it('has no chip: the tab (and its explanation line) carries the constraint', () => {
    const chips = activeFilterChips(parseHistoryFilters({ waiting: '1' }), { clientNames: {}, detachmentNames: {} })
    expect(chips).toEqual([])
  })
  it('has no chip when the filter is off', () => {
    expect(activeFilterChips(parseHistoryFilters({}), { clientNames: {}, detachmentNames: {} })).toEqual([])
  })
  it('cutoff is PHT today minus 7 calendar days, across month and year ends', () => {
    expect(waitingOnAccountingCutoff('2026-11-05')).toBe('2026-10-29')
    expect(waitingOnAccountingCutoff('2026-01-03')).toBe('2025-12-27')
    expect(waitingOnAccountingCutoff('2028-03-02')).toBe('2028-02-24')
  })
})

describe('Waiting on Accounting cutoff at the PHT day boundary', () => {
  afterEach(() => { vi.useRealTimers() })
  const cutoffAt = (iso: string) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(iso))
    const calls: unknown[][] = []
    const q: any = { lte: (...a: unknown[]) => { calls.push(a); return q }, is: () => q }
    applyWaitingOnAccounting(q, todayPHT())
    return { today: todayPHT(), cutoff: calls[0][1] }
  }
  it('23:59:59 PHT is still that PHT day; one second later (00:00 PHT) the cutoff moves a whole day', () => {
    expect(cutoffAt('2026-11-09T15:59:59Z')).toEqual({ today: '2026-11-09', cutoff: '2026-11-02' })
    expect(cutoffAt('2026-11-09T16:00:00Z')).toEqual({ today: '2026-11-10', cutoff: '2026-11-03' })
  })
  it('a line sent exactly 7 PHT days ago is waiting (lte, inclusive); sent 6 days ago is not', () => {
    const { cutoff } = cutoffAt('2026-11-10T01:00:00Z')
    expect(cutoff).toBe('2026-11-03')
    expect('2026-11-03' <= (cutoff as string)).toBe(true)
    expect('2026-11-04' <= (cutoff as string)).toBe(false)
  })
})

describe('activeFilterChips', () => {
  it('names each active filter for the chip row', () => {
    const chips = activeFilterChips(parseHistoryFilters({ year: '2024', source: 'sheet', flagged: '1' }),
      { clientNames: {}, detachmentNames: {} })
    const labels = chips.map((c) => c.label)
    expect(labels).toContain('Year: 2024')
    expect(labels).toContain('Source: Sheet')
    expect(labels).toContain('Flagged')
  })
  it('resolves client/detachment ids to names when provided', () => {
    const chips = activeFilterChips(parseHistoryFilters({ client: 'c1', det: 'd1' }),
      { clientNames: { c1: 'McDonald’s' }, detachmentNames: { d1: 'Ayala' } })
    expect(chips.map((c) => c.label)).toEqual(expect.arrayContaining(['Client: McDonald’s', 'Detachment: Ayala']))
  })
})
