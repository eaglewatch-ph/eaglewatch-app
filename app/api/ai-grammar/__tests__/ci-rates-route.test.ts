// MUTATIONS (each performed once, then reverted): drop rejectUnsafeRequest -> the 403 case red; drop the validPeriodParams check -> the
// date cases red; return the thrown message -> the 'plain error reply' case red.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getCiSaCorrectionRates = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getCiSaCorrectionRates }))

import { POST } from '../ci-rates/route'

const req = (body: unknown, headers: Record<string, string> = {}) => new Request('http://localhost/api/ai-grammar/ci-rates', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-forwarded-host': 'localhost', ...headers },
})
beforeEach(() => { vi.clearAllMocks(); getCiSaCorrectionRates.mockResolvedValue({ ok: true, data: [] }) })

describe('POST /api/ai-grammar/ci-rates', () => {
  it('refuses a cross-origin or non-JSON request BEFORE the action runs', async () => {
    expect((await POST(req({ from: '2026-09-01', toExclusive: '2026-10-01' }, { origin: 'https://evil.example' }))).status).toBe(403)
    expect((await POST(req('x', { 'content-type': 'text/plain' }))).status).toBe(403)
    expect(getCiSaCorrectionRates).not.toHaveBeenCalled()
  })
  it('a bad body is a 400 and never reaches the action', async () => {
    for (const b of [{}, { from: 1, toExclusive: 'x' }, { from: '2026-09-01' }, { from: '2026-09-01', toExclusive: 'x'.repeat(40) }, '[]']) {
      expect((await POST(req(b))).status).toBe(400)
    }
    expect(getCiSaCorrectionRates).not.toHaveBeenCalled()
  })
  it('a malformed or impossible date, or toExclusive <= from, is a 400 and never reaches the action', async () => {
    for (const b of [
      { from: '2026-9-1', toExclusive: '2026-10-1' },           // not zero-padded
      { from: '2026-02-31', toExclusive: '2026-03-05' },        // impossible day
      { from: '2026-09-01', toExclusive: '2026-13-01' },        // impossible month
      { from: '2026-09-01', toExclusive: '2026-09-01' },        // empty window
      { from: '2026-09-02', toExclusive: '2026-09-01' },        // reversed
    ]) expect((await POST(req(b))).status).toBe(400)
    expect(getCiSaCorrectionRates).not.toHaveBeenCalled()
  })
  it('forwards exactly { from, toExclusive } and returns the action reply untouched (denied and empty look the same)', async () => {
    getCiSaCorrectionRates.mockResolvedValue({ ok: true, data: [{ saId: 'sa', checked: 6, proposed: 3, accepted: 2 }] })
    const res = await POST(req({ from: '2026-09-01', toExclusive: '2026-10-01', extra: 'ignored' }))
    expect(getCiSaCorrectionRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' })
    expect(await res.json()).toEqual({ ok: true, data: [{ saId: 'sa', checked: 6, proposed: 3, accepted: 2 }] })
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('a redirect to /login becomes a signed-out error; any other control-flow throw is an empty result', async () => {
    getCiSaCorrectionRates.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    expect(await (await POST(req({ from: '2026-09-01', toExclusive: '2026-10-01' }))).json()).toMatchObject({ error: expect.any(String) })
    getCiSaCorrectionRates.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    expect(await (await POST(req({ from: '2026-09-01', toExclusive: '2026-10-01' }))).json()).toEqual({ ok: true, data: [] })
  })
  it('an unexpected throw is a plain error reply, not a 500', async () => {
    getCiSaCorrectionRates.mockRejectedValueOnce(new Error('boom: secret detail'))
    const res = await POST(req({ from: '2026-09-01', toExclusive: '2026-10-01' }))
    expect(res.status).toBe(200)
    const text = JSON.stringify(await res.json())
    expect(JSON.parse(text)).toEqual({ error: "Couldn't load correction rates. Try again." })
    expect(text).not.toContain('secret detail')
  })
})
