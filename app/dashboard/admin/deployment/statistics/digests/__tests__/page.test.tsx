// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. The page's own job: the admin-tier gate, which scopes load, the server-side authorization of ?preview=, and what it shows.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  createClient: vi.fn(),
  loadPastDigests: vi.fn(),
  buildDigestPreview: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/supabase/server', () => ({ createClient: h.createClient }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-11' }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/deployment/statistics/digests',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/deployment-stats/digest-preview', () => ({ buildDigestPreview: h.buildDigestPreview }))
vi.mock('@/lib/deployment-stats/past-digests', async (orig) => ({
  ...(await orig<typeof import('@/lib/deployment-stats/past-digests')>()),
  loadPastDigests: h.loadPastDigests,
}))

import Page from '../page'

const base = { isAdmin: true, isSuperAdmin: false, isDepartmentManager: false, managerClassifications: [] as string[] }
const SUPER = { ...base, isSuperAdmin: true }
const MANAGER = { ...base, isDepartmentManager: true, managerClassifications: ['hr'] }
const row = (week: string, scope: string, extra = {}) => ({
  weekStart: week, scope, builtAt: '2026-11-09T00:30:00Z', subject: `Subject ${week} ${scope}`, html: '<p>stored</p>',
  provisional: false, coveredThrough: week, hasAttachment: false, ...extra,
})
const render = async (params: Record<string, string> = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))

