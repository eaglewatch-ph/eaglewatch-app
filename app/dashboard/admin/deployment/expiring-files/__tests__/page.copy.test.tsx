import { beforeEach, describe, expect, it, vi } from 'vitest'

// page.tsx wiring of ?copy= on the All-records tab: the filter loader replaces the DB page, the badges are loaded for the served rows only, and
// a failed badge read leaves the page rendering with no copy data (never an invented "missing").
const h = vi.hoisted(() => ({
  filtered: vi.fn(async (..._a: unknown[]) => ({ rows: [{ id: 'r1', employee_id: 'e1' }], total: 41, copyByRecord: new Map() })),
  forRecords: vi.fn(async (..._a: unknown[]) => ({ r1: { record_id: 'r1' } } as Record<string, unknown>)),
  range: vi.fn(async (..._a: unknown[]) => ({ data: [{ id: 'r9', employee_id: 'e9' }], count: 1 })),
  deployment: false,
  rpc: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: h.rpc }) }))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => ({ select: () => ({}) }) }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: async () => [] }))
vi.mock('../records-query', async (orig) => {
  const real = await orig<typeof import('../records-query')>()
  const q: Record<string, unknown> = {}
  q.range = h.range
  return { ...real, applyRecordFilters: (x: unknown) => x, applyRecordSort: () => q }
})
vi.mock('../records-copy', () => ({ loadCopyFilteredRecordsPage: h.filtered, loadCopyForRecords: h.forRecords }))
vi.mock('../ExpiringFilesClient', () => ({ default: () => null }))
vi.mock('../missing/MissingDocsView', () => ({ default: () => null }))
vi.mock('../training/RecertExpiryView', () => ({ default: () => null }))
vi.mock('../overview/OverviewTab', () => ({ default: () => null }))
vi.mock('../renewals/RenewalsTab', () => ({ default: () => null }))
vi.mock('../renewals/queries', () => ({ countPendingSubmissions: async () => 0 }))
vi.mock('../export-actions', () => ({ exportExpiringFilesRows: async () => [] }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}), canViewSection: (_a: unknown, key: string) => key === 'deployment' && h.deployment, canEditSection: () => false,
}))
vi.mock('@/lib/training/recert-admin', () => ({ countRecertsDue: async () => ({}), getRecertBadgesForEmployees: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/doc201/record-generations', () => ({ loadRecordGenerations: async () => new Map() }))

import Page from '../page'

const props = async (sp: Record<string, string>) => ((await Page({ searchParams: Promise.resolve(sp) })) as any).props.children.props

beforeEach(() => { h.filtered.mockClear(); h.forRecords.mockClear(); h.range.mockClear(); h.forRecords.mockResolvedValue({ r1: { record_id: 'r1' } }) })

describe('201 Files Audit page, the To check number', () => {
  // supabase-js answers a failed call with data null: read as a number, it would say there is nothing to check.
  it('is the database count, and no number (never 0) when that read fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.deployment = true
    h.rpc.mockResolvedValueOnce({ data: 3, error: null }).mockResolvedValueOnce({ data: null, error: { code: 'PGRST202' } })
    expect(await (await props({ tab: 'overview' })).toCheckCount).toBe(3)
    expect(await (await props({ tab: 'overview' })).toCheckCount).toBeNull()
    h.deployment = false
    err.mockRestore()
  })
})

describe('All records page, ?copy=', () => {
  it('a valid ?copy= pages through the projection filter (0-based page), passes the active filter on and loads badges for the served rows', async () => {
    const p = await props({ tab: 'records', copy: 'hard_missing', page: '2', per_page: '10' })
    expect(h.range).not.toHaveBeenCalled()
    expect(h.filtered).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ copy: 'hard_missing' }), '2026-11-14', null, expect.any(String), 1, 10)
    expect(p.total).toBe(41)
    expect(p.filters.copy).toBe('hard_missing')
    expect(h.forRecords).toHaveBeenCalledWith(expect.anything(), [{ id: 'r1', employee_id: 'e1' }], '2026-11-14')
    expect(p.copyByRecord).toEqual({ r1: { record_id: 'r1' } })
  })

  it('without (or with a mangled) ?copy= the DB pages exactly as before', async () => {
    const p = await props({ tab: 'records', copy: 'bogus' })
    expect(h.filtered).not.toHaveBeenCalled()
    expect(h.range).toHaveBeenCalledWith(0, 14)
    expect(p.filters.copy).toBe('')
  })

  it('a failed badge read still renders the page, with no copy data and a constant log line', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.forRecords.mockRejectedValue(new Error('rpc down'))
    const p = await props({ tab: 'records' })
    expect(p.rows).toHaveLength(1)
    expect(p.copyByRecord).toEqual({})
    expect(err).toHaveBeenCalledWith('[doc201] loadCopyForRecords', expect.objectContaining({ error: expect.any(Error) }))
    err.mockRestore()
  })

  it('other tabs load no badges', async () => {
    await props({ tab: 'overview', copy: 'hard_missing' })
    expect(h.forRecords).not.toHaveBeenCalled()
    expect(h.filtered).not.toHaveBeenCalled()
  })
})

