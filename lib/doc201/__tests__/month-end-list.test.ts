import { beforeEach, describe, expect, it } from 'vitest'
import {
  loadMonthEndListAll, loadMonthEndListPage, parseMonthEndParams, todayStatus,
  type MonthEndFilters, type MonthEndItem, type TodayNow,
} from '../month-end-list'

const DET_A = '11111111-1111-4111-8111-111111111111'
const DET_B = '22222222-2222-4222-8222-222222222222'
const TODAY = '2026-12-05'
const ALL: MonthEndFilters = { docs: null, detachmentId: null, q: '', today: 'all', page: 1 }

type Raw = {
  employee_id: string; guard_name: string; employee_no: string | null; detachment_id: string | null; detachment_name: string | null
  doc_key: string; record_id: string | null; outstanding_expiry: string | null; proof: string; event_id: string | null; pending_renewal: boolean
  today_kind: string; today_valid_to: string | null; today_det_id: string | null; today_det_name: string | null
}
const raw = (i: number, over: Partial<Raw> = {}): Raw => ({
  employee_id: `e-${String(i).padStart(5, '0')}`, guard_name: `Guard ${String(i).padStart(5, '0')}`, employee_no: `G${i}`,
  detachment_id: DET_A, detachment_name: 'Alpha', doc_key: 'nbi_clearance', record_id: `r-${i}`, outstanding_expiry: '2026-10-01',
  proof: 'expired_record', event_id: null, pending_renewal: false,
  today_kind: 'outstanding', today_valid_to: null, today_det_id: DET_A, today_det_name: 'Alpha', ...over,
})

const h = {
  items: [] as Raw[],
  month: { data: null as unknown, error: null as unknown },
  profile: { data: null as unknown, error: null as unknown },
  calls: [] as Record<string, unknown>[],
  /** runs before each rpc answer (n = 1-based call number): lets a test change the data between two page reads */
  before: (_n: number) => {},
  failOnCall: 0,
  emptyOnCall: 0,
  skewTotalOnCall: 0,
  dropRowOnCall: 0,
  dupOnCall: 0,
}
const COMPLETE = { month: '2026-11-01', frozen_at: '2026-12-01T00:20:00Z', method: 'month-end', detail_status: 'complete', detail_count: null, detail_rebuilt_at: null, detail_rebuilt_by: null }

// A SQL-faithful fake of doc201_month_end_list over h.items: filters, the Today filter BEFORE paging, the unique order, limit/offset, count(*) OVER ().
const sb: any = {
  from: (table: string) => ({
    select: () => ({
      eq: () => ({ maybeSingle: async () => (table === 'profiles' ? h.profile : h.month) }),
    }),
  }),
  rpc: async (fn: string, a: Record<string, any>) => {
    h.calls.push(a)
    const n = h.calls.length
    h.before(n)
    if (fn !== 'doc201_month_end_list') throw new Error('unexpected rpc ' + fn)
    if (h.failOnCall === n) return { data: null, error: { message: 'boom' } }
    let rows = h.items.filter((r) =>
      (!a.p_docs || a.p_docs.includes(r.doc_key)) && (!a.p_detachment_id || r.detachment_id === a.p_detachment_id) &&
      (!a.p_q || r.guard_name.toLowerCase().includes(String(a.p_q).toLowerCase())) &&
      (a.p_today_filter === 'all' || r.today_kind === 'outstanding'))
    rows = [...rows].sort((x, y) => (x.employee_id + x.doc_key).localeCompare(y.employee_id + y.doc_key))
    const total = rows.length
    let page = rows.slice(a.p_offset, a.p_offset + a.p_limit).map((r) => ({ ...r, total_count: total + (h.skewTotalOnCall === n ? 1 : 0) }))
    if (h.emptyOnCall === n) page = []
    if (h.dropRowOnCall === n) page = page.slice(1)
    if (h.dupOnCall === n) page = [{ ...rows.map((r) => ({ ...r, total_count: total }))[0] }, ...page.slice(1)] // a row of page 1 comes back again, total unchanged
    return { data: page, error: null }
  },
}

