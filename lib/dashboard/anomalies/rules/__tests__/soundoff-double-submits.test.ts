import { describe, expect, it, vi } from 'vitest'

const load = vi.fn()
vi.mock('@/lib/soundoff/duplicates', () => ({ loadDuplicateGroups: (a: unknown) => load(a) }))

import { soundoffDoubleSubmitsRule as rule } from '../soundoff-double-submits'
import { isAnomalyRuleVisible } from '../../visibility'

const group = (id: string, iso: string, gap: number, source: 'guard' | 'sa' = 'guard') => ({
  source, person_id: 'p', person_name: `Name ${id}`, detachment_name: source === 'guard' ? 'Store A' : null, gap_seconds: gap,
  soundoffs: [
    { id, submitted_at: iso, type: 'day_off', shift: null, detachment_id: null, photo_url: null, latitude: null, longitude: null },
    { id: `${id}b`, submitted_at: iso, type: 'day_off', shift: null, detachment_id: null, photo_url: null, latitude: null, longitude: null },
  ],
})
const ctx = { supabase: {} as never, today: '2026-09-28' }

describe('soundoff-double-submits anomaly', () => {
  it('lists the under-6h groups and flags recent ones as danger', async () => {
    load.mockResolvedValue([group('a', '2026-09-26T01:00:00Z', 5), group('b', '2026-06-22T00:00:00Z', 900, 'sa')])
    const r = await rule.compute(ctx)
    expect(load).toHaveBeenCalledWith({ likelyOnly: true })
    expect(r.count).toBe(2)
    expect(r.severity).toBe('danger')
    expect(r.items.map((i) => i.severity)).toEqual(['danger', 'warn'])
    expect(r.items[0].subText).toBe('Store A · day_off · Sep 26, 2026 · 2 copies 5s apart')
    expect(r.items[1].subText).toContain('SA sound-off')
    expect(r.drillHref).toBe('/dashboard/admin/soundoff-duplicates')
  })

  it('points old one-minute repeats at the one-click cleanup', async () => {
    load.mockResolvedValue([group('a', '2026-06-22T00:00:00Z', 10)])
    const r = await rule.compute(ctx)
    expect(r.severity).toBe('warn')
    expect(r.subtitle).toMatch(/within a minute/)
  })

  it('does not promise one-click cleanup for a group an admin has edited', async () => {
    const g = group('a', '2026-06-22T00:00:00Z', 10)
    g.soundoffs[0] = { ...g.soundoffs[0], edited: true } as never
    load.mockResolvedValue([g])
    const r = await rule.compute(ctx)
    expect(r.subtitle ?? '').not.toMatch(/one click/)
  })

  it('is unavailable (not an all-clear) when the read fails', async () => {
    load.mockRejectedValue(new Error('down'))
    const r = await rule.compute(ctx)
    expect(r.unavailable).toBe(true)
  })

  it('is shown to super admins only — not even to a department manager', () => {
    const base = { userId: 'u', roles: [], isAdmin: true, classifications: ['operations'], managerClassifications: [] } as never
    expect(isAnomalyRuleVisible(rule, { ...(base as object), isSuperAdmin: true, isDepartmentManager: false } as never)).toBe(true)
    expect(isAnomalyRuleVisible(rule, { ...(base as object), isSuperAdmin: false, isDepartmentManager: true } as never)).toBe(false)
    expect(isAnomalyRuleVisible(rule, null)).toBe(false)
    // An ordinary rule is unaffected by the new flag.
    expect(isAnomalyRuleVisible({ classification: 'operations' }, { ...(base as object), isSuperAdmin: false, isDepartmentManager: false } as never)).toBe(true)
  })
})