describe('All records page, ?page past the end', () => {
  it("a ?page past the last page on All records shows the last page's rows instead of an empty table", async () => {
    // 120 records at 100 a page: page 3 is past the end. DB path, the view answers an empty page with the count.
    h.range.mockResolvedValueOnce({ data: [], count: 120 }).mockResolvedValueOnce({ data: [{ id: 'r2', employee_id: 'e2' }], count: 120 })
    let p = await props({ tab: 'records', page: '3', per_page: '100' })
    expect(h.range).toHaveBeenNthCalledWith(1, 200, 299)
    expect(h.range).toHaveBeenNthCalledWith(2, 100, 199)
    expect(p.rows).toHaveLength(1)
    expect(p.page).toBe(2)
    expect(p.total).toBe(120)

    // PostgREST can answer the out-of-range offset with an error and no count: the total comes from a one-row read, then the last page.
    h.range.mockClear()
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'PGRST103' } } as never)
      .mockResolvedValueOnce({ data: [{ id: 'r1', employee_id: 'e1' }], count: 120 })
      .mockResolvedValueOnce({ data: [{ id: 'r2', employee_id: 'e2' }], count: 120 })
    p = await props({ tab: 'records', page: '99', per_page: '100' })
    expect(h.range).toHaveBeenNthCalledWith(2, 0, 0)
    expect(h.range).toHaveBeenNthCalledWith(3, 100, 199)
    expect(p.page).toBe(2)

    // A read error on an in-range page (page 1, or page 2 of 2) is a real failure: no probe, no switch to another page.
    h.range.mockClear()
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'XX000' } } as never)
    p = await props({ tab: 'records', page: '1', per_page: '100' })
    expect(h.range).toHaveBeenCalledTimes(1)
    expect(p.page).toBe(1)
    h.range.mockClear()
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'XX000' } } as never).mockResolvedValueOnce({ data: [], count: 120 })
    p = await props({ tab: 'records', page: '2', per_page: '100' })
    expect(h.range).toHaveBeenCalledTimes(2)
    expect(p.page).toBe(2)

    // ?copy= path: the in-memory page is empty past the end, the total still counts the whole cohort.
    h.filtered.mockResolvedValueOnce({ rows: [], total: 41, copyByRecord: new Map() })
    p = await props({ tab: 'records', copy: 'hard_missing', page: '9', per_page: '10' })
    expect(h.filtered).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), '2026-11-14', null, expect.any(String), 4, 10)
    expect(p.page).toBe(5)
    expect(p.rows).toHaveLength(1)
  })
})

describe('All records page, failed read', () => {
  // A failed document read used to reach the client as zero rows, so the page claimed "0 results" for a list that was only unreachable.
  it('passes loadFailed for a failed read, and not for an empty or recovered one', async () => {
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'XX000' } } as never)
    expect((await props({ tab: 'records' })).loadFailed).toBe(true)
    h.range.mockResolvedValueOnce({ data: [], count: 0 })
    expect((await props({ tab: 'records' })).loadFailed).toBe(false)
    // A stale page past the end that the last-page fallback then reads fine is not a failure.
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'PGRST103' } } as never)
      .mockResolvedValueOnce({ data: [{ id: 'r1', employee_id: 'e1' }], count: 120 })
      .mockResolvedValueOnce({ data: [{ id: 'r2', employee_id: 'e2' }], count: 120 })
    expect((await props({ tab: 'records', page: '99', per_page: '100' })).loadFailed).toBe(false)
  })

  // A bookmarked page 2 on a filter that matches nothing: the offset error is not a failure; the user saw a stuck "Couldn't load" with a Retry that repeated it.
  it('an out-of-range page of an empty filter is an empty page 1, but a probe that itself fails keeps the failure', async () => {
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'PGRST103' } } as never).mockResolvedValueOnce({ data: [], count: 0 })
    let p = await props({ tab: 'records', page: '2', per_page: '100' })
    expect(p.loadFailed).toBe(false)
    expect(p.page).toBe(1)
    expect(p.rows).toHaveLength(0)
    h.range.mockResolvedValueOnce({ data: null, count: null, error: { code: 'PGRST103' } } as never).mockResolvedValueOnce({ data: null, count: null, error: { code: 'XX000' } } as never)
    p = await props({ tab: 'records', page: '2', per_page: '100' })
    expect(p.loadFailed).toBe(true)
  })

  // The cohort reader throws on a failed projection / chunk read: that rejection escaped the page to the admin error boundary.
  it('a rejected ?copy= read becomes loadFailed instead of a thrown page', async () => {
    h.filtered.mockRejectedValueOnce(new Error('rpc down'))
    const p = await props({ tab: 'records', copy: 'hard_missing' })
    expect(p.loadFailed).toBe(true)
    expect(p.rows).toHaveLength(0)
  })
})