beforeEach(() => {
  h.items = []
  h.month = { data: { ...COMPLETE }, error: null }
  h.profile = { data: null, error: null }
  h.calls = []
  h.before = () => {}
  h.failOnCall = h.emptyOnCall = h.skewTotalOnCall = h.dropRowOnCall = h.dupOnCall = 0
})

describe('parseMonthEndParams', () => {
  const p = (month: string, qs = '') => parseMonthEndParams(month, new URLSearchParams(qs))
  it('rejects a month that is not YYYY-MM with a real month', () => {
    for (const bad of ['2026-13', 'abc', '2026-1', '2026-00', '']) expect(p(bad)).toEqual({ invalid: true })
  })
  it('parses the clinic key list, drops unknown keys, and defaults the rest', () => {
    expect(p('2026-11', 'doc=medical_cert,chest_xray,bogus&det=' + DET_B + '&q=%20ana%20&today=outstanding&page=3')).toEqual({
      month: '2026-11',
      filters: { docs: ['medical_cert', 'chest_xray'], detachmentId: DET_B, q: 'ana', today: 'outstanding', page: 3 },
    })
    expect(p('2026-11', 'doc=bogus&det=not-a-uuid&today=x&page=0')).toEqual({ month: '2026-11', filters: ALL })
  })
})

describe('todayStatus', () => {
  const item = (over: Partial<MonthEndItem> = {}): MonthEndItem => ({
    employeeId: 'e', guardName: 'G', employeeNo: null, detachmentId: DET_A, detachmentName: 'Alpha', docKey: 'nbi_clearance',
    recordId: 'r', outstandingExpiry: '2026-10-01', proof: 'expired_record', pendingRenewal: false, ...over,
  })
  const now = (over: Partial<TodayNow> = {}): TodayNow => ({
    exists: true, status: 'on_duty', detachmentId: DET_A, detachmentName: 'Alpha', currentExpiry: '2026-10-01', pendingRenewal: false, readsGuardDocs: true, ...over,
  })
  it('each kind, in the order deleted > left > pending > renewed > outstanding', () => {
    expect(todayStatus(item(), now({ exists: false, status: 'dismissed', pendingRenewal: true }), TODAY)).toEqual({ kind: 'deleted', movedTo: null })
    expect(todayStatus(item(), now({ status: 'resigned', pendingRenewal: true, currentExpiry: '2027-01-01' }), TODAY)).toMatchObject({ kind: 'left' })
    expect(todayStatus(item(), now({ pendingRenewal: true, currentExpiry: '2027-01-01' }), TODAY)).toMatchObject({ kind: 'pending' })
    expect(todayStatus(item(), now({ currentExpiry: '2027-01-01' }), TODAY)).toMatchObject({ kind: 'renewed', validTo: '2027-01-01' })
    expect(todayStatus(item(), now(), TODAY)).toMatchObject({ kind: 'outstanding' })
  })
  it('a newer expiry that is already past (or the same expiry, or none) is still outstanding', () => {
    expect(todayStatus(item(), now({ currentExpiry: '2026-11-20' }), TODAY).kind).toBe('outstanding')
    expect(todayStatus(item(), now({ currentExpiry: null }), TODAY).kind).toBe('outstanding')
    expect(todayStatus(item({ outstandingExpiry: null }), now({ currentExpiry: '2026-12-05' }), TODAY).kind).toBe('renewed')
    // SQL: current >= p_today AND (outstanding_expiry IS NULL OR current > outstanding_expiry): with no saved expiry only the "not expired today" half decides
    expect(todayStatus(item({ outstandingExpiry: null }), now({ currentExpiry: '2026-12-04' }), TODAY).kind).toBe('outstanding')
    expect(todayStatus(item({ outstandingExpiry: null }), now({ currentExpiry: null }), TODAY).kind).toBe('outstanding')
  })
  it('a guard with no current document record is outstanding, never deleted (the employee still exists)', () => {
    expect(todayStatus(item(), now({ currentExpiry: null, pendingRenewal: false }), TODAY).kind).toBe('outstanding')
  })
  it('moved: a document record the caller cannot read at another detachment is neither renewed nor outstanding (#2980); the order is deleted > left > moved > pending > renewed', () => {
    // Catches: the old detachment's supervisor being told a transferred guard's renewed document is still outstanding.
    const away = { detachmentId: DET_B, detachmentName: 'Bravo', readsGuardDocs: false, currentExpiry: null }
    expect(todayStatus(item(), now(away), TODAY)).toEqual({ kind: 'moved', movedTo: 'Bravo' })
    expect(todayStatus(item(), now({ ...away, exists: false }), TODAY).kind).toBe('deleted')
    expect(todayStatus(item(), now({ ...away, status: 'resigned' }), TODAY).kind).toBe('left')
    // a record the caller reads (admin tier) at another detachment is judged on its dates, not moved
    expect(todayStatus(item(), now({ ...away, readsGuardDocs: true, currentExpiry: '2027-01-01' }), TODAY).kind).toBe('renewed')
    // an admin-tier caller on a transferred guard whose record was deleted: in scope, so outstanding (never moved: the outstanding report would drop it)
    expect(todayStatus(item(), now({ ...away, readsGuardDocs: true, currentExpiry: null }), TODAY).kind).toBe('outstanding')
    // same detachment, record unreadable / absent: still outstanding (the guard has no document)
    expect(todayStatus(item(), now({ readsGuardDocs: false, currentExpiry: null }), TODAY).kind).toBe('outstanding')
    // LESC reads the employees column, which every active user reads: never moved
    expect(todayStatus(item({ docKey: 'lesc' }), now({ ...away, currentExpiry: null }), TODAY).kind).toBe('outstanding')
  })
  it('movedTo is set only when the current detachment differs', () => {
    expect(todayStatus(item(), now(), TODAY).movedTo).toBeNull()
    expect(todayStatus(item(), now({ detachmentId: DET_B, detachmentName: 'Bravo' }), TODAY).movedTo).toBe('Bravo')
    expect(todayStatus(item({ detachmentId: null, detachmentName: null }), now({ detachmentId: DET_B, detachmentName: 'Bravo' }), TODAY).movedTo).toBe('Bravo')
  })
})

