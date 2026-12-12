import { describe, it, expect } from 'vitest'
import { buildCronHealthDigestMessage } from './digest'
import type { CronHealthReport, MonitoredCron } from './types'

function report(over: Partial<CronHealthReport> & { key?: string; label?: string }): CronHealthReport {
  const cron = { key: over.key ?? 'job-a', label: over.label ?? 'Job A', mode: 'heartbeat' } as unknown as MonitoredCron
  return {
    cron,
    verdict: 'ok',
    lastCronAt: null, lastSuccessAt: null, lastStatus: null, lastError: null,
    consecutiveFailures: 0, staleHours: 30, failStreak: 2, scheduled: null,
    lastDurationMs: null, slow: false, detail: 'Healthy',
    ...over,
  }
}

describe('buildCronHealthDigestMessage', () => {
  it('all healthy → green-light title, dead-man note in the body', () => {
    const m = buildCronHealthDigestMessage([report({}), report({ key: 'b', label: 'Job B' })])
    expect(m.healthy).toBe(2)
    expect(m.total).toBe(2)
    expect(m.attention).toEqual([])
    expect(m.title).toBe('Cron health: all 2 jobs healthy')
    expect(m.body).toContain('if this digest stops arriving')
  })

  it('lists non-ok verdicts and slow-but-ok jobs as attention', () => {
    const m = buildCronHealthDigestMessage([
      report({}),
      report({ key: 'b', label: 'Job B', verdict: 'failing' }),
      report({ key: 'c', label: 'Job C', verdict: 'degraded' }),
      report({ key: 'd', label: 'Job D', slow: true }),
    ])
    expect(m.healthy).toBe(2) // ok + slow-ok both count healthy; slow is advisory
    expect(m.total).toBe(4)
    expect(m.attention).toEqual(['Job B (failing)', 'Job C (degraded)', 'Job D (slow runs)'])
    expect(m.title).toBe('Cron health: 2 of 4 jobs healthy')
    expect(m.body).toContain('Job B (failing)')
  })

  it('caps the attention list at 8 with a +N more suffix', () => {
    const reports = Array.from({ length: 11 }, (_, i) =>
      report({ key: `k${i}`, label: `Job ${i}`, verdict: 'stale' }))
    const m = buildCronHealthDigestMessage(reports)
    expect(m.attention).toHaveLength(11)
    expect(m.body).toContain('+3 more')
  })
})
