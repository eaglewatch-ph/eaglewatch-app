// The closed-pay hold's app seams (#2968 PR 2): the resolver's error mapping and payload, the live-value hours rule, the writer lookup that must never
// block a save, the history chips and the History tab's URL filters. The database half (who may decide, the token, the locks) is pgTAP in PR 1b.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  hasAdmin: true,
  calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  result: { data: [], error: null } as { data: unknown; error: unknown },
  serverResult: { data: [], error: null } as { data: unknown; error: unknown },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: async () => h.serverResult }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => h.hasAdmin,
  createAdminClient: () => ({ rpc: async (name: string, args: Record<string, unknown>) => { h.calls.push({ name, args }); return h.result } }),
}))

import { resolveErrorMessage, resolveRpcArgs, mapClosedHold, loadReportClosedHolds, loadClosedCellHolds, TRY_AGAIN } from '../closed-cell-holds'
import { holdHours, heldToastText, historyChip } from '../closed-hold-text'
import { parseHistoryFilters, wantsHistoryTab, loadSourceConflictHistory } from '../source-conflict-history'

beforeEach(() => { h.hasAdmin = true; h.calls = []; h.result = { data: [], error: null }; h.serverResult = { data: [], error: null } })

describe('resolveErrorMessage', () => {
  // FAILS IF a refusal the database raises on purpose reaches the admin as the generic "could not save", or a stale list is not refreshed.
  it('maps every resolver error code to its sentence, and refreshes the list where it is stale', () => {
    expect(resolveErrorMessage('42501')).toEqual({ error: 'You do not have permission to change this.' })
    expect(resolveErrorMessage('EWT01')).toMatchObject({ refresh: true, error: expect.stringContaining('changed while you were looking') })
    expect(resolveErrorMessage('EWT05')).toMatchObject({ refresh: true, error: expect.stringContaining('still needs its times') })
    expect(resolveErrorMessage('P0001')).toMatchObject({ refresh: true, error: expect.stringContaining('already sorted') })
    expect(resolveErrorMessage('P0002')).toMatchObject({ refresh: true, error: expect.stringContaining('no longer on the list') })
    expect(resolveErrorMessage('XX000')).toEqual({ error: 'Could not save that choice. Please try again.' })
  })

  // FAILS IF a deadlock that survived the one retry is shown as a failure to save instead of the "try again" text (P2-E).
  it('a deadlock or busy lock that survived the retry is the try-again text', () => {
    expect(resolveErrorMessage('40P01')).toEqual({ error: TRY_AGAIN, refresh: true })
    expect(resolveErrorMessage('55P03')).toEqual({ error: TRY_AGAIN, refresh: true })
  })
})

describe('resolveRpcArgs', () => {
  const base = { holdId: 'h1', expectedToken: 'tok' }
  // FAILS IF Count sends no closed-site list (the database raises 22023) or Keep/Close send one (same), or the action names drift from the RPC's.
  it('Count sends the confirmed closed sites; Keep and Close send none; a wrong combination is refused before the database', () => {
    expect(resolveRpcArgs({ ...base, action: 'count', expectedClosedSiteIds: ['a'] })).toEqual({ p_hold_id: 'h1', p_action: 'count_at_attempt', p_expected_token: 'tok', p_expected_closed_sites: ['a'] })
    expect(resolveRpcArgs({ ...base, action: 'count', expectedClosedSiteIds: [] })).toMatchObject({ p_expected_closed_sites: [] })
    expect(resolveRpcArgs({ ...base, action: 'keep', expectedClosedSiteIds: null })).toMatchObject({ p_action: 'keep_at_holder', p_expected_closed_sites: null })
    expect(resolveRpcArgs({ ...base, action: 'close', expectedClosedSiteIds: null })).toMatchObject({ p_action: 'close' })
    expect(resolveRpcArgs({ ...base, action: 'count', expectedClosedSiteIds: null })).toBeNull()
    expect(resolveRpcArgs({ ...base, action: 'keep', expectedClosedSiteIds: ['a'] })).toBeNull()
    expect(resolveRpcArgs({ ...base, expectedToken: '', action: 'close', expectedClosedSiteIds: null })).toBeNull()
  })
})

