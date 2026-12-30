import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }))

import CheckAgain from '../CheckAgain'

// The redirect of an account that became active is middleware's (/pending, status 'active'): the button's part is to ask the server.
const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => { refresh.mockReset(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('Account Pending "Check again"', () => {
  // Failure caught: an approved person presses the button and the server is never asked, or nothing tells them they are still waiting.
  it('re-reads the page once per tap and says so when still waiting', async () => {
    render(<CheckAgain />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })) })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('Still waiting for an admin.')
  })

  // Failure caught: on a slow connection the tap looks ignored (an enabled "Check again", no feedback) until the server probe answers.
  it('says Checking from the tap, before the server has answered', async () => {
    let answer = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = () => resolve({ ok: true, status: 204 }) })))
    render(<CheckAgain />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })) })
    expect((screen.getByRole('button', { name: 'Checking…' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { answer() })
    expect((screen.getByRole('button', { name: 'Check again' }) as HTMLButtonElement).disabled).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: coming back to the tab does nothing, or keeps re-reading in a loop.
  it('checks once per return to the tab, never while hidden', async () => {
    render(<CheckAgain />)
    await act(async () => { setVisibility('hidden') })
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { setVisibility('visible') })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
