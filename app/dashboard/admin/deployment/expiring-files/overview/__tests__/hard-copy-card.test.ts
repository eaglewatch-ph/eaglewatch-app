import { describe, expect, it } from 'vitest'
import {
  groupPromises, hardCopyDrillHref, parseHardCopyGroup, parseHardCopySort, parseHardCopyView, promiseCsvRows, rollupHardCopyCounts,
  sortHardCopyRows, sortWithSupervisors, toPromiseRow, nextHardCopySort, type PromiseRow,
  hardCopyDrillAllHref, hardCopyRecordsHref, isCardRow, outstandingPromiseText, parseOutstandingDetachment, parseOutstandingFilter, parseOutstandingSort,
  sortOutstanding, toOutstandingRow, outstandingCsvRows, nextOutstandingSort,
  clampHardCopyPage, hardCopyLastPage, pageSlice, parseHardCopyPage, parseHardCopyPerPage, parsePastDueSort, sortPastDueRows,
} from '../hard-copy-card'

const counts = (over: Record<string, unknown>) => ({ detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 0, promised: 0, overdue: 0, with_supervisor: 0, ...over }) as never

describe('rollupHardCopyCounts', () => {
  it('sums doc keys per detachment on the CURRENT lane only, drops empty detachments and names unknown ids honestly', () => {
    const rows = rollupHardCopyCounts([
      counts({ hard_missing: 3, overdue: 1 }),
      counts({ doc_key: 'lesc', hard_missing: 2, promised: 1 }),
      counts({ lane: 'pending', hard_missing: 9, overdue: 9 }),
      counts({ detachment_id: 'd2', hard_missing: 0 }),
      counts({ detachment_id: 'd3', with_supervisor: 4 }),
    ], new Map([['d1', 'Alpha']]))
    expect(rows).toEqual([
      { detachmentId: 'd1', detachmentName: 'Alpha', hardMissing: 5, promised: 1, overdue: 1, withSupervisor: 0 },
      { detachmentId: 'd3', detachmentName: '(unknown detachment)', hardMissing: 0, promised: 0, overdue: 0, withSupervisor: 4 },
    ])
  })
})

describe('sort and params', () => {
  const rows = [
    { detachmentId: 'a', detachmentName: 'Bravo', hardMissing: 2, promised: 0, overdue: 0, withSupervisor: 0 },
    { detachmentId: 'b', detachmentName: 'alpha', hardMissing: 2, promised: 0, overdue: 5, withSupervisor: 0 },
    { detachmentId: 'c', detachmentName: 'Charlie', hardMissing: 7, promised: 0, overdue: 1, withSupervisor: 0 },
  ]
  it('default is most missing first with a name tiebreak; the overdue column sorts both ways', () => {
    expect(sortHardCopyRows(rows, parseHardCopySort(undefined)).map((r) => r.detachmentName)).toEqual(['Charlie', 'alpha', 'Bravo'])
    expect(sortHardCopyRows(rows, { key: 'overdue', dir: 'desc' }).map((r) => r.detachmentName)).toEqual(['alpha', 'Charlie', 'Bravo'])
    expect(sortHardCopyRows(rows, { key: 'overdue', dir: 'asc' }).map((r) => r.detachmentName)).toEqual(['Bravo', 'Charlie', 'alpha'])
    expect(sortHardCopyRows(rows, { key: 'detachment', dir: 'asc' }).map((r) => r.detachmentName)).toEqual(['alpha', 'Bravo', 'Charlie'])
  })
  it('allowlists the URL params', () => {
    expect(parseHardCopyView('overdue')).toBe('overdue')
    expect(parseHardCopyView('x')).toBe('detachments')
    expect(parseHardCopyGroup('promiser')).toBe('promiser')
    expect(parseHardCopyGroup('x')).toBe('detachment')
    expect(parseHardCopySort('drop:asc')).toEqual({ key: 'hard_missing', dir: 'desc' })
    expect(nextHardCopySort({ key: 'hard_missing', dir: 'desc' }, 'detachment')).toEqual({ key: 'detachment', dir: 'asc' })
  })
  it('a card number drills into the Outstanding hard copies view of the same section (projection-backed), not into the dated records list', () => {
    expect(hardCopyDrillHref('d 1', 'hard_missing')).toBe('/dashboard/admin/deployment/expiring-files?tab=overview&copyview=outstanding&copyfilter=hard_missing&copydet=d%201#hard-copies')
    expect(hardCopyDrillAllHref('promise_overdue')).toBe('/dashboard/admin/deployment/expiring-files?tab=overview&copyview=outstanding&copyfilter=promise_overdue#hard-copies')
    // the dated-only All records twin keeps the not-expired window
    expect(hardCopyRecordsHref('d 1', 'hard_missing')).toBe('/dashboard/admin/deployment/expiring-files?tab=records&detachment=d%201&copy=hard_missing&window=current')
    expect(hardCopyRecordsHref(null, 'promised')).toBe('/dashboard/admin/deployment/expiring-files?tab=records&copy=promised&window=current')
  })
})