describe('what the row shows', () => {
  // FAILS IF the screen shows hours_worked while payroll pays hours_rendered (the list's whole point is the LIVE number, P1-4).
  it('hours = hours_rendered ?? hours_worked, and null when there is no time record', () => {
    expect(holdHours({ hoursRendered: 7.5, hoursWorked: 8 })).toBe(7.5)
    expect(holdHours({ hoursRendered: null, hoursWorked: 8 })).toBe(8)
    expect(holdHours({ hoursRendered: 0, hoursWorked: 8 })).toBe(0)
    expect(holdHours(null)).toBeNull()
  })

  // FAILS IF an absent / leave / day-off cell with stale hours_worked shows (and the Count confirm announces removing) hours payroll does not pay.
  it('a non-working cell shows 0 hours whatever the stale hour columns hold', () => {
    expect(holdHours({ status: 'absent', hoursRendered: null, hoursWorked: 8 })).toBe(0)
    expect(holdHours({ status: 'leave', hoursRendered: 4, hoursWorked: 8 })).toBe(0)
    expect(holdHours({ status: 'present', hoursRendered: null, hoursWorked: 8 })).toBe(8)
  })

  // FAILS IF a hold with no time record (cell_id null) is mapped to a cell, or the closed charts / preview are dropped.
  it('maps the list row: no cell, the charts and what Count would write', () => {
    const row = mapClosedHold({
      id: 'h1', guard_id: 'g1', guard_name: 'Tizuse Sefose', work_date: '2026-12-01', a_detachment_id: 'dA', a_detachment_name: 'Site A', b_detachment_id: 'dB', b_detachment_name: 'Site B',
      state: 'no_time_record', hold_count: 2, cell_id: null, a_closed: true, b_closed: false, token: 't',
      count_result: { status: 'absent', hours: 0, time_in: null, time_out: null }, charts: [{ id: 'c', detachment_id: 'dA', period_code: 'P1', signed: true, has_snapshot: false }], can_edit: true,
    })
    expect(row).toMatchObject({ cell: null, state: 'no_time_record', holdCount: 2, aClosed: true, countResult: { status: 'absent', hours: 0 }, charts: [{ periodCode: 'P1', signed: true, hasSnapshot: false }], canEdit: true })
  })
})

describe('loadReportClosedHolds (the writers\' and report loaders\' lookup)', () => {
  // FAILS IF a lookup with no written lines asks the database for ALL of the site's holds (a toast for a line this save never touched, P2-1).
  it('asks only for the lines just written, and not at all for none', async () => {
    h.result = { data: [{ hold_id: 'x', guard_id: 'g1', guard_name: 'Tizuse Sefose', a_detachment_name: 'Site A', state: 'held' }], error: null }
    expect(await loadReportClosedHolds('dB', '2026-12-01', ['e1'])).toEqual([{ guardId: 'g1', guardName: 'Tizuse Sefose', closedSiteName: 'Site A', state: 'held' }])
    expect(h.calls[0]).toEqual({ name: 'dar_report_closed_holds', args: { p_detachment: 'dB', p_date: '2026-12-01', p_entry_ids: ['e1'] } })
    h.calls = []
    expect(await loadReportClosedHolds('dB', '2026-12-01', [])).toEqual([])
    expect(h.calls).toHaveLength(0)
  })

  // FAILS IF a failed lookup throws into the save: the report is saved, so it must show nothing instead.
  it('a failed or throwing lookup shows nothing and never throws', async () => {
    h.result = { data: null, error: { code: '57014', message: 'timeout' } }
    expect(await loadReportClosedHolds('dB', '2026-12-01')).toEqual([])
    h.hasAdmin = false
    expect(await loadReportClosedHolds('dB', '2026-12-01')).toEqual([])
  })

  it('the toast names the guard, the closed site and the day, and tells admins where to sort it out', () => {
    const t = heldToastText({ guardId: 'g', guardName: 'Tizuse Sefose', closedSiteName: 'Site A', state: 'held' }, { workDate: '2026-12-01', siteName: 'Site B', admin: true })
    expect(t).toBe("Saved. Tizuse Sefose is held for the office: Tizuse Sefose's time on December 1, 2026 stays at Site A until the office decides. Tizuse Sefose is not paid at Site B for that day unless the office counts them here. Sort it out on the DAR dashboard → Held: closed payroll.")
  })
})

