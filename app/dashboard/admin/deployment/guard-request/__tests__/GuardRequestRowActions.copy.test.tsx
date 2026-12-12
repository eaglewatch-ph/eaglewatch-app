// @vitest-environment jsdom
// A blocked clipboard on "Copy details" told the admin with a native alert() (a browser dialog the design rules forbid); it is a toast now.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import GuardRequestRowActions from '../GuardRequestRowActions'

const ROW = {
  id: 'r1', request_type: 'vacation_leave', status: 'pending', guard_full_name: 'Juan Dela Cruz', detachment_name: 'Det One',
  start_date: '2026-12-20', end_date: '2026-12-22', reason: null, submitted_by_name: 'Sup One',
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('GuardRequestRowActions copy', () => {
  it('a blocked clipboard shows a toast, never a native alert', async () => {
    const alertSpy = vi.fn()
    vi.stubGlobal('alert', alertSpy)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true })
    render(<GuardRequestRowActions row={ROW as never} dispatch={vi.fn()} />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Request actions' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /copy details/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed. Your browser may not allow clipboard access.'))
    expect(alertSpy).not.toHaveBeenCalled()
  })
})
