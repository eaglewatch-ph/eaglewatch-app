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
  // Also catches: the applicant sign-up poster vanishing together with the Wi-Fi one, leaving HR no QR to put up.
  it.each(['', '   '])('shows the not-set-up notice and only the sign-up QR when the password is %j', async (value) => {
    vi.stubEnv('WIFI_GUEST_PASSWORD', value)
    vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined)
    render(await Page())
    expect(screen.getByText("The guest Wi-Fi password isn't set up yet. Ask the system owner to add it.")).toBeTruthy()
    expect(screen.queryByTestId('poster')).toBeNull()
    expect(qr.toString.mock.calls.map((call) => call[0])).toEqual(['https://ewiapp.eaglewatch.ph/apply'])
    expect(qr.toDataURL).not.toHaveBeenCalled()
    expect(screen.getByText('2. Sign up as an applicant')).toBeTruthy()
    expect(screen.getByText('2. Mag-sign up bilang aplikante')).toBeTruthy()
    expect(screen.getByText('https://ewiapp.eaglewatch.ph/apply')).toBeTruthy()
    expect(screen.getByText('Ask HR if you have no phone.')).toBeTruthy()
  })

  it('builds the QR payload from the SSID and the env password', async () => {
    vi.stubEnv('WIFI_GUEST_PASSWORD', 'test-pass')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test')
    render(await Page())
    expect(screen.getByTestId('poster').textContent).toBe('EWI_Guest')
    expect(qr.toString.mock.calls[0][0]).toBe('WIFI:T:WPA;S:EWI_Guest;P:test-pass;;')
    // the second poster stands beside it, pointing at this deployment's sign-up page
    expect(qr.toString.mock.calls[1][0]).toBe('https://app.test/apply')
    expect(screen.getByText('2. Sign up as an applicant')).toBeTruthy()
  })
})
