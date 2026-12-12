import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const createClient = vi.hoisted(() => vi.fn())
const requireSaOrAdminPage = vi.hoisted(() => vi.fn())
const requireSectionViewPage = vi.hoisted(() => vi.fn())
const getSaCoaching = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage }))
vi.mock('@/components/nav/BackLink', () => ({ BackLink: ({ href }: { href: string }) => <a data-testid="back" href={href}>back</a> }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../SaCoachingSection', () => ({ SaCoachingSection: ({ saId }: { saId: string }) => <div data-testid="section" data-sa={saId} /> }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getSaCoaching }))

import SaCoachingPage from '../page'

const GOOD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
function stubClient(name: string | null = 'Ana Reyes') {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) b[m] = () => b
  b.maybeSingle = () => Promise.resolve({ data: name === null ? null : { id: GOOD, full_name: name } })
  return { from: () => b }
}
const call = (saId: string) => SaCoachingPage({ params: Promise.resolve({ saId }) })

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionViewPage.mockResolvedValue(undefined)
  requireSaOrAdminPage.mockResolvedValue({ isAdmin: true, roles: [] })
  createClient.mockImplementation(async () => stubClient())
})
afterEach(cleanup)

describe('CI SA coaching page: gates', () => {
  // MUTATION: remove the `if (!UUID_RE.test(saId)) notFound()` line -> red
  it.each([['abc'], ['../x'], ["1' or 1=1"], ['3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b1'], ['']])(
    'malformed id %j ⇒ notFound is thrown and no client, role check or coaching read happens',
    async (bad) => {
      await expect(call(bad)).rejects.toMatchObject({ digest: expect.stringMatching(/404|NOT_FOUND/) })
      expect(createClient).not.toHaveBeenCalled()
      expect(requireSaOrAdminPage).not.toHaveBeenCalled()
      expect(getSaCoaching).not.toHaveBeenCalled()
    },
  )
  it('a section-view denial wins first (the id check never runs ahead of the section gate)', async () => {
    requireSectionViewPage.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/x;307;' }))
    await expect(call('abc')).rejects.toMatchObject({ digest: expect.stringMatching(/NEXT_REDIRECT/) })
    expect(createClient).not.toHaveBeenCalled()
  })
  // MUTATION: remove `await requireSaOrAdminPage()` -> red
  it('a supervisor is refused by the page gate (Forbidden), before any query', async () => {
    requireSaOrAdminPage.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    await expect(call(GOOD)).rejects.toThrow(/Forbidden/)
    expect(createClient).not.toHaveBeenCalled()
  })
})

describe('CI SA coaching page: render', () => {
  it('a valid uuid (any case) renders the header with the SA name, the back link and the section for that SA', async () => {
    render(await call(GOOD.toUpperCase()))
    expect(screen.getByRole('heading', { name: 'Ana Reyes — AI coaching (Critical Incidents)' })).toBeTruthy()
    expect(screen.getByTestId('back').getAttribute('href')).toBe('/dashboard/reports/securityassistant/critical-incident/stats')
    expect(screen.getByTestId('section').getAttribute('data-sa')).toBe(GOOD.toUpperCase())
  })
  it('an unknown SA still renders (denied and missing look the same) with a neutral name', async () => {
    createClient.mockImplementation(async () => stubClient(null))
    render(await call(GOOD))
    expect(screen.getByRole('heading', { name: 'Unknown SA — AI coaching (Critical Incidents)' })).toBeTruthy()
  })
})
