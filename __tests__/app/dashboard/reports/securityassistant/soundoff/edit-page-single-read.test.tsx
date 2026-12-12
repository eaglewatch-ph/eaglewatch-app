// @vitest-environment jsdom
// The Edit sound-off page builds the form's values AND the optimistic-concurrency version from ONE admin-client row, so a save that lands
// between two reads can never pair a fresh version with stale values. A version-less read fails closed (empty version -> the action refuses).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOTFOUND') } }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => undefined) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: vi.fn(async () => ({ isAdmin: true, userId: 'u-1' })) }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))

const formProps = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/soundoff/[id]/edit/EditSASoundoffForm', () => ({
  default: (p: Record<string, unknown>) => { formProps(p); return <div data-testid="form" /> },
}))

// Session client: the ownership/visibility row (STALE values) and the detachment cities.
const SESSION_ROW = { id: 's-1', submitted_by: 'u-1', status: 'on_duty', type: 'start', shift: 'DS', cities: ['Old City'], submitted_at: '2026-10-19T00:00:00+00:00', sa: { full_name: 'Test SA' } }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'not', 'neq', 'order']) c[m] = () => c
      c.single = async () => ({ data: SESSION_ROW, error: null })
      c.then = (resolve: (r: unknown) => unknown) => resolve({ data: table === 'detachments' ? [{ city: 'Old City' }] : [], error: null })
      return c
    },
  })),
}))

// Admin client: ONE select that must carry both the editable fields and the version.
const adminSelect = vi.fn()
let adminResult: { data: unknown; error: unknown; status?: number } | Error = { data: null, error: null }
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      c.select = (cols: string) => { adminSelect(cols); return c }
      c.eq = () => c
      c.is = () => c
      c.maybeSingle = async () => { if (adminResult instanceof Error) throw adminResult; return adminResult }
      return c
    },
  }),
}))

import EditSASoundoffPage from '@/app/dashboard/reports/securityassistant/soundoff/[id]/edit/page'

async function renderPage() {
  const ui = await EditSASoundoffPage({ params: Promise.resolve({ id: 's-1' }) })
  render(ui)
  return formProps.mock.calls[0][0] as Record<string, unknown>
}

describe('Edit sound-off page: values and version come from the same row', () => {
  beforeEach(() => { formProps.mockClear(); adminSelect.mockClear() })
  afterEach(() => cleanup())

  it('reads the editable fields and the version in a single admin select, and renders the form from that row', async () => {
    adminResult = { data: { status: 'on_duty', type: 'end', shift: 'NS', cities: ['New City'], submitted_at: '2026-10-19T00:00:00+00:00', version: 'v-fresh' }, error: null }
    const p = await renderPage()
    expect(adminSelect).toHaveBeenCalledTimes(1)
    const cols = String(adminSelect.mock.calls[0][0])
    for (const c of ['status', 'type', 'shift', 'cities', 'submitted_at', 'version:sa_soundoff_edit_version']) expect(cols).toContain(c)
    // the fresh row wins over the (stale) session row, so the version always describes the values shown
    expect(p).toMatchObject({ initialEntryType: 'end', initialShift: 'NS', initialCities: ['New City'], version: 'v-fresh' })
  })

  it.each([
    ['no version on the row', { data: { status: 'on_duty', type: 'end', shift: 'NS', cities: ['New City'], submitted_at: 'x' }, error: null }],
    ['an error result', { data: null, error: { message: 'boom' } }],
    ['a network failure (status 0)', { data: null, error: null, status: 0 }],
    ['a thrown read', new Error('network')],
  ] as const)('fails closed (empty version, so the action refuses to save) on %s', async (_n, res) => {
    adminResult = res as typeof adminResult
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const p = await renderPage()
    expect(p.version).toBe('')
    // never a fresh-row value paired with the empty token: the form falls back to the session-read values
    expect(p).toMatchObject({ initialEntryType: 'start', initialShift: 'DS', initialCities: ['Old City'] })
  })
})
