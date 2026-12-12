import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The add page: without a guard (or when the guard read fails) it says what happened instead of bouncing to the list.
const db = vi.hoisted(() => ({
  canEdit: true,
  emp: { data: null, error: null } as { data: unknown; error: unknown },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) q[m] = () => q
      q.maybeSingle = () => Promise.resolve(db.emp)
      q.single = () => Promise.resolve({ data: null, error: null })
      return q
    },
  }),
}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}), getAuthUser: async () => null }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => db.canEdit }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: async () => true }))
vi.mock('../../load-label-options', () => ({ loadNctLabelOptions: async () => ({ options: [], degraded: false }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-12' }))
vi.mock('../../NonConformingTagForm', () => ({ default: () => <div data-testid="form" /> }))
vi.mock('../../actions', () => ({ createNonConformingTag: vi.fn() }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import Page from '../page'

const EMP_ID = '33333333-3333-4333-8333-333333333333'
const render = async (employee?: string) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ employee }) }))

describe('Add Non-Conforming Tag page', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.canEdit = true
    db.emp = { data: { id: 'e1', full_name: 'Guard One', guard_code: 'G1' }, error: null }
  })

  it('without a guard it explains where to add a tag, not a silent redirect', async () => {
    // The silent redirect to the list left staff wondering why the Add link did nothing.
    const html = await render()
    expect(html).toContain('To add a tag, open the guard&#x27;s profile.')
    expect(html).not.toContain('data-testid="form"')
  })

  it('a failed guard read shows the load-failed alert, not a redirect', async () => {
    db.emp = { data: null, error: { message: 'boom' } }
    expect(await render(EMP_ID)).toContain('role="alert"')
  })

  it('a guard that does not exist says so', async () => {
    db.emp = { data: null, error: null }
    expect(await render(EMP_ID)).toContain('We couldn&#x27;t find that guard')
  })

  it('a malformed guard id says the guard was not found, not the connection alert', async () => {
    // A malformed id errors in the database; the alert's Retry could never work for it.
    db.emp = { data: null, error: { message: 'invalid input syntax for type uuid' } }
    const html = await render('not-a-uuid')
    expect(html).toContain('We couldn&#x27;t find that guard')
    expect(html).not.toContain('role="alert"')
  })

  it('allow: with a guard the form shows', async () => {
    expect(await render(EMP_ID)).toContain('data-testid="form"')
  })

  it('deny: a viewer who cannot edit is still redirected to the list (#900)', async () => {
    db.canEdit = false
    await expect(render(EMP_ID)).rejects.toThrow('REDIRECT /dashboard/admin/non-conforming-tags')
  })
})
