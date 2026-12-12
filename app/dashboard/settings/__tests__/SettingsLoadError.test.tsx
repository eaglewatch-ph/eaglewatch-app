import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: toastDismiss } }))

import SettingsLoadError from '../SettingsLoadError'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.restoreAllMocks(); refresh.mockClear(); toastError.mockClear(); toastDismiss.mockClear() })

describe('SettingsLoadError', () => {
  it('is an alert with the given title, the nothing-was-changed line and a Reload button', () => {
    render(<SettingsLoadError title="Couldn't load your display settings." />)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain("Couldn't load your display settings.")
    expect(alert.textContent).toMatch(/nothing was changed/i)
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
  })

  it('Reload refreshes the route once', async () => {
    render(<SettingsLoadError title="x" />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBe(1)
  })

  it('Reload while the server is unreachable does not refresh, shows the connection-lost toast and re-enables the button', async () => {
    ping.setReachable(false)
    render(<SettingsLoadError title="x" />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Reload' }) as HTMLButtonElement).disabled).toBe(false))
  })
})