const crow = (over: Record<string, unknown>) => ({
  employee_id: 'e1', guard_name: 'Ana Cruz', guard_code: 'G-1', detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'nbi_clearance', doc_label: 'NBI',
  lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'overdue', due_date: '2026-11-01', overdue_days: 8, promise_id: 'p1',
  promiser_role: 'guard', promiser_name: 'Ana Cruz', collected_by_name: null, collected_on: null, ...over,
}) as never

describe('overdue promise grouping', () => {
  const rows: PromiseRow[] = [
    toPromiseRow(crow({})),
    toPromiseRow(crow({ employee_id: 'e2', guard_name: 'Ben Lim', overdue_days: 20, promiser_role: 'supervisor', promiser_name: 'Cruz' })),
    toPromiseRow(crow({ employee_id: 'e3', guard_name: 'Cy Ong', detachment_id: 'd2', detachment_name: 'Zulu', promiser_role: 'supervisor', promiser_name: 'Cruz', overdue_days: 3 })),
  ]
  it('groups by detachment, guard and promiser; biggest group first, worst overdue first inside', () => {
    const byDet = groupPromises(rows, 'detachment')
    expect(byDet.map((g) => [g.label, g.count, g.worstOverdueDays])).toEqual([['Alpha', 2, 20], ['Zulu', 1, 3]])
    expect(byDet[0].rows.map((r) => r.guardName)).toEqual(['Ben Lim', 'Ana Cruz'])
    expect(groupPromises(rows, 'guard')).toHaveLength(3)
    const byPromiser = groupPromises(rows, 'promiser')
    expect(byPromiser.map((g) => [g.label, g.count])).toEqual([['Cruz (supervisor)', 2], ['Ana Cruz (guard)', 1]])
  })
  it('delivery stays off the rows unless the server attached it; failed reminders are counted per group', () => {
    expect(rows.every((r) => r.delivery === undefined)).toBe(true)
    const withD = [toPromiseRow(crow({}), { state: 'failed', sentAt: null }), toPromiseRow(crow({ employee_id: 'e2' }), { state: 'sent', sentAt: '2026-11-06T01:00:00Z' })]
    expect(groupPromises(withD, 'detachment')[0].failed).toBe(1)
    const csvNo = promiseCsvRows(withD, { group: 'detachment', showDelivery: false })
    expect(csvNo.every((r) => r.reminder === '')).toBe(true)
    expect(promiseCsvRows(withD, { group: 'detachment', showDelivery: true }).map((r) => r.reminder).sort()).toEqual(['Email failed', 'Reminder sent Nov 6'])
  })
  it('with-supervisors rows sort longest-held first and the CSV names the holder and since date', () => {
    const sup = [
      toPromiseRow(crow({ possession: 'with_supervisor', deadline: 'none', overdue_days: null, collected_by_name: 'Lim', collected_on: '2026-11-05' })),
      toPromiseRow(crow({ employee_id: 'e2', guard_name: 'Ben', possession: 'with_supervisor', deadline: 'none', overdue_days: null, collected_by_name: 'Cruz', collected_on: '2026-10-01' })),
    ]
    expect(sortWithSupervisors(sup).map((r) => r.heldBy)).toEqual(['Cruz', 'Lim'])
    const csv = promiseCsvRows(sortWithSupervisors(sup), { showDelivery: false })
    expect(csv[0]).toMatchObject({ held_by: 'Cruz', since: 'Oct 1, 2026', overdue_days: '' })
  })
})

describe('outstanding view params', () => {
  it('parses the view, filter, detachment and sort defensively', () => {
    expect(parseHardCopyView('outstanding')).toBe('outstanding')
    expect(parseOutstandingFilter('promised')).toBe('promised')
    expect(parseOutstandingFilter('bogus')).toBe('hard_missing')
    expect(parseOutstandingDetachment('11111111-1111-4111-8111-111111111111')).toBe('11111111-1111-4111-8111-111111111111')
    expect(parseOutstandingDetachment('not-a-uuid')).toBeNull()
    expect(parseOutstandingSort('guard:asc')).toEqual({ key: 'guard', dir: 'asc' })
    expect(parseOutstandingSort('evil:asc')).toEqual({ key: 'promise', dir: 'desc' })
    expect(nextOutstandingSort({ key: 'promise', dir: 'desc' }, 'guard')).toEqual({ key: 'guard', dir: 'asc' })
  })
})

