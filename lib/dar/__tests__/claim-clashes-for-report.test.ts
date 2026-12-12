// The "Guards on two reports" banner on one site's DAR page: which of the office's rows concern THIS site on THIS date.
import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))

import { claimClashesForReport, type OpenClaimClash } from '../claim-clashes'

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
