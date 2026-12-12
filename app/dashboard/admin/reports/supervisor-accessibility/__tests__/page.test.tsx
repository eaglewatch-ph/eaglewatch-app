import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.fn(async (_k: string) => ({}))
const list = vi.fn()
const detail = vi.fn()
const notFound = vi.fn(() => { throw new Error('NEXT_NOT_FOUND') })
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: (k: string) => gate(k) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('next/navigation', () => ({ notFound: () => notFound() }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/accessibility-archive/read', async (orig) => ({
  ...(await orig<typeof import('@/lib/accessibility-archive/read')>()),
  listAccessibilityReports: (...a: unknown[]) => list(...a),
  getAccessibilityReport: (...a: unknown[]) => detail(...a),
}))

import ListPage from '../page'
import DetailPage from '../[id]/page'

const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', createdAt: '2026-09-01T02:00:00Z', reportType: 'single_post', storeName: 'Alpha Store', saName: 'Santos, Sally',
  reviewStatus: 'approved', overallRating: 7, ...over,
})
const detailVm = (over: Record<string, unknown> = {}) => ({
  ...row(), observations: 'Ramp is steep', recommendations: null, reviewerNotes: 'looks fine', photoUrl: null,
  checklist: [
    { key: 'ramp', label: 'Ramp', present: true, compliant: false },
    { key: 'parking', label: 'Accessible Parking', present: false, compliant: false },
  ],
  ...over,
})

beforeEach(() => { gate.mockClear(); list.mockReset(); detail.mockReset(); notFound.mockClear() })

describe('Supervisor Accessibility archive list', () => {
  it('is gated on reports-admin and says it is a read-only retired archive', async () => {
    list.mockResolvedValue({ rows: [row()], error: false })
    const html = renderToStaticMarkup(await ListPage())
    expect(gate).toHaveBeenCalledWith('reports-admin')
    expect(html).toContain('retired 2026-11')
    expect(html).toContain('Read-only archive')
  })

  it('renders rows with a PHT date/time, type labels and an em dash for a missing store', async () => {
    list.mockResolvedValue({
      rows: [row(), row({ id: 'r2', reportType: 'detachment', storeName: null, saName: null, overallRating: null })],
      error: false,
    })
    const html = renderToStaticMarkup(await ListPage())
    expect(html).toContain('Single post')
    expect(html).toContain('Detachment')
    expect(html).toContain('Alpha Store')
    expect(html).toContain('<time')
    expect(html).toContain('href="/dashboard/admin/reports/supervisor-accessibility/r2"')
    expect(html).toContain('—')
  })

  it('a read error shows the fixed retry text, not an empty table or the empty message', async () => {
    list.mockResolvedValue({ rows: [], error: true })
    const html = renderToStaticMarkup(await ListPage())
    expect(html).toContain('role="alert"')
    expect(html).toContain('reload and try again')
    expect(html).not.toContain('No archived reports')
    expect(html).not.toContain('<table')
  })

  it('an empty list says "No archived reports"', async () => {
    list.mockResolvedValue({ rows: [], error: false })
    expect(renderToStaticMarkup(await ListPage())).toContain('No archived reports')
  })

  it('notes when the newest-500 cap was hit', async () => {
    list.mockResolvedValue({ rows: Array.from({ length: 500 }, (_, i) => row({ id: `r${i}` })), error: false })
    expect(renderToStaticMarkup(await ListPage())).toContain('Showing the newest 500')
  })

  it('has no buttons or forms (read-only)', async () => {
    list.mockResolvedValue({ rows: [row()], error: false })
    const html = renderToStaticMarkup(await ListPage())
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<form')
  })
})

describe('Supervisor Accessibility archive detail', () => {
  const render = async (id = 'r1') => renderToStaticMarkup(await DetailPage({ params: Promise.resolve({ id }) }))

  it('is gated on reports-admin and shows the checklist, notes and rating', async () => {
    detail.mockResolvedValue(detailVm())
    const html = await render()
    expect(gate).toHaveBeenCalledWith('reports-admin')
    expect(html).toContain('Accessible Parking')
    expect(html).toContain('Ramp is steep')
    expect(html).toContain('looks fine')
    expect(html).toContain('7 / 10')
  })

  it('a report whose store was deleted (NULL store) and whose SA is gone still renders', async () => {
    detail.mockResolvedValue(detailVm({ storeName: null, saName: null, overallRating: null }))
    const html = await render()
    expect(html).toContain('Accessibility Report')
    expect(html).toContain('—')
  })

  it('an unknown id is a 404', async () => {
    detail.mockResolvedValue(null)
    await expect(render('nope')).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('a failed read shows the fixed retry text rather than a 404', async () => {
    detail.mockRejectedValue(new Error('accessibility archive detail read failed'))
    const html = await render()
    expect(notFound).not.toHaveBeenCalled()
    expect(html).toContain('reload and try again')
  })

  it('renders only an https photo link and no form or button', async () => {
    detail.mockResolvedValue(detailVm({ photoUrl: 'https://x.supabase.co/p.jpg' }))
    const html = await render()
    expect(html).toContain('href="https://x.supabase.co/p.jpg"')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<form')
  })
})