describe('no_list states (never an empty table that reads as "nobody was outstanding")', () => {
  it.each([
    ['2026-13', TODAY, 'invalid'],
    ['abc', TODAY, 'invalid'],
    ['2026-10', TODAY, 'before_feature'],
    ['2026-12', TODAY, 'not_frozen'], // the current month
    ['2027-03', TODAY, 'not_frozen'], // the future
  ])('%s on %s -> %s, with no read of the items', async (month, today, reason) => {
    expect(await loadMonthEndListPage(sb, month, ALL, today)).toEqual({ state: 'no_list', reason })
    expect(await loadMonthEndListAll(sb, month, ALL, today)).toEqual({ state: 'no_list', reason })
    expect(h.calls).toHaveLength(0)
  })

  it('the cutoff boundary: November is closed on 1 Dec, still the current month on 30 Nov', async () => {
    h.items = [raw(1)]
    expect((await loadMonthEndListPage(sb, '2026-11', ALL, '2026-12-01')).state).toBe('ok')
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, '2026-11-30')).toEqual({ state: 'no_list', reason: 'not_frozen' })
  })

  it('no months row -> not_frozen; an unavailable (or unmarked) month -> unavailable', async () => {
    h.month = { data: null, error: null }
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'no_list', reason: 'not_frozen' })
    h.month = { data: { ...COMPLETE, detail_status: 'unavailable' }, error: null }
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'no_list', reason: 'unavailable' })
    h.month = { data: { ...COMPLETE, detail_status: null }, error: null }
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'no_list', reason: 'unavailable' })
  })
})

