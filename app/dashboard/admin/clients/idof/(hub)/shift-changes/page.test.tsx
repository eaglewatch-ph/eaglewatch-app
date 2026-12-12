import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.fn(async (_k: string) => ({ canEdit: true, isAdmin: true }) as { canEdit?: boolean; isAdmin?: boolean })
const load = vi.fn()
vi.mock('../../hub-access', () => ({ redirectToVisibleTabIfDenied: async () => {} }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: (k: string) => gate(k) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: (a: { canEdit?: boolean } | null) => !!a?.canEdit }))
vi.mock('./ShiftChangesTable', () => ({
  default: ({ rows, canReview }: { rows: { id: string }[]; canReview: boolean }) => (
    <div data-testid="table" data-ids={rows.map((r) => r.id).join(',')} data-can-review={String(canReview)} />
  ),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))
vi.mock('./load-shift-changes', () => ({ loadShiftChangeFeed: (...a: unknown[]) => load(...a) }))

import Page from './page'

const render = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }))

const row = {
  id: 'a1', changedAt: '2026-10-05T02:00:00Z', detachmentId: 'd1', detachmentName: 'Alpha Store', detachmentFound: true,
  detachmentCode: 'C-1', reviewable: true, review: null,
  clientName: 'Client A', changer: { name: 'Santos, Sally', kind: 'sa' as const },
  changes: [{ field: 'duty_ds_start', label: 'Day shift start', from: '06:00', to: '07:00' }],
}

describe('Shift-time changes page', () => {
  beforeEach(() => {
    gate.mockReset(); load.mockReset()
    gate.mockResolvedValue({ canEdit: true, isAdmin: true })
  })

  it('is gated on the clients section view', async () => {
    load.mockResolvedValue({ rows: [], clients: [], truncated: false, scanned: 0, needsReviewCount: 0 })
    await render()
    expect(gate).toHaveBeenCalledWith('clients')
  })

  it('hands the rows to the table, shows "N need review", the Review filter and the Export link', async () => {
    load.mockResolvedValue({ rows: [row], clients: [], truncated: false, scanned: 1, needsReviewCount: 3 })
    const html = await render()
    expect(html).toContain('data-ids="a1"')
    expect(html).toContain('data-can-review="true"')
    expect(html).toContain('3 need review')
    expect(html).not.toContain('3+ need review')
    expect(html).toContain('name="review"')
    expect(html).toContain('Showing 1–1 of 1 changes')
    expect(html).toMatch(/href="\/dashboard\/admin\/clients\/idof\/shift-changes\/export\?[^"]*review=needs/)
  })

  it('a truncated scan shows the count as a lower bound ("5,000+"), never as an exact number', async () => {
    load.mockResolvedValue({ rows: [row], clients: [], truncated: true, scanned: 5000, needsReviewCount: 5000 })
    const html = await render()
    expect(html).toContain('5,000+ need review')
    expect(html).toContain('at least')
    expect(html).not.toMatch(/>5,000 need review/)
  })

  it('a truncated scan with nothing to review never prints "0+"', async () => {
    load.mockResolvedValue({ rows: [], clients: [], truncated: true, scanned: 5000, needsReviewCount: 0 })
    const html = await render()
    expect(html).toContain('None need review among the newest 5,000 changes — older changes were not scanned.')
    expect(html).not.toContain('0+')
  })

  it('passes review=needs by default and the URL value otherwise', async () => {
    load.mockResolvedValue({ rows: [], clients: [], truncated: false, scanned: 0, needsReviewCount: 0 })
    await render()
    expect(load.mock.calls[0][1]).toMatchObject({ review: 'needs' })
    await render({ review: 'all' })
    expect(load.mock.calls[1][1]).toMatchObject({ review: 'all' })
  })

  it('a viewer who cannot edit Clients gets no review buttons', async () => {
    gate.mockResolvedValue({ canEdit: false, isAdmin: true })
    load.mockResolvedValue({ rows: [row], clients: [], truncated: false, scanned: 1, needsReviewCount: 0 })
    expect(await render()).toContain('data-can-review="false"')
  })

  it('a non-admin editor gets no review buttons either', async () => {
    gate.mockResolvedValue({ canEdit: true, isAdmin: false })
    load.mockResolvedValue({ rows: [row], clients: [], truncated: false, scanned: 1, needsReviewCount: 0 })
    expect(await render()).toContain('data-can-review="false"')
  })

  it('shows the empty state', async () => {
    load.mockResolvedValue({ rows: [], clients: [], truncated: false, scanned: 0, needsReviewCount: 0 })
    expect(await render()).toContain('No shift-time changes match these filters.')
  })

  it('shows an honest error, not an empty state, when the read fails', async () => {
    load.mockRejectedValue(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the shift-time history')
    expect(html).not.toContain('No shift-time changes match')
    expect(html).not.toContain('boom')
  })

  it('warns when the scan cap was hit', async () => {
    load.mockResolvedValue({ rows: [row], clients: [], truncated: true, scanned: 5000, needsReviewCount: 5000 })
    expect(await render()).toContain('Narrow the dates')
  })

  it('passes parsed URL filters to the loader (default SA, last 30 days)', async () => {
    load.mockResolvedValue({ rows: [], clients: [], truncated: false, scanned: 0, needsReviewCount: 0 })
    await render()
    expect(load.mock.calls[0][1]).toMatchObject({ from: '2026-09-09', to: '2026-10-09', by: 'sa', client: null, q: '', page: 1 })
  })
})
