// training-refresher: the per-interval completed_at prefilter must be a SUPERSET of what the exact
// recert test (recertState 'overdue' on effectiveDueAt) keeps, or the rule would silently undercount.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/training/retro-admin', () => ({ getRetroEnforcementImpact: vi.fn() }))
vi.mock('@/lib/training/cadence-context', () => ({
  loadCadenceContext: vi.fn(),
  hasCadenceOverrides: vi.fn(),
}))

import { lapseCutoffIso } from '../training-refresher'
import { effectiveDueAt, recertState } from '@/lib/training/recert'

describe('lapseCutoffIso', () => {
  it('keeps every cycle that recertState calls overdue (months, month-end rollovers included)', () => {
    const nows = [
      Date.parse('2026-03-31T12:00:00Z'), Date.parse('2026-03-01T00:00:01Z'), Date.parse('2026-05-31T23:59:59Z'),
      Date.parse('2026-02-28T12:00:00Z'), Date.parse('2026-11-17T08:00:00Z'), Date.parse('2027-01-31T00:00:00Z'),
    ]
    const dayMs = 24 * 60 * 60 * 1000
    for (const now of nows) {
      for (const months of [1, 2, 3, 6, 12, 24]) {
        const cutoff = Date.parse(lapseCutoffIso(now, months, 'months'))
        // sweep completion instants across ~3 years around the cutoff, hourly near it, daily far from it
        for (let t = now - 1200 * dayMs; t <= now + dayMs; t += 6 * 3600 * 1000) {
          const completedAt = new Date(t).toISOString()
          const overdue = recertState(effectiveDueAt(completedAt, months, 'months'), now) === 'overdue'
          if (overdue) expect(t, `${completedAt} ${months}mo now=${new Date(now).toISOString()}`).toBeLessThan(cutoff)
        }
      }
    }
  })

  it('keeps every overdue cycle for day intervals', () => {
    const now = Date.parse('2026-11-17T08:00:00Z')
    const dayMs = 24 * 60 * 60 * 1000
    for (const days of [1, 7, 30, 90, 365]) {
      const cutoff = Date.parse(lapseCutoffIso(now, days, 'days'))
      for (let t = now - 800 * dayMs; t <= now; t += 3600 * 1000) {
        const completedAt = new Date(t).toISOString()
        if (recertState(effectiveDueAt(completedAt, days, 'days'), now) === 'overdue') expect(t).toBeLessThan(cutoff)
      }
    }
  })

  it('still excludes clearly-fresh cycles (the prefilter actually narrows)', () => {
    const now = Date.parse('2026-11-17T08:00:00Z')
    expect(Date.parse(lapseCutoffIso(now, 12, 'months'))).toBeLessThan(Date.parse('2025-11-21T00:00:00Z'))
    expect(Date.parse(lapseCutoffIso(now, 12, 'months'))).toBeGreaterThan(Date.parse('2025-11-01T00:00:00Z'))
  })
})

describe('trainingRefresherRule.compute', () => {
  it('degrades to UNAVAILABLE (and reads no completions) when the cadence-override gate cannot be read', async () => {
    const { hasCadenceOverrides } = await import('@/lib/training/cadence-context')
    const { getRetroEnforcementImpact } = await import('@/lib/training/retro-admin')
    vi.mocked(getRetroEnforcementImpact).mockResolvedValue({ lockedGuards: [] } as any)
    vi.mocked(hasCadenceOverrides).mockRejectedValue(new Error('boom'))
    const tables: string[] = []
    const supabase = {
      from: (t: string) => {
        tables.push(t)
        const b: any = {}
        for (const m of ['select', 'in', 'not', 'is', 'lt', 'order', 'range']) b[m] = () => b
        b.then = (res: any) => Promise.resolve({ data: t === 'detachments' ? [{ id: 'd1', name: 'D1', status: 'operational' }] : [], error: null, status: 200 }).then(res)
        return b
      },
    }
    const { trainingRefresherRule } = await import('../training-refresher')
    const out = await trainingRefresherRule.compute({ supabase, today: '2026-11-17', nowMs: 0 } as any)
    expect(out.unavailable).toBe(true)
    expect(tables).not.toContain('training_module_completions')
  })

  // The lock check now throws on a lost read: that must not take the overdue list down with it, or claim nobody locks.
  it('keeps the overdue guards and says the lock check is missing when the impact does not load', async () => {
    const { hasCadenceOverrides, loadCadenceContext } = await import('@/lib/training/cadence-context')
    const { getRetroEnforcementImpact } = await import('@/lib/training/retro-admin')
    vi.mocked(getRetroEnforcementImpact).mockRejectedValue(new Error('down'))
    vi.mocked(hasCadenceOverrides).mockResolvedValue(false)
    vi.mocked(loadCadenceContext).mockResolvedValue({ cadenceFor: () => ({ value: 6, unit: 'months' }) } as any)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows: Record<string, unknown[]> = {
      detachments: [{ id: 'd1', name: 'D1', status: 'operational' }],
      training_modules: [{ id: 'm1', refresher_interval_value: 6, refresher_interval_unit: 'months' }],
      employees: [{ id: 'e1', full_name: 'Guard One', status: 'on_duty', detachment_id: 'd1' }],
      training_module_completions: [{ id: 'k1', employee_id: 'e1', curriculum_id: 'c1', module_id: 'm1', completed_at: '2020-01-01T00:00:00Z' }],
    }
    const supabase = {
      from: (t: string) => {
        const b: any = {}
        for (const m of ['select', 'in', 'not', 'is', 'lt', 'order', 'range']) b[m] = () => b
        b.then = (res: any) => Promise.resolve({ data: rows[t] ?? [], error: null, status: 200 }).then(res)
        return b
      },
    }
    const { trainingRefresherRule } = await import('../training-refresher')
    const out = await trainingRefresherRule.compute({ supabase, today: '2026-11-17', nowMs: 0 } as any)
    expect(out.items.map((i) => i.id)).toEqual(['e1'])
    expect(out.subtitle).toBe('could not check who would be locked')
  })
})