describe('isCardRow (the counts RPC predicate on projection rows)', () => {
  const r = (over: Record<string, unknown> = {}) => ({ lane: 'current', lane_state: 'active', is_expired: false, detachment_id: 'd1', ...over }) as never
  it('keeps documents on file that are not expired, dated or not', () => {
    expect(isCardRow(r())).toBe(true)
    expect(isCardRow(r({ expiry_date: null }))).toBe(true)
  })
  it('drops expired, pending-lane, cancelled and detachment-less rows', () => {
    expect(isCardRow(r({ is_expired: true }))).toBe(false)
    expect(isCardRow(r({ lane: 'pending' }))).toBe(false)
    expect(isCardRow(r({ lane_state: 'cancelled' }))).toBe(false)
    expect(isCardRow(r({ detachment_id: null }))).toBe(false)
  })
})

describe('role tag on the hard-copy rows', () => {
  const base = {
    employee_id: 'e1', guard_name: 'Sam Reyes', guard_code: 'S-1', detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'nbi_clearance', doc_label: 'NBI',
    lane: 'current', lane_state: 'active', possession: 'with_guard', due_date: '2026-11-01', overdue_days: 8, promise_id: 'p1', promiser_role: 'supervisor', promiser_name: 'Lim',
    collected_by_name: null, collected_on: null, soft_state: 'none',
  } as never
  it('carries employee_type on the row (null when not attached) and fills the CSV Role column like the chase Excel ("Guard" for guards)', () => {
    expect(toPromiseRow(base).employeeType).toBeNull()
    const sup = toOutstandingRow(base, 'supervisor')
    expect(sup.employeeType).toBe('supervisor')
    expect(outstandingCsvRows([sup])[0].role).toBe('Supervisor')
    expect(outstandingCsvRows([toOutstandingRow(base, 'guard')])[0].role).toBe('Guard')
    expect(outstandingCsvRows([toOutstandingRow(base, 'sa')])[0].role).toBe('SA')
    expect(promiseCsvRows([toPromiseRow(base, undefined, 'office'), toPromiseRow(base)], { showDelivery: false }).map((r) => r.role)).toEqual(['Office', 'Guard'])
  })
})

describe('outstanding rows', () => {
  const o = (over: Record<string, unknown>) => toOutstandingRow(crow({ soft_state: 'none', ...over }))
  it('words the due date: supervisor holding, due (late), or no due date', () => {
    expect(outstandingPromiseText(o({ possession: 'with_supervisor', collected_by_name: 'Lim', collected_on: '2026-11-05' }))).toBe('With Lim since Nov 5, 2026')
    expect(outstandingPromiseText(o({ due_date: '2026-11-12', overdue_days: 0 }))).toBe('Due Nov 12, 2026')
    expect(outstandingPromiseText(o({ overdue_days: 1 }))).toBe('Due Nov 1, 2026 · overdue 1 day')
    expect(outstandingPromiseText(o({ due_date: null, overdue_days: null }))).toBe('No due date')
  })
  it('sorts by guard, and by promise with the most overdue first; the CSV follows the same words', () => {
    const rows = [o({ employee_id: 'a', guard_name: 'Zed', overdue_days: 2 }), o({ employee_id: 'b', guard_name: 'Amy', overdue_days: 9 }), o({ employee_id: 'c', guard_name: 'Bo', due_date: null, overdue_days: null })]
    expect(sortOutstanding(rows, { key: 'guard', dir: 'asc' }).map((r) => r.guardName)).toEqual(['Amy', 'Bo', 'Zed'])
    expect(sortOutstanding(rows, { key: 'promise', dir: 'desc' }).map((r) => r.guardName)).toEqual(['Amy', 'Zed', 'Bo'])
    expect(outstandingCsvRows(rows)[2]).toEqual({ guard: 'Bo', role: 'Guard', guard_code: 'G-1', detachment: 'Alpha', document: 'NBI', soft: 'Soft —', promise: 'No due date' })
  })
})

