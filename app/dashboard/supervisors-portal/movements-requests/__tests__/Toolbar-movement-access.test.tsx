import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

const open = vi.fn()
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
// The toolbar reads `?file=` (Guard Guide deep link) through useUrlParams, which needs the app router.
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/supervisors-portal/movements-requests',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}))

import Toolbar from '../Toolbar'

const props = { viewerIsAdmin: true, scopeIds: ['d1'], detachments: [{ id: 'd1', name: 'Det 1' }] }

beforeEach(() => open.mockReset())

describe('Movements & Requests toolbar — movement access', () => {
  it('shows both buttons by default and leaves the request modal unlocked', () => {
    render(<Toolbar {...props} />)
    expect(screen.getByText('New Guard Movement')).toBeTruthy()
    fireEvent.click(screen.getByText('New Guard Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: false })
  })

  it('hides New Guard Movement for an admin without Deployment edit and pins the request modal', () => {
    render(<Toolbar {...props} canFileMovements={false} />)
    expect(screen.queryByText('New Guard Movement')).toBeNull()
    fireEvent.click(screen.getByText('New Guard Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true })
  })
})
