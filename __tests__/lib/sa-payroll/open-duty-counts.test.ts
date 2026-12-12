// openDutyCountsForPairs = the shared strict scan, mapped to per-pair counts for the reminder / digest copy.
// The differential tests pin WHY the old annotation (loadSaPayrollLedgersForPairs) was wrong: it caps at 200 pairs and
// drops the OLDEST, and it turns a failed read into zero rows. Real loaders against the in-memory double throughout.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { openDutyCountsForPairs } from '@/lib/sa-payroll/open-duty-counts'
import { loadSaPayrollLedgersForPairs, saLedgerPairKey, type SaLedgerPair } from '@/lib/sa-payroll/ledger-batch'
import { PAIRING_SETTINGS } from '@/lib/sa-payroll/duty-ledger'
import { memorySupabase } from './helpers/memory-supabase'
import { saWindows } from './helpers/sa-windows'

afterEach(() => { vi.restoreAllMocks() })

const so = (id: string, sa: string, at: string, type: 'start' | 'end') => ({ id, sa_id: sa, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
const NOW = Date.parse('2026-08-20T04:00:00Z')
const periods = saWindows(13)                       // k=0 current, k=1..12 the 12 finished periods
const finished = periods.slice(1)
const midOf = (start: string) => new Date(Date.parse(`${start}T02:00:00Z`) + 4 * 86_400_000).toISOString().replace('.000Z', 'Z')
const pair = (saId: string, p: { start_date: string; end_date: string }): SaLedgerPair => ({ saId, periodStart: p.start_date, periodEnd: p.end_date })

describe('openDutyCountsForPairs', () => {
  it('counts come from the scan, keyed by saLedgerPairKey', async () => {
    const cur = periods[0]
    const db = memorySupabase({ sa_soundoffs: [
      so('s-old', 'sa-1', '2026-08-17T02:00:00Z', 'start'),     // unpaired Start, 3 days old -> open
      so('e-orph', 'sa-2', '2026-08-18T02:00:00Z', 'end'),      // orphan End -> open
    ] })
    const counts = await openDutyCountsForPairs(db.client, [pair('sa-1', cur), pair('sa-2', cur), pair('sa-3', cur)], NOW)
    expect(counts).not.toBeNull()
    expect(counts!.get(saLedgerPairKey(pair('sa-1', cur)))).toBe(1)
    expect(counts!.get(saLedgerPairKey(pair('sa-2', cur)))).toBe(1)
    expect(counts!.get(saLedgerPairKey(pair('sa-3', cur)))).toBe(0)
  })

  it('a Start filed 3h ago is on duty now, not an open duty', async () => {
    const db = memorySupabase({ sa_soundoffs: [so('s-now', 'sa-1', '2026-08-20T01:00:00Z', 'start')] })
    const counts = await openDutyCountsForPairs(db.client, [pair('sa-1', periods[0])], NOW)
    expect(counts!.get(saLedgerPairKey(pair('sa-1', periods[0])))).toBe(0)
  })

  it('an unreadable window read is null (scan unavailable), never a map of zeros', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = memorySupabase({ sa_soundoffs: [so('e1', 'sa-1', '2026-08-18T02:00:00Z', 'end')] }, { fail: [{ table: 'sa_soundoffs' }] })
    expect(await openDutyCountsForPairs(db.client, [pair('sa-1', periods[0])], NOW)).toBeNull()
  })

  it('no pairs -> an empty map (nothing to annotate), not null', async () => {
    const counts = await openDutyCountsForPairs(memorySupabase({}).client, [], NOW)
    expect(counts).toEqual(new Map())
  })

  describe('differential vs loadSaPayrollLedgersForPairs (why the old annotation was wrong)', () => {
    // 21 SAs x 12 finished periods = 252 pairs; sa-00 has an orphan End in the OLDEST period.
    const saIds = Array.from({ length: 21 }, (_, i) => `sa-${String(i).padStart(2, '0')}`)
    const pairs252 = saIds.flatMap((id) => finished.map((p) => pair(id, p)))
    const oldest = finished[finished.length - 1]
    const orphan = so('e-oldest', 'sa-00', midOf(oldest.start_date), 'end')
    const oldestKey = saLedgerPairKey(pair('sa-00', oldest))

    it('the scan reports the OLDEST pair; the capped loader drops it (truncated: 52) and has no entry', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const db = memorySupabase({ sa_soundoffs: [orphan] })
      expect(pairs252).toHaveLength(252)
      const counts = await openDutyCountsForPairs(db.client, pairs252, NOW)
      expect(counts!.get(oldestKey)).toBe(1)
      expect(counts!.size).toBe(252)
      const old = await loadSaPayrollLedgersForPairs(db.client, { pairs: pairs252, settings: PAIRING_SETTINGS, nowMs: NOW })
      expect(old.truncated).toBe(52)
      expect(old.ledgers.has(oldestKey)).toBe(false)
    })

    it('with the window read failing the old loader reports 0 for the pairs it kept; the scan says null', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const db = memorySupabase({ sa_soundoffs: [orphan] }, { fail: [{ table: 'sa_soundoffs' }] })
      const old = await loadSaPayrollLedgersForPairs(db.client, { pairs: pairs252, settings: PAIRING_SETTINGS, nowMs: NOW })
      const keptKey = saLedgerPairKey(pair('sa-00', finished[0]))
      expect(old.ledgers.get(keptKey)!.totals.openDutyCount).toBe(0)
      expect(await openDutyCountsForPairs(db.client, pairs252, NOW)).toBeNull()
    })

    it('parity for <= 200 pairs: the count equals the ledger totals.openDutyCount (one definition of "open")', async () => {
      const few = saIds.slice(0, 10).flatMap((id) => finished.slice(0, 6).map((p) => pair(id, p)))
      const rows = [
        so('e-a', 'sa-00', midOf(finished[0].start_date), 'end'),
        so('s-b', 'sa-03', midOf(finished[2].start_date), 'start'),
        so('e-c', 'sa-03', midOf(finished[2].start_date).replace('T02', 'T03'), 'end'),
        so('e-d', 'sa-05', midOf(finished[5].start_date), 'end'),
      ]
      const db = memorySupabase({ sa_soundoffs: rows })
      const counts = await openDutyCountsForPairs(db.client, few, NOW)
      const old = await loadSaPayrollLedgersForPairs(db.client, { pairs: few, settings: PAIRING_SETTINGS, nowMs: NOW })
      expect(old.truncated).toBe(0)
      let nonZero = 0
      for (const p of few) {
        const k = saLedgerPairKey(p)
        expect(counts!.get(k)).toBe(old.ledgers.get(k)!.totals.openDutyCount)
        if (counts!.get(k)) nonZero++
      }
      expect(nonZero).toBeGreaterThan(0)       // not vacuous
    })
  })
})
