// The [id] page shows the payroll_submitted refusal that deleteSASoundoff
// redirects to (a thrown Error would be redacted in production).
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const RECORD = {
  id: 'r1', sa_id: 'sa1', submitted_by: 'u1', status: 'on_duty', type: 'start', shift: 'DS',
  submitted_at: '2026-05-10T03:00:00Z', latitude: null, longitude: null, photo_url: null, cities: null,
  sa: { full_name: 'Juan Dela Cruz', photo_url: null, area: null },
}

// The SA's surrounding sound-offs (read for the delete warning): this Start, then its End.
const TIMELINE = vi.hoisted(() => ({ rows: [] as { id: string; type: string; submitted_at: string }[] }))

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ isAdmin: false, userId: 'u1' }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'gte', 'lte', 'order']) b[m] = () => b
      b.single = async () => ({ data: RECORD })
      b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: TIMELINE.rows, error: null }).then(res)
      return b
    },
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null }) }) },
  }),
}))
vi.mock('@/components/ConfirmDeleteForm', () => ({ default: ({ message }: { message: string }) => <div data-testid="delete-form">{message}</div> }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/components/TamperRiskBadge', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../StaticMap', () => ({ default: () => null }))
vi.mock('../actions', () => ({ deleteSASoundoff: vi.fn() }))
// the correction history has its own suite (detail-page-corrections.test.tsx)
vi.mock('@/lib/sa-payroll/corrections/history', () => ({ loadCorrectionHistoryFor: async () => ({ ok: true, items: [] }) }))
vi.mock('../[id]/MergeDutyButton', () => ({ default: () => <div>merge-button</div> }))

import Page from '../[id]/page'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'

const params = Promise.resolve({ id: 'r1' })

describe('sound-off detail page — payroll_submitted banner', () => {
  it('shows the "Not deleted" alert for ?blocked=payroll_submitted', async () => {
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'payroll_submitted' }) }))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toMatch(/Not deleted\./)
    expect(alert.textContent).toMatch(/already submitted/)
    expect(alert.textContent).toMatch(/send the period back/)
  })

  it('an admin refusal names the settled period in 4a\'s copy (?blocked=payroll_submitted&periods=0926)', async () => {
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'payroll_submitted', periods: '0926' }) }))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Not deleted.')
    expect(alert.textContent).toContain('Period 0926 is already submitted — send it back first.')
  })

  it('a hostile periods param is never rendered; the generic text shows instead', async () => {
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'payroll_submitted', periods: '<img src=x onerror=alert(1)>' }) }))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).not.toContain('<img')
    expect(alert.textContent).toMatch(/send the period back first/)
  })

  it('shows a fixed alert for ?blocked=trash_failed (a conflict or unconfirmed admin Trash)', async () => {
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'trash_failed' }) }))
    expect(screen.getByRole('alert').textContent).toMatch(/Not deleted\. Couldn.t move this sound-off to Trash/)
  })

  it('shows the "Couldn\'t check" alert for ?blocked=payroll_unknown', async () => {
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'payroll_unknown' }) }))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toMatch(/Not deleted\./)
    expect(alert.textContent).toContain(SUBMITTED_WINDOW_UNKNOWN)
  })

  it('shows no alert without the param, or with an unknown value', async () => {
    render(await Page({ params, searchParams: Promise.resolve({}) }))
    expect(screen.queryByRole('alert')).toBeNull()
    render(await Page({ params }))
    expect(screen.queryByRole('alert')).toBeNull()
    render(await Page({ params, searchParams: Promise.resolve({ blocked: 'other' }) }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('sound-off detail page — delete warning', () => {
  it('says the End of Duty would be left without a duty when this Start is deleted', async () => {
    TIMELINE.rows = [
      { id: 'r1', type: 'start', submitted_at: RECORD.submitted_at },
      { id: 'e1', type: 'end', submitted_at: '2026-05-10T12:00:00Z' },
    ]
    render(await Page({ params }))
    const form = screen.getByTestId('delete-form')
    expect(form.textContent).toMatch(/It moves to Trash/)
    expect(form.textContent).toMatch(/Its End of Duty \(May 10, 2026,? 8:00 PM\) will then belong to no duty\./)
    expect(screen.queryByText('merge-button')).toBeNull() // not an admin
  })

  it('keeps the plain message when the delete changes no other duty', async () => {
    TIMELINE.rows = [{ id: 'r1', type: 'start', submitted_at: RECORD.submitted_at }]
    render(await Page({ params }))
    expect(screen.getByTestId('delete-form').textContent).toBe('Delete this sound-off? It moves to Trash — a super-admin can restore it.')
  })
})
