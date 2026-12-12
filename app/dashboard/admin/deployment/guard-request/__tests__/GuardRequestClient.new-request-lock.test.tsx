// A Deployment-view-only admin may file requests but the server refuses movements
// (requireSectionEdit('deployment') in lib/movements/submit.ts), so the page heading's "New Request" opens the modal pinned
// to requests; an editor keeps the Movement⇄Request toggle.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const open = vi.fn()
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('../export-actions', () => ({ exportGuardRequestRows: vi.fn() }))

import { GuardRequestNewButton } from '../GuardRequestHeadingActions'

afterEach(() => { cleanup(); open.mockReset() })

describe('Guard Requests page heading — New Request', () => {
  it('pins the modal to requests for a viewer without Deployment edit', () => {
    render(<GuardRequestNewButton canEdit={false} />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true })
  })

  it('fails closed (locked) when canEdit is omitted', () => {
    render(<GuardRequestNewButton />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ lockKind: true })
  })

  it('leaves the toggle available to an editor', () => {
    render(<GuardRequestNewButton canEdit />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: false })
  })
})
