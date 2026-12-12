import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))

const loadTravelRows = vi.fn()
vi.mock('@/lib/accessibility/travel-loader', () => ({ loadTravelRows: (...a: unknown[]) => loadTravelRows(...a) }))
vi.mock('@/components/detachment/DetachmentCommuteDistribution', () => ({
  DetachmentCommuteDistribution: () => <div data-testid="grade-bar" />,
}))

const loadDetachmentDocRows = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/expiring-files/overview/queries', () => ({
  loadDetachmentDocRows: (...a: unknown[]) => loadDetachmentDocRows(...a),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canViewSection: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/supabase/server', () => ({
  // The client itself must NOT be thenable (`await createClient()` would unwrap it); only the query chain is.
  createClient: vi.fn(async () => {
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.then = (res: (v: unknown) => unknown) => res({ count: 2 })
    return { from: () => chain }
  }),
}))

import { DetachmentCommuteSummaryCard } from '../DetachmentCommuteSummaryCard'
import Doc201RollupCard from '../Doc201RollupCard'
import GlanceCell from '../GlanceCell'

beforeEach(() => {
  loadTravelRows.mockResolvedValue({
    stats: { totalCount: 10, gradedCount: 8, coveragePct: 80, medianMinutes: 45, longCommutePct: 10, flaggedCount: 1, distribution: [] },
  })
  loadDetachmentDocRows.mockResolvedValue({ expired: [{ expiredCount: 2 }], expiring: [{}, {}, {}] })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('GlanceCell', () => {
  it('renders value, label, sub and a link when href is given', () => {
    render(<GlanceCell label="Open GRs" value="2" sub="pending/flagged" status="amber" href="/x" />)
    const a = screen.getByRole('link')
    expect(a.getAttribute('href')).toBe('/x')
    expect(a.textContent).toContain('2')
    expect(a.textContent).toContain('Open GRs')
    expect(a.textContent).toContain('pending/flagged')
  })
  it('a linked tile is a 44px tap target with centred content', () => {
    render(<GlanceCell label="Open GRs" value="2" href="/x" />)
    const cls = screen.getByRole('link').className.split(/\s+/)
    expect(cls).toContain('min-h-[44px]')
    expect(cls).toContain('md:min-h-0')
    expect(cls).toContain('justify-center')
  })
})

describe('Roster commute group', () => {
  it('keeps the headline numbers, hides the grade bar behind "Show grades", and its link is a tap target', async () => {
    render((await DetachmentCommuteSummaryCard({ detachmentId: 'd1' }))!)
    expect(screen.getByText('Median one-way')).toBeTruthy()
    const details = screen.getByText('Show grades').closest('details')!
    expect(details.hasAttribute('open')).toBe(false)
    expect(details.querySelector('[data-testid="grade-bar"]')).not.toBeNull()
    expect(screen.getByRole('link', { name: /View travel grades/ }).className).toContain('min-h-[44px]')
  })
  it('the "Show grades" disclosure has a visible cue: a chevron that rotates open and a Hide label', async () => {
    render((await DetachmentCommuteSummaryCard({ detachmentId: 'd1' }))!)
    const details = screen.getByText('Show grades').closest('details')!
    expect(details.className.split(/\s+/)).toContain('group')
    const summary = details.querySelector('summary')!
    const chevron = summary.querySelector('svg')!
    expect(chevron.getAttribute('class')).toContain('group-open:rotate-90')
    expect(chevron.getAttribute('aria-hidden')).toBe('true')
    // The label flips with the open state (CSS group-open), so both strings are present, one hidden at a time.
    expect(screen.getByText('Show grades').className).toContain('group-open:hidden')
    expect(screen.getByText('Hide grades').className).toContain('group-open:inline')
  })
  it('renders nothing for a site with no assigned guards', async () => {
    loadTravelRows.mockResolvedValue({ stats: { totalCount: 0 } })
    expect(await DetachmentCommuteSummaryCard({ detachmentId: 'd1' })).toBeNull()
  })
})

describe('201 Documents group', () => {
  it('shows expired / expiring / renewals and a tap-target "View 201 files" link', async () => {
    render((await Doc201RollupCard({ detachmentId: 'd1' }))!)
    expect(screen.getByText('Expired 201 docs')).toBeTruthy()
    expect(screen.getByText('Renewals awaiting review')).toBeTruthy()
    expect(screen.getByRole('link', { name: /View 201 files/ }).className).toContain('min-h-[44px]')
  })
})
