// @vitest-environment jsdom
// A blocked clipboard on "Copy details" told the admin with a native alert() (a browser dialog the design rules forbid); it is a toast now.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import { RequestMainAction, RequestMenu } from '../GuardRequestRowActions'

const API = { busyAction: () => undefined, locked: () => false, onAct: vi.fn() }

const ROW = {
  id: 'r1', request_type: 'vacation_leave', status: 'pending', guard_full_name: 'Juan Dela Cruz', detachment_name: 'Det One',
  start_date: '2026-12-20', end_date: '2026-12-22', reason: null, submitted_by_name: 'Sup One',
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('RequestMenu copy', () => {
  it('a blocked clipboard shows a toast, never a native alert', async () => {
    const alertSpy = vi.fn()
    vi.stubGlobal('alert', alertSpy)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true })
    render(<RequestMenu row={ROW as never} canEdit api={API} />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Action ··· for Juan Dela Cruz' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /copy details/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed. Your browser may not allow clipboard access.'))
    expect(alertSpy).not.toHaveBeenCalled()
  })
})

describe('a pending transfer row', () => {
  // Failure caught: the main button read Approve, but approveRequest refuses a transfer without a destination, so the click could never succeed.
  it('offers Open request as its main action and no Approve anywhere (the menu included)', async () => {
    const transfer = { ...ROW, request_type: 'transfer' }
    render(<><RequestMainAction row={transfer as never} canEdit api={API} /><RequestMenu row={transfer as never} canEdit api={API} /></>)
    expect(screen.getByRole('link', { name: 'Open request of Juan Dela Cruz' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Action ··· for Juan Dela Cruz' }), { key: 'Enter' })
    await screen.findByRole('menuitem', { name: 'Cancel' })
    expect(screen.queryByRole('menuitem', { name: 'Approve' })).toBeNull()
  })
})
