// The "Guards on two reports" banner on one site's DAR page: which of the office's rows concern THIS site on THIS date.
import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const m = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: m.rpc }) }))

import { claimClashesForReport, loadOpenClaimClashes, type OpenClaimClash } from '../claim-clashes'

const row = (over: Partial<OpenClaimClash>): OpenClaimClash => ({
  id: 'c1', rowKind: 'open', guardId: 'g1', guardName: 'Guard', workDate: '2026-12-01',
  holderDetachmentId: 'dA', holderDetachmentName: 'Site A', holderPostName: null, holderShift: null,
  attemptDetachmentId: 'dB', attemptDetachmentName: 'Site B', attemptPostName: null, attemptShift: null, attemptStatusCode: null,
  attemptedByName: null, attemptedVia: 'submit', attemptCount: 1, lastAttemptAt: '2026-12-01T10:00:00Z', version: 1, holderEntryId: null,
  stillClashing: true, nobodyCounts: false, decidedSiteId: null, decidedSiteName: null, decidedPending: false, closedOkByName: null,
  moveSites: [], cellDetachmentId: null, cellDetachmentName: null, canEdit: true, ...over,
})

describe('claimClashesForReport', () => {
  // FAILS IF the banner lists the office's whole list (another day, or two other sites) on a report it has nothing to do with.
  it('leaves out a clash of another date and a clash between two other sites', () => {
    const list = [
      row({ id: 'other-day', workDate: '2026-12-02' }),
      row({ id: 'other-sites', holderDetachmentId: 'dX', attemptDetachmentId: 'dY' }),
    ]
    expect(claimClashesForReport(list, 'dA', '2026-12-01')).toEqual([])
  })

  // FAILS IF B's own report (the refused side) shows no banner: B is where the supervisor sees the guard missing.
  it('keeps a clash where this site is only the attempt site, or only the holder', () => {
    const list = [row({ id: 'c1' })]
    expect(claimClashesForReport(list, 'dB', '2026-12-01').map(c => c.id)).toEqual(['c1'])
    expect(claimClashesForReport(list, 'dA', '2026-12-01').map(c => c.id)).toEqual(['c1'])
  })

  // FAILS IF a kept hand-corrected time record at a third site is not shown on that site's report (the cell can sit at neither A nor B).
  it('keeps a moved_cell_kept clash at its kept-cell site, a third site, but only for that kind', () => {
    const kept = row({ id: 'kept', rowKind: 'moved_cell_kept', cellDetachmentId: 'dC', cellDetachmentName: 'Site C' })
    expect(claimClashesForReport([kept], 'dC', '2026-12-01').map(c => c.id)).toEqual(['kept'])
    const open = row({ id: 'open', cellDetachmentId: 'dC' })
    expect(claimClashesForReport([open], 'dC', '2026-12-01')).toEqual([])
  })
})

// The RPC is read through PostgREST, which returns at most 1,000 rows per request.
describe('loadOpenClaimClashes', () => {
  const rpcRow = (n: number) => ({ id: `id-${String(n).padStart(5, '0')}`, row_kind: 'open', guard_id: 'g', work_date: '2026-12-01',
    holder_detachment_id: 'dA', attempt_detachment_id: 'dB', attempted_via: 'submit', last_attempt_at: '2026-12-01T10:00:00Z', version: 1 })
  // A fake PostgREST: the RPC's rows (already ordered by first_attempt_at, id) sliced by .range(), 1,000 at most per request.
  const server = (total: number, calls: Array<[number, number]>) => {
    m.rpc.mockImplementation(() => {
      const q: any = {
        order: () => q,
        range: async (from: number, to: number) => {
          calls.push([from, to])
          const n = Math.max(0, Math.min(to, total - 1, from + 999) - from + 1)
          return { data: Array.from({ length: n }, (_, i) => rpcRow(from + i)), error: null, status: 200 }
        },
        then: (ok: (v: unknown) => void) => ok({ data: Array.from({ length: Math.min(total, 1000) }, (_, i) => rpcRow(i)), error: null, status: 200 }),
      }
      return q
    })
  }

  // FAILS IF the loader reads the RPC once: with 2,300 open clashes only the first 1,000 (the oldest) come back and a newer report's own
  // clash never shows its banner or reaches the resolver.
  it('returns every row when the list is longer than one 1,000-row response', async () => {
    const calls: Array<[number, number]> = []
    server(2300, calls)
    const res = await loadOpenClaimClashes()
    expect(res.failed).toBe(false)
    expect(res.clashes).toHaveLength(2300)
    expect(res.clashes[2299].id).toBe('id-02299')
    expect(new Set(res.clashes.map((c) => c.id)).size).toBe(2300)
    expect(calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
  })

  it('an admin without Manhour view (42501) gets an empty list and no error banner', async () => {
    m.rpc.mockImplementation(() => {
      const q: any = { order: () => q, range: async () => ({ data: null, error: { code: '42501', message: 'not allowed' }, status: 403 }) }
      return q
    })
    expect(await loadOpenClaimClashes()).toEqual({ clashes: [], failed: false })
  })
})
