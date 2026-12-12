import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// The chase lists include supervisors / SAs / office staff on purpose (#1762); each one carries a small role pill so they do not read as guards.
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(), writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('@/components/guards/GuardThumbnail', () => ({ default: () => null, GuardThumbnail: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

import ChaseGrid from '@/components/doc201/ChaseGrid'

const person = (id: string, name: string, employeeType: string | null) => ({
  guard: { id, fullName: name, guardCode: `G-${id}`, position: null, employeeType, detachmentId: 'd1', detachmentName: 'Det One' },
  cells: { nbi_clearance: { expiry: '2026-10-01', state: 'expired', daysUntil: -39 } },
  expiredCount: 1, expiringCount: 0, worstOverdue: -39, soonestDue: Infinity, missingKeys: [], missingCount: 0, pendingKeys: [],
}) as never

describe('ChaseGrid role tag', () => {
  it('tags supervisor, SA and office names and leaves guards and unknown types untagged', () => {
    render(
      <ChaseGrid
        rows={[
          person('1', 'Guard Gil', 'guard'),
          person('2', 'Super Sam', 'supervisor'),
          person('3', 'Assistant Ada', 'sa'),
          person('4', 'Office Olga', 'office'),
          person('5', 'Unknown Uma', null),
        ]}
        isAdmin
      />,
    )
    // The grid renders each guard twice (desktop table + mobile cards), so check every occurrence of a name.
    const tagsNextTo = (name: string) => screen.getAllByText(name).map((n) => n.parentElement?.querySelector('[data-testid="staff-tag"]')?.textContent ?? null)
    expect(tagsNextTo('Super Sam')).toEqual(['Supervisor', 'Supervisor'])
    expect(tagsNextTo('Assistant Ada')).toEqual(['SA', 'SA'])
    expect(tagsNextTo('Office Olga')).toEqual(['Office', 'Office'])
    expect(tagsNextTo('Guard Gil')).toEqual([null, null])
    expect(tagsNextTo('Unknown Uma')).toEqual([null, null])
    expect(screen.getAllByTestId('staff-tag')).toHaveLength(6)
  })
})
