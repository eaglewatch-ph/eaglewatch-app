import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ readParams: () => new URLSearchParams(''), writeParams: vi.fn() }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../actions', () => ({ withdrawDoc201Renewal: vi.fn() }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))

import ExpiringFilesView from '../ExpiringFilesView'

const FRESHNESS = { newestImport: null, newestFileDate: null, types: [], lagging: [] }
const renewedRow = {
  guard: { id: 'g-1', fullName: 'Quiet Guard', guardCode: 'Q1', position: null, detachmentId: 'd-1', detachmentName: 'Alpha' },
  docKey: 'nbi_clearance', oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02',
  createdAt: '2026-11-02T01:00:00Z', source: 'import',
}
const copyRow = {
  employee_id: 'g-1', doc_key: 'nbi_clearance', lane: 'current', lane_state: 'active', soft_state: 'present',
  possession: 'none', deadline: 'none', submission_id: null, is_expired: false,
}

describe('ExpiringFilesView Newly Renewed copy badges', () => {
  it('shows the soft / hard badges of a renewed document for a guard who is on no other list', () => {
    render(
      <ExpiringFilesView
        expiredRows={[]} expiringRows={[]} renewedRows={[renewedRow] as never} pendingRows={[]} pendingKeys={[]}
        copyByCell={{ 'g-1:nbi_clearance': [copyRow] as never }}
        canSubmit={false} freshness={FRESHNESS as never} today="2026-11-09" isAdmin={false} initialTab="renewed"
        highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId={null}
      />,
    )
    expect(screen.getByTestId('soft-badge')).toBeTruthy()
    expect(screen.getByTestId('hard-badge-current')).toBeTruthy()
  })
})
