import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The guest Wi-Fi password is read from WIFI_GUEST_PASSWORD, never from the source tree (this repo is published).
// Failure caught: (unset) the poster still printing a QR with a blank or stale password, or (set) the QR payload
// losing the SSID/password pair a phone camera needs to join.
const qr = vi.hoisted(() => ({ toString: vi.fn(), toDataURL: vi.fn() }))
vi.mock('qrcode', () => ({ default: qr }))
vi.mock('../WifiQrPanel', () => ({ default: ({ ssid }: { ssid: string }) => <div data-testid="poster">{ssid}</div> }))

import Page from '../page'

beforeEach(() => {
  vi.clearAllMocks()
  qr.toString.mockResolvedValue('<svg/>')
  qr.toDataURL.mockResolvedValue('data:image/png;base64,AAAA')
})
afterEach(() => { cleanup(); vi.unstubAllEnvs() })

describe('wifi-qr page', () => {
  it.each(['', '   '])('shows the not-set-up notice and no QR when the password is %j', async (value) => {
    vi.stubEnv('WIFI_GUEST_PASSWORD', value)
    render(await Page())
    expect(screen.getByText("The guest Wi-Fi password isn't set up yet. Ask the system owner to add it.")).toBeTruthy()
    expect(screen.queryByTestId('poster')).toBeNull()
    expect(qr.toString).not.toHaveBeenCalled()
  })

  it('builds the QR payload from the SSID and the env password', async () => {
    vi.stubEnv('WIFI_GUEST_PASSWORD', 'test-pass')
    render(await Page())
    expect(screen.getByTestId('poster').textContent).toBe('EWI_Guest')
    expect(qr.toString.mock.calls[0][0]).toBe('WIFI:T:WPA;S:EWI_Guest;P:test-pass;;')
  })
})