describe('past-due flat table: sort and the old ?copygroup= links', () => {
  const rows: PromiseRow[] = [
    toPromiseRow(crow({ employee_id: 'e1', guard_name: 'Zed Cruz', overdue_days: 8 })),
    toPromiseRow(crow({ employee_id: 'e2', guard_name: 'Amy Lim', overdue_days: 20 })),
    toPromiseRow(crow({ employee_id: 'e3', guard_name: 'Ben Ong', overdue_days: 8 })),
  ]
  it('sorts A-Z and Z-A by guard, and by overdue days with ties kept in guard order', () => {
    expect(sortPastDueRows(rows, { key: 'guard', dir: 'asc' }).map((r) => r.guardName)).toEqual(['Amy Lim', 'Ben Ong', 'Zed Cruz'])
    expect(sortPastDueRows(rows, { key: 'guard', dir: 'desc' }).map((r) => r.guardName)).toEqual(['Zed Cruz', 'Ben Ong', 'Amy Lim'])
    expect(sortPastDueRows(rows, { key: 'overdue', dir: 'desc' }).map((r) => r.guardName)).toEqual(['Amy Lim', 'Ben Ong', 'Zed Cruz'])
    expect(sortPastDueRows(rows, { key: 'overdue', dir: 'asc' }).map((r) => r.guardName)).toEqual(['Ben Ong', 'Zed Cruz', 'Amy Lim'])
  })
  it('an old ?copygroup= link keeps its meaning as the starting sort; an explicit sort wins; nothing is the old default grouping by detachment', () => {
    expect(parsePastDueSort(undefined, 'guard')).toEqual({ key: 'guard', dir: 'asc' })
    expect(parsePastDueSort(undefined, 'promiser')).toEqual({ key: 'promiser', dir: 'asc' })
    expect(parsePastDueSort(undefined, undefined)).toEqual({ key: 'detachment', dir: 'asc' })
    expect(parsePastDueSort(undefined, 'nonsense')).toEqual({ key: 'detachment', dir: 'asc' })
    expect(parsePastDueSort('overdue:desc', 'guard')).toEqual({ key: 'overdue', dir: 'desc' })
    expect(parsePastDueSort('bogus:asc', 'guard')).toEqual({ key: 'guard', dir: 'asc' })
  })
})

describe('paging helpers', () => {
  it('parses the page size and page defensively (client-only params)', () => {
    expect([parseHardCopyPerPage(undefined), parseHardCopyPerPage('25'), parseHardCopyPerPage('7'), parseHardCopyPerPage('100')]).toEqual([15, 25, 15, 100])
    expect([parseHardCopyPage(undefined), parseHardCopyPage('3'), parseHardCopyPage('0'), parseHardCopyPage('-2'), parseHardCopyPage('2.5'), parseHardCopyPage('abc')]).toEqual([1, 3, 1, 1, 1, 1])
  })
  it('slices a page, clamps one past the end, and always has a last page of at least 1', () => {
    const items = Array.from({ length: 23 }, (_, i) => i)
    expect(pageSlice(items, 1, 10)).toEqual(items.slice(0, 10))
    expect(pageSlice(items, 3, 10)).toEqual([20, 21, 22])
    expect(pageSlice(items, 99, 10)).toEqual([20, 21, 22])
    expect(pageSlice([], 5, 10)).toEqual([])
    expect([hardCopyLastPage(0, 10), hardCopyLastPage(10, 10), hardCopyLastPage(11, 10)]).toEqual([1, 1, 2])
    expect([clampHardCopyPage(0, 23, 10), clampHardCopyPage(7, 23, 10)]).toEqual([1, 3])
  })
})

describe('resignation letters stay out of the paper-copy card and its drill-down (#2607)', () => {
  it('rollupHardCopyCounts ignores a letter row, so a site with only a letter drops off the card', () => {
    const rows = rollupHardCopyCounts([
      counts({ doc_key: 'resignation_letter', hard_missing: 4 }),
      counts({ detachment_id: 'd2', doc_key: 'resignation_letter', hard_missing: 1 }),
      counts({ detachment_id: 'd2', doc_key: 'nbi_clearance', hard_missing: 2 }),
    ], new Map([['d1', 'Alpha'], ['d2', 'Bravo']]))
    expect(rows).toEqual([{ detachmentId: 'd2', detachmentName: 'Bravo', hardMissing: 2, promised: 0, overdue: 0, withSupervisor: 0 }])
  })
  it('isCardRow (the drill-down predicate) rejects a letter row: card and drill-down show the same ordinary rows', () => {
    const base = { lane: 'current', lane_state: 'active', is_expired: false, detachment_id: 'd1' } as const
    expect(isCardRow({ ...base, doc_key: 'nbi_clearance' })).toBe(true)
    expect(isCardRow({ ...base, doc_key: 'resignation_letter' })).toBe(false)
  })
})
