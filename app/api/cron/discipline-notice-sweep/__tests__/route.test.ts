import { describe, it, expect, vi, beforeEach } from 'vitest'
// The route turns the sweep result into the Cron health verdict. A run that reads as skipped and healthy while owed notices are waiting (or their count could not be read) hides a stuck notice.
const h = vi.hoisted(() => ({ sweep: vi.fn() }))
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) => handler({}, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ disciplineNoticeSweep: {} }))
vi.mock('@/lib/movements/discipline-notice', () => ({ sweepDisciplineNotices: h.sweep }))
import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/discipline-notice-sweep')) as unknown as Promise<Record<string, unknown>>
const zero = { scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 0 }
beforeEach(() => { vi.clearAllMocks() })

describe('discipline-notice-sweep route', () => {
  it('a run with nothing owed is skipped and not degraded', async () => {
    h.sweep.mockResolvedValue(zero)
    const res = await run()
    expect(res).toMatchObject({ skipped: true })
    expect(res.degraded).toBeUndefined()
  })
  // Catches an unreadable waiting count reading as a healthy skipped run.
  it('an unreadable waiting count is degraded with its own line and is not skipped', async () => {
    h.sweep.mockResolvedValue({ ...zero, waitingUnknown: true })
    const res = await run()
    expect(res).toMatchObject({ degraded: true })
    expect(res.skipped).toBeUndefined()
    expect(String(res.degraded_detail)).toContain('could not be read')
    expect(String(res.degraded_detail)).not.toContain('could not be delivered')
  })
  // Catches notices waiting out a back-off reading as a healthy skipped run between attempts.
  it('owed rows waiting for a retry are degraded and not skipped', async () => {
    h.sweep.mockResolvedValue({ ...zero, waiting: 2 })
    const res = await run()
    expect(res).toMatchObject({ degraded: true })
    expect(res.skipped).toBeUndefined()
    expect(String(res.degraded_detail)).toContain('2 notices waiting for a retry')
  })
})
