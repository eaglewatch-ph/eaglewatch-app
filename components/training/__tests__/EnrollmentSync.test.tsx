// @vitest-environment jsdom
// EnrollmentSync must reach the server with a plain fetch, never a Server
// Action: an action dispatch runs through the App Router and, landing while the
// page still streams, makes React client-render every unrevealed Suspense
// boundary (the e2e "resolved to 2 elements" flake, 2026-10-08).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { render, cleanup } from '@testing-library/react'
import EnrollmentSync, { ENROLLMENT_SYNC_URL } from '../EnrollmentSync'

const KEY = 'ew:enrollmentSync'

describe('EnrollmentSync', () => {
  const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')))
  beforeEach(() => {
    window.localStorage.clear()
    fetchMock.mockClear()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('POSTs JSON to the route handler on a first mount and stamps the throttle', () => {
    render(<EnrollmentSync />)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(ENROLLMENT_SYNC_URL, expect.objectContaining({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }))
    expect(Number(window.localStorage.getItem(KEY))).toBeGreaterThan(0)
  })

  it('reads the response body, so the browser can finish the request', async () => {
    // Chromium leaves a fetch whose body is never consumed in flight forever
    // against `next start`, which blocks every `networkidle` wait.
    const json = vi.fn(() => Promise.resolve({ ok: true, synced: false }))
    fetchMock.mockImplementationOnce(() => Promise.resolve({ json } as unknown as Response))
    render(<EnrollmentSync />)
    await vi.waitFor(() => expect(json).toHaveBeenCalledTimes(1))
  })

  it('swallows an unparseable body', async () => {
    const json = vi.fn(() => Promise.reject(new SyntaxError('Unexpected token <')))
    fetchMock.mockImplementationOnce(() => Promise.resolve({ json } as unknown as Response))
    expect(() => render(<EnrollmentSync />)).not.toThrow()
    await vi.waitFor(() => expect(json).toHaveBeenCalledTimes(1))
  })

  it('does not fire again inside the 12 h window', () => {
    window.localStorage.setItem(KEY, String(Date.now() - 60_000))
    render(<EnrollmentSync />)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fires again once the window has passed', () => {
    window.localStorage.setItem(KEY, String(Date.now() - 13 * 60 * 60 * 1000))
    render(<EnrollmentSync />)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('swallows a rejected fetch (best-effort, never user-facing)', async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('offline')))
    expect(() => render(<EnrollmentSync />)).not.toThrow()
    await Promise.resolve()
  })

  it('imports no Server Action module', () => {
    const src = readFileSync(join(__dirname, '..', 'EnrollmentSync.tsx'), 'utf8')
    const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['react'])
  })
})
