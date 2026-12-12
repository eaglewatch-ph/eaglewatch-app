import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// The portal grid view has a "Licences" pill that NAVIGATES to tab=licences (a separate server-read list) and drops this view's own filters.
const h = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(''), writeParams: h.write }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../actions', () => ({ withdrawDoc201Renewal: vi.fn() }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))

import ExpiringFilesView from '../ExpiringFilesView'

const FRESHNESS = { newestImport: null, newestFileDate: null, types: [], lagging: [] }

describe('ExpiringFilesView Licences pill', () => {
  it('writes tab=licences (a navigating write) and clears the grid view filters', () => {
    render(
      <ExpiringFilesView
        expiredRows={[]} expiringRows={[]} renewedRows={[]} pendingRows={[]} pendingKeys={[]} canSubmit freshness={FRESHNESS as never}
        today="2026-11-14" isAdmin={false} initialTab="expiring" highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId={null}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Licences' }))
    expect(h.write).toHaveBeenCalledTimes(1)
    const sp = new URLSearchParams('guard=g&q=abc&doc=nbi&src=import&types=a&det=D1')
    h.write.mock.calls[0][0](sp)
    expect(h.write.mock.calls[0][1]).toBeUndefined() // not shallow: the server reads tab
    expect(sp.get('tab')).toBe('licences')
    for (const k of ['guard', 'q', 'doc', 'src', 'types']) expect(sp.has(k)).toBe(false)
    expect(sp.get('det')).toBe('D1')
  })
})
