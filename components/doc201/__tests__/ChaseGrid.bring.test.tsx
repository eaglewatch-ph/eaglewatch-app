import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// The admin chase list shows the same thing as the printed pack (owner decision 2026-11-12, screen = pack): no "Bring original" notes under
// a guard's name, while the "Hard copies to bring" link keeps the originals one click away.
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(), writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('@/components/guards/GuardThumbnail', () => ({ default: () => null, GuardThumbnail: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

import ChaseGrid from '@/components/doc201/ChaseGrid'

const guard = (id: string, name: string) => ({
  guard: { id, fullName: name, guardCode: `G-${id}`, position: null, detachmentId: 'd1', detachmentName: 'Det One' },
  cells: { nbi_clearance: { expiry: '2026-10-01', state: 'expired', daysUntil: -39 } },
  expiredCount: 1, expiringCount: 0, worstOverdue: -39, soonestDue: Infinity, missingKeys: [], missingCount: 0, pendingKeys: [],
}) as never

describe('ChaseGrid has no bring-original notes', () => {
  it('prints no "Bring original" text for a guard row, and still links the per-detachment checklist', () => {
    const href = '/dashboard/admin/deployment/expiring-files/bring-originals/pdf?det=d1'
    const { container } = render(<ChaseGrid rows={[guard('g1', 'Ana Cruz'), guard('g2', 'Ben Lim')]} isAdmin bringOriginalsHref={href} />)
    expect(screen.getAllByText('Ana Cruz').length).toBeGreaterThan(0)
    expect(container.textContent).not.toContain('Bring original')
    expect(screen.queryAllByTestId('bring-original-note')).toHaveLength(0)
    expect(screen.getByText('Hard copies to bring').getAttribute('href')).toBe(href)
  })
})