beforeEach(() => {
  h.requireAdminSection.mockReset().mockResolvedValue(SUPER)
  h.createClient.mockReset().mockResolvedValue({ marker: 'cookie-client' })
  h.loadPastDigests.mockReset().mockResolvedValue({ rows: [row('2026-11-02', 'owner')], next: null })
  h.buildDigestPreview.mockReset().mockResolvedValue({
    digest: { html: '<p>preview body</p>', subject: 'x' },
    week: { weekStart: '2026-11-09', weekEnd: '2026-11-15', prevStart: '2026-11-02', prevEnd: '2026-11-08', prev2Start: '2026-10-26' },
    sendMonday: '2026-11-16',
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('Past digests page', () => {
  it('a classified non-admin sees the admin-only panel and nothing is read', async () => {
    h.requireAdminSection.mockResolvedValue({ ...base, isAdmin: false })
    const html = await render()
    expect(html).toContain('Only admins can see past digests.')
    expect(h.loadPastDigests).not.toHaveBeenCalled()
    expect(h.createClient).not.toHaveBeenCalled()
  })

  it('"Mine" is owner for a super admin and the manager\'s departments for a manager; ?show=all lists every scope', async () => {
    await render()
    expect(h.loadPastDigests).toHaveBeenLastCalledWith({ marker: 'cookie-client' }, { scopes: ['owner'], before: null })
    h.requireAdminSection.mockResolvedValue(MANAGER)
    await render()
    expect(h.loadPastDigests).toHaveBeenLastCalledWith({ marker: 'cookie-client' }, { scopes: ['hr'], before: null })
    await render({ show: 'all' })
    expect(h.loadPastDigests).toHaveBeenLastCalledWith({ marker: 'cookie-client' }, { scopes: null, before: null })
  })

  it('a plain admin with no scopes of their own sees All, with no Mine toggle', async () => {
    h.requireAdminSection.mockResolvedValue(base)
    const html = await render()
    expect(h.loadPastDigests).toHaveBeenLastCalledWith({ marker: 'cookie-client' }, { scopes: null, before: null })
    expect(html).not.toContain('aria-label="Scopes shown"')
  })

  it('lists rows with week, scope, subject and the attachment link only when the week carried a PDF', async () => {
    h.loadPastDigests.mockResolvedValue({ rows: [row('2026-11-02', 'owner', { hasAttachment: true, provisional: true }), row('2026-10-26', 'owner')], next: { weekStart: '2026-10-26', scope: 'owner' } })
    const html = await render()
    expect(html).toContain('Subject 2026-11-02 owner')
    expect(html).toContain('2–8 Nov')
    expect(html).toContain('provisional')
    expect(html.match(/Download attached PDF/g)).toHaveLength(1)
    expect(html).toContain('/dashboard/admin/deployment/statistics/digests/2026-11-02/owner/attachment')
    expect(html).toContain('before=2026-10-26%3Aowner')
  })

  it.each([{ missing: true }])('tables missing: the empty-state text, no error log', async (result) => {
    h.loadPastDigests.mockResolvedValue(result)
    const html = await render()
    expect(html).toContain('Past digests appear here after the first Monday email.')
    expect(console.error).not.toHaveBeenCalled()
  })

  // Catches: a failed read shown as plain dashed text, with no way to try again from the page.
  it('a read error says so plainly and offers Retry', async () => {
    h.loadPastDigests.mockResolvedValue({ error: 'read' })
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the past digests. Check your connection and try again.')
    expect(html).toContain('Retry')
    expect(html).toContain('role="alert"')
  })

  it('shows "Email me last week\'s digest now" to a super admin and a manager, even with no digests stored yet', async () => {
    const label = "Email me last week&#x27;s digest now"
    expect(await render()).toContain(label)
    h.requireAdminSection.mockResolvedValue(MANAGER)
    expect(await render()).toContain(label)
    h.loadPastDigests.mockResolvedValue({ missing: true })
    expect(await render()).toContain(label)
  })

  it('hides it from an admin with no scope of their own (the action would refuse them)', async () => {
    h.requireAdminSection.mockResolvedValue(base)
    expect(await render()).not.toContain('digest now')
    h.requireAdminSection.mockResolvedValue({ ...base, isAdmin: false })
    expect(await render()).not.toContain('digest now')
  })
})

describe('Preview next Monday\'s email', () => {
  it('no ?preview= builds nothing', async () => {
    const html = await render()
    expect(h.buildDigestPreview).not.toHaveBeenCalled()
    expect(html).not.toContain('Preview: what next Monday')
  })

  it('a super admin may preview any scope: built with the cookie client, shown under the banner in a bare sandbox', async () => {
    const html = await render({ preview: 'accounting' })
    expect(h.buildDigestPreview).toHaveBeenCalledWith({ sb: { marker: 'cookie-client' }, scope: 'accounting', today: '2026-11-11', appUrl: expect.any(String) })
    expect(html).toContain("Preview: what next Monday&#x27;s email would say with today&#x27;s numbers. Not sent; the numbers will change.")
    expect(html).toContain('preview body')
    expect(html).toContain('covers 9–15 Nov')
    const frame = html.match(/<iframe[^>]*>/)?.[0] ?? ''
    expect(frame).toContain('sandbox=""')
    expect(frame).not.toContain('allow-')
  })

  it('a manager may preview their own department', async () => {
    h.requireAdminSection.mockResolvedValue(MANAGER)
    await render({ preview: 'hr' })
    expect(h.buildDigestPreview).toHaveBeenCalledWith(expect.objectContaining({ scope: 'hr' }))
  })

  it('a manager asking for ?preview=owner (or another department) is refused: nothing is built, nothing shown', async () => {
    h.requireAdminSection.mockResolvedValue(MANAGER)
    for (const scope of ['owner', 'accounting', 'bogus']) {
      const html = await render({ preview: scope })
      expect(html).toContain('That preview is not available to you.')
      expect(html).not.toContain('Preview: what next Monday')
      expect(html).not.toContain('preview body')
    }
    expect(h.buildDigestPreview).not.toHaveBeenCalled()
  })

  it('a plain admin with no scopes has no preview at all', async () => {
    h.requireAdminSection.mockResolvedValue(base)
    const html = await render({ preview: 'owner' })
    expect(h.buildDigestPreview).not.toHaveBeenCalled()
    expect(html).not.toContain("Preview next Monday")
  })

  it('a preview that fails to build says so, logs a constant message, and the list still renders', async () => {
    h.buildDigestPreview.mockRejectedValue(new Error('private detail'))
    const html = await render({ preview: 'owner' })
    expect(html).toContain('The preview could not be built.')
    expect(html).toContain('Subject 2026-11-02 owner')
    expect(console.error).toHaveBeenCalledWith('[stats-digest] preview build failed')
  })

  it('the preview renders even when the stored-digest tables are missing', async () => {
    h.loadPastDigests.mockResolvedValue({ missing: true })
    const html = await render({ preview: 'owner' })
    expect(html).toContain('preview body')
    expect(html).toContain('Past digests appear here after the first Monday email.')
  })
})
