import { describe, expect, it } from 'vitest'
import {
  NOT_ACTIVE_FLAG, NO_LABEL_FLAG, checkFlag, filterRows, isFilingLive, lastDayStatus, leftFilters, leftHiddenReason, leftSiteId, paperFromCopyRow, sortRows, type ResigningRow,
} from '@/lib/employees/resigning-guards-pure'

const row = (o: Partial<ResigningRow>): ResigningRow => ({
  employeeId: 'e1', name: 'Ana', guardCode: null, siteId: 's1', siteName: 'Site 1', saNames: [], lastDay: '2026-12-10', filedAt: null, daysLeft: 5, status: 'this_week',
  paper: 'not_with_hr', paperBy: null, copyRows: [], flag: null, section: 'resigning', ...o,
})

describe('resigning guards (pure)', () => {
  it('live = a filing in the guard\'s current epoch while not in a terminal status (the SQL rule); an exit or a rehire kills the old filing', () => {
    expect(isFilingLive({ filing_id: 'f', filing_epoch: 0 }, 'on_duty', null)).toBe(true)
    expect(isFilingLive({ filing_id: 'f', filing_epoch: 0 }, 'resigned', 1)).toBe(false)
    expect(isFilingLive({ filing_id: 'f', filing_epoch: 0 }, 'on_duty', 2)).toBe(false)
    expect(isFilingLive({ filing_id: null, filing_epoch: null }, 'on_duty', 0)).toBe(false)
  })
  it('last-day status: past, today, within a week, later', () => {
    expect(lastDayStatus('2026-12-09', '2026-12-10')).toEqual({ daysLeft: -1, status: 'overdue' })
    expect(lastDayStatus('2026-12-10', '2026-12-10').status).toBe('today')
    expect(lastDayStatus('2026-12-17', '2026-12-10').status).toBe('this_week')
    expect(lastDayStatus('2026-12-18', '2026-12-10').status).toBe('upcoming')
  })
  it('paper: with HR beats everything; a supervisor holding it names them; a promise to bring reads "to bring"; a cleared / old receipt is not with HR', () => {
    expect(paperFromCopyRow({ possession: 'with_hr', promise_kind: null, collected_by_name: null })).toEqual({ paper: 'with_hr', by: null })
    expect(paperFromCopyRow({ possession: 'with_supervisor', promise_kind: 'collected', collected_by_name: ' Ana SA ' })).toEqual({ paper: 'collected', by: 'Ana SA' })
    expect(paperFromCopyRow({ possession: 'with_guard', promise_kind: 'will_submit', collected_by_name: null }).paper).toBe('to_bring')
    expect(paperFromCopyRow({ possession: 'with_guard', promise_kind: null, collected_by_name: null }).paper).toBe('not_with_hr')
    expect(paperFromCopyRow(undefined).paper).toBe('not_with_hr')
  })
  it('To check: a live filing with no open label; a dead letter of an active guard with a future last day; nothing otherwise', () => {
    expect(checkFlag({ live: true, hasOpenTag: false, employeeActive: true, lastDay: '2026-12-20', today: '2026-12-10' })).toBe(NO_LABEL_FLAG)
    expect(checkFlag({ live: true, hasOpenTag: true, employeeActive: true, lastDay: '2026-12-20', today: '2026-12-10' })).toBeNull()
    expect(checkFlag({ live: false, hasOpenTag: false, employeeActive: true, lastDay: '2026-12-20', today: '2026-12-10' })).toBe(NOT_ACTIVE_FLAG)
    expect(checkFlag({ live: false, hasOpenTag: false, employeeActive: true, lastDay: '2026-12-01', today: '2026-12-10' })).toBeNull()
  })
  it('a legacy exit with no exit episode falls back to the letter\'s filing site, then to no site', () => {
    expect(leftSiteId('ep', 'fs')).toBe('ep')
    expect(leftSiteId(null, 'fs')).toBe('fs')
    expect(leftSiteId(null, null)).toBeNull()
  })
  it('sort: last working day, then name; filters: site (incl. none), status, paper, search', () => {
    const rows = [row({ employeeId: '3', name: 'Zed', lastDay: '2026-12-09' }), row({ employeeId: '2', name: 'Bea', lastDay: '2026-12-10', siteId: null, paper: 'with_hr' }), row({ employeeId: '1', name: 'Ann', lastDay: '2026-12-10', status: 'overdue' })]
    expect(sortRows(rows).map((r) => r.name)).toEqual(['Zed', 'Ann', 'Bea'])
    expect(filterRows(rows, { siteId: 'none' }).map((r) => r.name)).toEqual(['Bea'])
    expect(filterRows(rows, { siteId: 's1' }).map((r) => r.name)).toEqual(['Zed', 'Ann'])
    expect(filterRows(rows, { status: 'overdue' }).map((r) => r.name)).toEqual(['Ann'])
    expect(filterRows(rows, { paper: 'with_hr' }).map((r) => r.name)).toEqual(['Bea'])
    expect(filterRows(rows, { q: 'ze' }).map((r) => r.name)).toEqual(['Zed'])
  })
  it('Left section: names a filter only when it alone empties the unfiltered Left rows; a Left row\'s last day may still be ahead', () => {
    // Left rows are admitted by exit date, not by a passed last day, so "Last day" = anything but "passed" is not always empty.
    const passed = row({ employeeId: 'l1', section: 'left', status: 'overdue', paper: 'not_with_hr', daysLeft: -3, siteId: 's1' })
    const ahead = row({ employeeId: 'l2', name: 'Bea', section: 'left', status: 'today', paper: 'not_with_hr', daysLeft: 0, siteId: 's2' })
    expect(leftHiddenReason([passed], { status: 'upcoming' })).toContain('Upcoming')
    expect(leftHiddenReason([passed], { paper: 'with_hr' })).toContain('With HR')
    expect(leftHiddenReason([passed], { status: 'today', paper: 'with_hr' })).toMatch(/Last day.*Original letter/)
    // A Left guard whose last day is today: the Last day filter "today" finds them, so it is not blamed when the site filter empties the list.
    expect(leftHiddenReason([ahead], { status: 'today', siteId: 's1' })).toBeNull()
    expect(leftHiddenReason([ahead], { q: 'zzz' })).toBeNull()
    // The filters leave someone, or nothing is filtered: no reason.
    expect(leftHiddenReason([passed, ahead], { status: 'today' })).toBeNull()
    expect(leftHiddenReason([passed], {})).toBeNull()
    // Left empty before any filtering: no filter is to blame, whatever is set.
    expect(leftHiddenReason([], { status: 'upcoming', paper: 'with_hr' })).toBeNull()
  })
  // Catches: leftFilters clearing every paper selection, so picking Collected silently stops narrowing the Left list.
  it('leftFilters skips only With HR for Left; another paper filter stays applied', () => {
    expect(leftFilters({ paper: 'with_hr', status: 'overdue' })).toEqual({ applied: { paper: null, status: 'overdue' }, ignored: ['Original letter'] })
    expect(leftFilters({ paper: 'collected' })).toEqual({ applied: { paper: 'collected' }, ignored: [] })
  })
})
