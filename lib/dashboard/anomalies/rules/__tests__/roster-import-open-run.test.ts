import { describe, it, expect, vi, afterEach } from 'vitest'
import { rosterImportOpenRunRule } from '../roster-import-open-run'
import { ANOMALY_RULES } from '../../registry'

const NOW = Date.parse('2026-11-05T12:00:00Z')
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()
const rpcRow = (idleMin: number) => ({ run_id: 'run-1', started_at: minutesAgo(idleMin + 60), last_activity_at: minutesAgo(idleMin), idle_since: minutesAgo(idleMin) })
const ctx = (res: { data?: unknown; error?: unknown }) =>
  ({ supabase: { rpc: vi.fn().mockResolvedValue({ data: res.data ?? null, error: res.error ?? null }) }, today: '2026-11-05', nowMs: NOW }) as never

describe('rosterImportOpenRunRule', () => {
  afterEach(() => vi.restoreAllMocks())

  it('is registered next to cron health and drills to the Cron health page', async () => {
    expect(ANOMALY_RULES).toContain(rosterImportOpenRunRule)
    const res = await rosterImportOpenRunRule.compute(ctx({ data: [rpcRow(7 * 60)] }))
    expect(res.drillHref).toBe('/dashboard/admin/cron-health')
    expect(res.classification).toBe('operations')
  })
  it('5 h 59 min idle does not fire', async () => {
    const res = await rosterImportOpenRunRule.compute(ctx({ data: [rpcRow(5 * 60 + 59)] }))
    expect(res).toMatchObject({ count: 0, severity: 'ok', items: [] })
  })
  it('6 h 01 min idle fires one warn item that names the idle time', async () => {
    const res = await rosterImportOpenRunRule.compute(ctx({ data: [rpcRow(6 * 60 + 1)] }))
    expect(res.count).toBe(1)
    expect(res.severity).toBe('warn')
    expect(res.items[0]).toMatchObject({ id: 'run-1', href: '/dashboard/admin/cron-health', severity: 'warn' })
    expect(res.items[0].subText).toContain('6 h 1 min')
  })
  it('a function that does not exist yet yields nothing and no warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await rosterImportOpenRunRule.compute(ctx({ error: { code: 'PGRST202' } }))
    expect(res).toMatchObject({ count: 0, severity: 'ok' })
    expect(warn).not.toHaveBeenCalled()
  })
  it('an RPC error yields nothing plus a constant console warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await rosterImportOpenRunRule.compute(ctx({ error: { code: '57014' } }))
    expect(res).toMatchObject({ count: 0, severity: 'ok' })
    expect(warn).toHaveBeenCalledWith('[roster-import] open-runs read failed', expect.anything())
  })
})
