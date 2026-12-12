// A Deployment-view-only admin may file requests but the server refuses movements
// (requireSectionEdit('deployment') in lib/movements/submit.ts), so the queue's "New Request" opens the modal pinned
// to requests; an editor keeps the Movement⇄Request toggle.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const open = vi.fn()
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ push: vi.fn(), hrefFor: () => '?' }) }))
// The shell is heavy and irrelevant here; render only the header action the client hands it.
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: ({ config }: { config: { headerAction: React.ReactNode } }) => <div>{config.headerAction}</div>,
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('../actions', () => ({
  approveRequest: vi.fn(), flagRequest: vi.fn(), unflagRequest: vi.fn(), bulkTransitionRequests: vi.fn(),
}))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: vi.fn(), unapproveRequest: vi.fn() }))
vi.mock('../export-actions', () => ({ exportGuardRequestRows: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import GuardRequestClient from '../GuardRequestClient'

const base = {
  sections: [], metrics: [], initialQ: '', initialType: null, initialDetachment: null,
  perPage: 10, exportParams: {}, sortRaw: null,
}

afterEach(() => { cleanup(); open.mockReset() })

describe('Guard Requests queue — New Request', () => {
  it('pins the modal to requests for a viewer without Deployment edit', () => {
    render(<GuardRequestClient {...base} canEdit={false} />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true })
  })

  it('fails closed (locked) when canEdit is omitted', () => {
    render(<GuardRequestClient {...base} />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ lockKind: true })
  })

  it('leaves the toggle available to an editor', () => {
    render(<GuardRequestClient {...base} canEdit />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: false })
  })
})