describe('fail closed', () => {
  it('a months read error, an items read error and a malformed row are all `error`, never an empty list', async () => {
    h.items = [raw(1)]
    h.month = { data: null, error: { message: 'x' } }
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    h.month = { data: { ...COMPLETE }, error: null }
    h.failOnCall = 1
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    h.calls = []; h.failOnCall = 0
    h.items = [raw(1, { today_kind: 'mystery' })]
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    h.items = [raw(1, { today_kind: 'renewed', today_valid_to: null })]
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('an unfiltered total that is not the saved detail_count is an error (a read that lost rows must not look complete)', async () => {
    h.items = [raw(1), raw(2)]
    h.month = { data: { ...COMPLETE, detail_count: 3 }, error: null }
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
    h.month = { data: { ...COMPLETE, detail_count: 2 }, error: null }
    expect((await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).state).toBe('ok')
    // a filtered read is allowed to be smaller
    expect((await loadMonthEndListPage(sb, '2026-11', { ...ALL, q: 'guard 00001' }, TODAY)).state).toBe('ok')
  })
})

describe('loadMonthEndListPage', () => {
  it('returns the page, the filtered total (= the clicked cell for docs / detachment filters) and keeps a deleted guard under the saved name', async () => {
    h.items = [
      raw(1, { doc_key: 'medical_cert' }), raw(2, { doc_key: 'chest_xray' }), raw(3, { doc_key: 'nbi_clearance' }),
      raw(4, { doc_key: 'medical_cert', detachment_id: DET_B, detachment_name: 'Bravo', today_det_id: DET_B, today_det_name: 'Bravo' }),
      raw(5, { doc_key: 'chest_xray', guard_name: 'Saved Name', employee_no: 'G-OLD', today_kind: 'deleted', today_det_id: null, today_det_name: null }),
    ]
    const clinic = await loadMonthEndListPage(sb, '2026-11', { ...ALL, docs: ['medical_cert', 'chest_xray'] }, TODAY)
    expect(clinic).toMatchObject({ state: 'ok', total: 4 })
    const scoped = await loadMonthEndListPage(sb, '2026-11', { ...ALL, docs: ['medical_cert', 'chest_xray'], detachmentId: DET_A }, TODAY)
    expect(scoped).toMatchObject({ state: 'ok', total: 3 })
    expect(h.calls[0]).toMatchObject({ p_month: '2026-11-01', p_today: TODAY, p_docs: ['medical_cert', 'chest_xray'], p_today_filter: 'all', p_limit: 10, p_offset: 0 })
    const deleted = (scoped as any).rows.find((r: any) => r.today.kind === 'deleted')
    expect(deleted).toMatchObject({ guardName: 'Saved Name', employeeNo: 'G-OLD', movedTo: null })
  })

  it('a moved guard carries the new detachment name; an empty saved name stays empty (the page shows "(no name)")', async () => {
    h.items = [raw(1, { today_det_id: DET_B, today_det_name: 'Bravo', guard_name: '' })]
    const res: any = await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)
    expect(res.rows[0]).toMatchObject({ movedTo: 'Bravo', guardName: '' })
  })

  it('a moved row (today_kind moved) is a row of the page, not a malformed one that turns the whole list into an error', async () => {
    // Catches: the SQL's new kind reaching a page that drops unknown kinds (a supervisor's whole month would read "unavailable").
    h.items = [raw(1, { today_kind: 'moved', today_det_id: DET_B, today_det_name: 'Bravo' })]
    const res: any = await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)
    expect(res.state).toBe('ok')
    expect(res.rows[0]).toMatchObject({ today: { kind: 'moved' }, nowAt: 'Bravo' })
  })

  it('an outstanding match beyond the first page is found: the Today filter runs before paging', async () => {
    h.items = Array.from({ length: 25 }, (_, i) => raw(i, { today_kind: i === 24 ? 'outstanding' : 'renewed', today_valid_to: '2027-01-01' }))
    const res: any = await loadMonthEndListPage(sb, '2026-11', { ...ALL, today: 'outstanding' }, TODAY)
    expect(res.total).toBe(1)
    expect(res.rows.map((r: any) => r.employeeId)).toEqual(['e-00024'])
  })

  it('a page past the end shows the real last page and total instead of an empty table', async () => {
    h.items = Array.from({ length: 12 }, (_, i) => raw(i))
    const res: any = await loadMonthEndListPage(sb, '2026-11', { ...ALL, page: 9 }, TODAY)
    expect(res).toMatchObject({ state: 'ok', total: 12, page: 2 })
    expect(res.rows).toHaveLength(2)
  })

  it('page 1 of a filter that matches nothing is an empty ok list from ONE call (an empty page carries no total_count, so total = 0)', async () => {
    h.items = [raw(1)]
    const res: any = await loadMonthEndListPage(sb, '2026-11', { ...ALL, q: 'nobody' }, TODAY)
    expect(res).toMatchObject({ state: 'ok', total: 0, rows: [], page: 1 })
    expect(h.calls).toHaveLength(1)
  })

  it('a database refusal (22023: NULL p_today or an unknown filter) is an error, not an empty list', async () => {
    h.items = [raw(1)]
    h.failOnCall = 1
    expect(await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('a rebuilt month carries who and when', async () => {
    h.items = [raw(1)]
    h.month = { data: { ...COMPLETE, method: 'catch-up', detail_rebuilt_at: '2026-12-09T03:00:00Z', detail_rebuilt_by: 'u1' }, error: null }
    h.profile = { data: { full_name: 'Ada Admin' }, error: null }
    const res: any = await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)
    expect(res.marker).toEqual({ method: 'catch-up', frozenAt: '2026-12-01T00:20:00Z', rebuiltAt: '2026-12-09T03:00:00Z', rebuiltByName: 'Ada Admin' })
    h.profile = { data: null, error: { message: 'x' } }
    expect(((await loadMonthEndListPage(sb, '2026-11', ALL, TODAY)) as any).marker.rebuiltByName).toBeNull()
  })
})

describe('loadMonthEndListAll (the export)', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => raw(i))

  it('reads more than 1000 items completely, once each, in bounded calls', async () => {
    h.items = many(2300)
    const res: any = await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)
    expect(res.state).toBe('ok')
    expect(res.rows).toHaveLength(2300)
    expect(new Set(res.rows.map((r: any) => r.employeeId)).size).toBe(2300)
    expect(h.calls.length).toBe(3)
    expect(h.calls.every((c) => c.p_today_filter === 'all' && c.p_limit === 1000)).toBe(true)
  })

  it('a later page that fails makes the whole export an error, not a short file', async () => {
    h.items = many(2300)
    h.failOnCall = 2
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('[catches: a silently short export] a renewal landing between two page reads still exports every outstanding row', async () => {
    h.items = many(2300)
    h.before = (n) => { if (n === 2) h.items[0] = { ...h.items[0], today_kind: 'renewed', today_valid_to: '2027-01-01' } } // row 0 was read on page 1
    const res: any = await loadMonthEndListAll(sb, '2026-11', { ...ALL, today: 'outstanding' }, TODAY)
    expect(res.state).toBe('ok')
    // row 0 was outstanding when it was read; the 2299 others still are: nothing was shifted out of a page
    expect(res.rows).toHaveLength(2300)
    expect(new Set(res.rows.map((r: any) => r.employeeId)).size).toBe(2300)
  })

  it('applies the outstanding filter on each row, and its total equals what the screen counts for the same params', async () => {
    h.items = Array.from({ length: 30 }, (_, i) => raw(i, i % 3 === 0 ? { today_kind: 'renewed', today_valid_to: '2027-01-01' } : {}))
    const f = { ...ALL, today: 'outstanding' as const, docs: ['nbi_clearance' as const] }
    const all: any = await loadMonthEndListAll(sb, '2026-11', f, TODAY)
    const page: any = await loadMonthEndListPage(sb, '2026-11', f, TODAY)
    expect(all.rows).toHaveLength(20)
    expect(all.total).toBe(page.total)
    expect(all.rows.every((r: any) => r.today.kind === 'outstanding')).toBe(true)
  })

  it('a changed total_count between pages is an error', async () => {
    h.items = many(1500)
    h.skewTotalOnCall = 2
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('an empty page before total rows were read is an error (it carries no count to trust)', async () => {
    h.items = many(1500)
    h.emptyOnCall = 2
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('a repeated (guard, document) is an error', async () => {
    h.items = many(1500)
    h.dupOnCall = 2
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })

  it('a short read (a page that loses a row) is an error, never a smaller file', async () => {
    h.items = many(1500)
    h.dropRowOnCall = 2
    expect(await loadMonthEndListAll(sb, '2026-11', ALL, TODAY)).toEqual({ state: 'error' })
  })
})
