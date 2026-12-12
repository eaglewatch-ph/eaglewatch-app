// Review Focus (Task 8): a loaded-but-empty day is tickable ("No visits"); a failed visits load is NOT ("Couldn't load visits for this day").
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))
vi.mock('next/link', () => ({ default: ({ href, children }: any) => <a href={href}>{children}</a> }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/sa-payroll/grid-builder', () => { throw new Error('the day page must not use the non-strict grid') })
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day-review-actions', () => ({ tickSaPayrollDays: vi.fn(), untickSaPayrollDay: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => ({
    userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
    classifications: ['operations'], managerClassifications: [], restrictions: new Set<string>(),
  })),
}))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set(['emp-1']) })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const q: any = {
        select: () => q, eq: () => q,
        maybeSingle: async () => ({
          data: {
            id: 'dmc-1', sa_id: 'emp-2', review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
            payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-03' },
          },
          error: null,
        }),
      }
      return q
    },
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({})) }))
const loadStrict = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedgerStrict: loadStrict }))
const loadVisits = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: loadVisits }))
const loadReviews = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ loadDayReviewsForDmc: loadReviews }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadReviewerNames: vi.fn(async () => ({})) }))

// DayExtras is an async server component (React's client test renderer cannot render it); its own test is DayExtras.test.tsx.
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/DayExtras', () => ({ default: () => null }))

import SaPayrollDayPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/page'

const EMPTY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} }
async function renderDay() {
  render(await SaPayrollDayPage({ params: Promise.resolve({ id: 'dmc-1', date: '2026-05-02' }) }))
}

describe('day page: empty-but-loaded vs failed', () => {
  beforeEach(() => {
    loadStrict.mockReset(); loadVisits.mockReset(); loadReviews.mockReset(); loadReviews.mockResolvedValue([])
    loadStrict.mockResolvedValue({ summary: EMPTY, fingerprint: 'fp' })
  })

  it('zero rows: "No visits" and "No sound-offs" render and "Mark day reviewed" is ENABLED', async () => {
    loadVisits.mockResolvedValue({ ok: true, byDay: new Map() })
    await renderDay()
    expect(screen.getByText('No visits')).toBeInTheDocument()
    expect(screen.getByText('No sound-offs')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark day reviewed' })).toBeEnabled()
  })
  it('loadDayVisits { ok: false }: "Couldn\'t load visits for this day" and the button is DISABLED', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    await renderDay()
    // each visit-backed section shows its OWN line (exact wording), once
    expect(within(screen.getByRole('region', { name: 'Visits' })).getByText("Couldn't load visits for this day")).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Other activities and critical incidents' })).getByText("Couldn't load activities for this day")).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Sound-offs' })).getByText("Couldn't load sound-offs for this day")).toBeInTheDocument()
    expect(screen.queryByText('No visits')).toBeNull()
    expect(screen.queryByText('No sound-offs')).toBeNull()
    // the bar repeats the reason once; the pay section (strict ledger ok) still loads
    const bar = screen.getByRole('region', { name: 'Day review' })
    expect(within(bar).getByText("Couldn't load visits for this day")).toBeInTheDocument()
    expect(within(bar).getByRole('button', { name: 'Mark day reviewed' })).toBeDisabled()
    expect(screen.getAllByText("Couldn't load visits for this day")).toHaveLength(2)
  })
  it('a source failed but I had ticked the day: the disabled bar still says "Reviewed by you", not "Mark day reviewed"', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    loadReviews.mockResolvedValue([{ dmcId: 'dmc-1', workDate: '2026-05-02', reviewedBy: 'user-1', reviewedAt: '2026-05-02T06:14:00.000Z', dayFingerprint: 'x', dayFingerprintVersion: 1 }])
    await renderDay()
    const bar = screen.getByRole('region', { name: 'Day review' })
    expect(within(bar).getByText(/Reviewed by you/)).toBeInTheDocument()
    expect(within(bar).queryByRole('button', { name: 'Mark day reviewed' })).toBeNull()
    expect(within(bar).getByRole('button', { name: 'Undo' })).toBeDisabled()
  })
  it('the page offers ONE "Next unreviewed day" link (the bar\'s), and the heading carries the weekday', async () => {
    loadVisits.mockResolvedValue({ ok: true, byDay: new Map() })
    await renderDay()
    expect(screen.getAllByRole('link', { name: /Next unreviewed day/ })).toHaveLength(1)
    expect(within(screen.getByRole('region', { name: 'Day review' })).getByRole('link', { name: /Next unreviewed day/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Sat, May 2')
  })
})