describe('a database without the hold functions yet (#3091 not applied)', () => {
  const missing = { data: null, error: { code: 'PGRST202', message: 'function not found' } }
  // FAILS IF the office tabs show a load failure, or a filer's save looks like it failed, on a database that simply has no hold functions (feature off).
  it('the Held and History loaders and the filer lookup behave as feature-off: empty, no failure', async () => {
    h.serverResult = missing
    expect(await loadClosedCellHolds()).toEqual({ holds: [], failed: false })
    expect(await loadSourceConflictHistory({ site: null, from: null, to: null, source: null, page: 1 })).toMatchObject({ rows: [], failed: false, denied: true })
    // 42883 comes from inside an installed function (a missing helper): a real failure, never "feature off" (R2-B2).
    const err42883 = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.serverResult = { data: null, error: { code: '42883', message: 'no function' } }
    expect(await loadClosedCellHolds()).toEqual({ holds: [], failed: true })
    expect(await loadSourceConflictHistory({ site: null, from: null, to: null, source: null, page: 1 })).toMatchObject({ failed: true })
    err42883.mockRestore()
    h.result = missing
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadReportClosedHolds('dB', '2026-12-01')).toEqual([])
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('History tab', () => {
  const base = { resolution: 'overwritten', outcome: null, wasManuallyEdited: false, detachmentId: 'dA', detachmentName: 'Site A', attemptDetachmentId: 'dB', attemptDetachmentName: 'Site B', closedOverrideSites: [] as string[] }
  // FAILS IF a kept record that was NOT hand-edited is labelled "hand-edited" (a day the DAR owns), or a decided hold loses its outcome / closed sites (Rev 5 P2-2, Rev 3).
  it('chips: Replaced, the two kept variants, and the three decided-hold outcomes', () => {
    expect(historyChip(base)).toBe('Replaced')
    expect(historyChip({ ...base, resolution: 'kept_prior', wasManuallyEdited: true })).toBe('Kept (hand-edited)')
    expect(historyChip({ ...base, resolution: 'kept_prior' })).toBe('Prior record kept')
    const hold = { ...base, resolution: 'held_closed_period' }
    expect(historyChip({ ...hold, outcome: 'kept_at_holder' })).toBe('Office kept at Site A')
    expect(historyChip({ ...hold, outcome: 'counted_at_attempt', closedOverrideSites: ['dA', 'dB'] })).toBe('Office counted at Site B (closed pay changed: Site A, Site B)')
    expect(historyChip({ ...hold, outcome: 'closed_stale' })).toBe('Closed (already sorted)')
  })

  // FAILS IF a hand-edited link with from > to reaches the RPC (22023 = a blank History tab), or a junk site / source / page is sent through.
  it('filters: default last 90 days, an explicit empty start means none, bad values ignored, swapped dates fixed', () => {
    expect(parseHistoryFilters({}, '2026-12-07')).toEqual({ site: null, from: '2026-09-08', to: null, source: null, page: 1 })
    expect(parseHistoryFilters({ hist_from: '' }, '2026-12-07').from).toBeNull()
    expect(parseHistoryFilters({ hist_site: 'nope', hist_source: 'x', hist_page: '-3' }, '2026-12-07')).toMatchObject({ site: null, source: null, page: 1 })
    expect(parseHistoryFilters({ hist_from: '2026-12-05', hist_to: '2026-12-01', hist_source: 'dar', hist_page: '2' }, '2026-12-07')).toMatchObject({ from: '2026-12-01', to: '2026-12-05', source: 'dar', page: 2 })
    expect(wantsHistoryTab({ date: '2026-12-01' })).toBe(false)
    expect(wantsHistoryTab({ hist_page: '2' })).toBe(true)
  })
})
