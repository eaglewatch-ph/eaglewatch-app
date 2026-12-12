// The background enrollment sync moved from a Server Action to a route handler
// (see the route's header). The guard must refuse BEFORE any sync work, and a
// same-origin call must pass syncMyEnrollments' result straight through.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const syncMyEnrollments = vi.hoisted(() => vi.fn())
vi.mock('@/lib/training/sync-my-enrollments', () => ({ syncMyEnrollments }))

import { POST, dynamic } from '../enrollment-sync/route'

const HOST = 'app.example.test'
type Init = { headers?: Record<string, string | null>; body?: string }
function req({ headers = {}, body = '{}' }: Init = {}) {
  const h = new Headers({ 'content-type': 'application/json', host: HOST, origin: `https://${HOST}` })
  for (const [k, v] of Object.entries(headers)) { if (v === null) h.delete(k); else h.set(k, v) }
  return new Request(`https://${HOST}/api/training/enrollment-sync`, { method: 'POST', headers: h, body })
}

beforeEach(() => {
  vi.clearAllMocks()
  syncMyEnrollments.mockResolvedValue({ ok: true, synced: true })
})

describe('POST /api/training/enrollment-sync', () => {
  it('is dynamic', () => {
    expect(dynamic).toBe('force-dynamic')
  })
  it('passes a same-origin call through to syncMyEnrollments once, uncached', async () => {
    const res = await POST(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, synced: true })
    expect(syncMyEnrollments).toHaveBeenCalledTimes(1)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('passes a refusal (signed out) through as JSON', async () => {
    syncMyEnrollments.mockResolvedValue({ ok: false, error: 'Not signed in.' })
    const res = await POST(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, error: 'Not signed in.' })
  })
  it('refuses a missing, foreign or unparseable Origin with 403 and never syncs', async () => {
    for (const origin of [null, 'https://evil.example.test', 'null']) {
      expect((await POST(req({ headers: { origin } }))).status).toBe(403)
    }
    expect(syncMyEnrollments).not.toHaveBeenCalled()
  })
  it('refuses a non-JSON content type with 403 (a cross-site form post cannot send JSON)', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      expect((await POST(req({ headers: { 'content-type': type } }))).status).toBe(403)
    }
    expect(syncMyEnrollments).not.toHaveBeenCalled()
  })
  it('answers 500 with a short message (no stack) when the sync throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    syncMyEnrollments.mockRejectedValue(new Error('boom at /secret/path'))
    const res = await POST(req())
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: 'Enrollment sync failed.' })
    spy.mockRestore()
  })
})
