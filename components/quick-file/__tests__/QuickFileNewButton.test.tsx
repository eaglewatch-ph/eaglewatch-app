import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const open = vi.fn()
vi.mock('../use-quick-file', () => ({ useQuickFile: () => ({ open }) }))

import QuickFileNewButton from '../QuickFileNewButton'

afterEach(() => { cleanup(); open.mockReset() })

describe('QuickFileNewButton — lockKind', () => {
  it('forwards lockKind so a view-only Deployment admin gets the modal pinned to requests', () => {
    render(<QuickFileNewButton kind="request" label="New Request" lockKind />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open).toHaveBeenCalledWith({ kind: 'request', lockKind: true, audience: 'admin', scope: { mode: 'admin' } })
  })

  it('leaves the modal unlocked for an editor (lockKind false)', () => {
    render(<QuickFileNewButton kind="request" label="New Request" lockKind={false} />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: false })
  })

  it('stays unlocked by default', () => {
    render(<QuickFileNewButton kind="request" label="New Request" />)
    fireEvent.click(screen.getByText('New Request'))
    expect(open.mock.calls[0][0].lockKind).toBeFalsy()
  })
})
