import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/cron-health/read', () => ({ readCronHealth: vi.fn() }))
import { readCronHealth } from '@/lib/cron-health/read'
import { cronHealthRule } from '../cron-health'

const ddo = {
  key: 'ddo-automation', label: 'DDO automation', drillHref: '/dashboard/admin/cron-health',
} as any

const ctx = { supabase: {} as any, today: '2026-06-30' }

describe('cronHealthRule', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reports an item per unhealthy cron (danger)', async () => {
    ;(readCronHealth as any).mockResolvedValue([
      { cron: ddo, verdict: 'stale', detail: 'No run in 31h (threshold 30h)' },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.count).toBe(1)
    expect(res.severity).toBe('danger')
    expect(res.items[0]).toMatchObject({ id: 'ddo-automation', name: 'DDO automation', severity: 'danger' })
    expect(res.drillHref).toBe('/dashboard/admin/cron-health')
  })

  it('healthy crons produce no items (ok)', async () => {
    ;(readCronHealth as any).mockResolvedValue([{ cron: ddo, verdict: 'ok', detail: 'Healthy' }])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
  })

  it('degrades to unavailable on a read error', async () => {
    ;(readCronHealth as any).mockRejectedValue(new Error('db down'))
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.unavailable).toBe(true)
    expect(res.count).toBe(0)
  })

  it('splits severity: deliberately-disabled missing is warn, other non-ok stays danger', async () => {
    ;(readCronHealth as any).mockResolvedValue([
      { cron: ddo, verdict: 'failing', detail: '2 consecutive failures' },
      { cron: ddo, verdict: 'missing', detail: 'Not scheduled', scheduled: false },
      { cron: ddo, verdict: 'missing', detail: 'Never ran', scheduled: null },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.items.map((i) => i.severity)).toEqual(['danger', 'warn', 'danger'])
    expect(res.severity).toBe('danger')
    expect(res.count).toBe(3)
  })

  it('a single deliberately-disabled missing cron degrades the card to warn, not danger', async () => {
    ;(readCronHealth as any).mockResolvedValue([
      { cron: ddo, verdict: 'missing', detail: 'Not scheduled', scheduled: false },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.count).toBe(1)
    expect(res.severity).toBe('warn')
    expect(res.items[0].severity).toBe('warn')
  })

  it('a degraded cron is warn (non-paging), and alone it degrades the card to warn', async () => {
    ;(readCronHealth as any).mockResolvedValue([
      { cron: ddo, verdict: 'degraded', detail: '2 of 5 sends failed' },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.count).toBe(1)
    expect(res.severity).toBe('warn')
    expect(res.items[0].severity).toBe('warn')
  })

  it('adds a warn item for a slow-but-ok cron', async () => {
    ;(readCronHealth as any).mockResolvedValue([
      { cron: ddo, verdict: 'ok', detail: 'Healthy', slow: true, lastDurationMs: 300_000 },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.count).toBe(1)
    expect(res.severity).toBe('warn')
    expect(res.items[0]).toMatchObject({ id: 'ddo-automation:slow', severity: 'warn' })
    expect(res.items[0].subText).toContain('10×')
  })

  it('a degraded cron drills to its degradedDrillHref when declared', async () => {
    const pump = {
      key: 'process-notification-emails', label: 'Notification email pump',
      degradedDrillHref: '/dashboard/admin/notifications/email-log?source=personal&status=failed',
    } as any
    ;(readCronHealth as any).mockResolvedValue([
      { cron: pump, verdict: 'degraded', detail: '2 of 5 sends failed' },
    ])
    const res = await cronHealthRule.compute(ctx as any)
    expect(res.items[0].href).toBe('/dashboard/admin/notifications/email-log?source=personal&status=failed')
  })
})
