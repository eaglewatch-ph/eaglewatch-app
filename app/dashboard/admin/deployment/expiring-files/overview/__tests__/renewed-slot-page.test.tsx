import { describe, expect, it, vi } from 'vitest'

// RenewedSlot is an async server component: await it and read the element it returns.
const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ rows: [] as unknown[], total: 60, page: 3, failed: undefined as boolean | undefined })),
}))
vi.mock('../cached-loaders', async (orig) => ({
  ...(await orig<object>()),
  getEventTypeMapCached: async () => new Map(),
}))
vi.mock('../queries', async (orig) => ({ ...(await orig<object>()), loadRenewedPage: h.load }))

import { RenewedSlot } from '../OverviewSections'

describe('RenewedSlot', () => {
  it('hands the table the page the loader actually served, not the requested one (past-the-end deep link)', async () => {
    const el = await RenewedSlot({ windowDays: 14, page: 9, source: null, perPage: 25, sort: { key: 'guard', dir: 'asc' } })
    expect(h.load).toHaveBeenCalledWith(expect.objectContaining({ page: 9 }))
    expect(el.props.page).toBe(3)
    expect(el.props.total).toBe(60)
  })

  it('passes the ?rdoc chip to the loader and the section (first paint), and All docs when absent', async () => {
    const el = await RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 10, sort: { key: 'renewed', dir: 'desc' }, doc: 'clinic' })
    expect(h.load).toHaveBeenLastCalledWith(expect.objectContaining({ docView: 'clinic' }))
    expect(el.props.doc).toBe('clinic')
    const plain = await RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 10, sort: { key: 'renewed', dir: 'desc' } })
    expect(plain.props.doc).toBe('all')
  })
  // Catches: a failed read printed as "No renewals detected" (the loader's silent empty was indistinguishable from a real empty window).
  it('hands the section loadFailed when the loader reports a failed read', async () => {
    h.load.mockResolvedValueOnce({ rows: [], total: 0, page: 1, failed: true })
    const el = await RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 10, sort: { key: 'renewed', dir: 'desc' } })
    expect(el.props.loadFailed).toBe(true)
    const ok = await RenewedSlot({ windowDays: 14, page: 1, source: null, perPage: 10, sort: { key: 'renewed', dir: 'desc' } })
    expect(ok.props.loadFailed).toBe(false)
  })
})
