import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/shift-audit/needs-review-count', () => ({ countShiftChangesNeedingReview: vi.fn() }))
import { countShiftChangesNeedingReview } from '@/lib/shift-audit/needs-review-count'
import { shiftChangesToReviewRule } from '../shift-changes-to-review'
import { ANOMALY_RULES } from '../../registry'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { isAnomalyRuleVisible } from '../../visibility'

const ctx = { supabase: {} as never, today: '2026-10-14' }
const DRILL = '/dashboard/admin/clients/idof/shift-changes'

const access = (restrictions: string[] = [], classifications: AdminAccess['classifications'] = ['operations']): AdminAccess => ({
  isActive: true, userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications, managerClassifications: [], restrictions: new Set(restrictions),
})

describe('shiftChangesToReviewRule', () => {
  it('has the agreed key, label and classification, and is registered', () => {
    expect([shiftChangesToReviewRule.key, shiftChangesToReviewRule.label, shiftChangesToReviewRule.classification])
      .toEqual(['shift-changes-to-review', 'Shift-time changes to review', 'operations'])
    expect(ANOMALY_RULES).toContain(shiftChangesToReviewRule)
  })
  it('counts unreviewed SA / unknown changes and warns, drilling to the page', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockResolvedValueOnce({ count: 3, truncated: false })
    const r = await shiftChangesToReviewRule.compute(ctx)
    expect(r).toMatchObject({ key: 'shift-changes-to-review', count: 3, severity: 'warn', drillHref: DRILL, classification: 'operations' })
    expect(r.items).toHaveLength(1)
    expect(r.items[0]).toMatchObject({ href: DRILL, severity: 'warn' })
    expect(vi.mocked(countShiftChangesNeedingReview)).toHaveBeenCalledWith({}, '2026-10-14')
    expect(r.subtitle).toBe('Last 30 days')
    expect(r.items[0].name).toBe('3 shift-time changes by SAs or unknown accounts not reviewed yet')
    expect(r.items[0].subText).toBe('Last 30 days. Open the page and mark them reviewed.')
  })
  it('uses the singular wording for one change', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockResolvedValueOnce({ count: 1, truncated: false })
    const r = await shiftChangesToReviewRule.compute(ctx)
    expect(r.count).toBe(1)
    expect(r.items[0].name).toBe('1 shift-time change by SAs or unknown accounts not reviewed yet')
  })
  it('is ok with zero', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockResolvedValueOnce({ count: 0, truncated: false })
    expect(await shiftChangesToReviewRule.compute(ctx)).toMatchObject({ count: 0, severity: 'ok', items: [] })
  })
  it('a capped scan with changes says "at least" (the count is a lower bound)', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockResolvedValueOnce({ count: 120, truncated: true })
    const r = await shiftChangesToReviewRule.compute(ctx)
    expect(r).toMatchObject({ count: 120, severity: 'warn' })
    expect(r.items[0].name).toBe('at least 120 shift-time changes by SAs or unknown accounts not reviewed yet')
    expect(r.items[0].subText).toBe('Last 30 days; only the newest changes were scanned. Open the page and mark them reviewed.')
  })
  it('a capped scan with nothing found stays ok - never a "0+" item', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockResolvedValueOnce({ count: 0, truncated: true })
    expect(await shiftChangesToReviewRule.compute(ctx)).toMatchObject({ count: 0, severity: 'ok', items: [] })
  })
  it('reports unavailable (never "clear") when the read fails', async () => {
    vi.mocked(countShiftChangesNeedingReview).mockRejectedValueOnce({ code: '42501', message: 'permission denied' })
    expect(await shiftChangesToReviewRule.compute(ctx)).toMatchObject({ unavailable: true, count: 0, severity: 'ok' })
  })
  it('is visible only to an admin who can view the clients section (the drill page gate)', () => {
    const visible = shiftChangesToReviewRule.visibleWhen
    expect(visible).toBeDefined()
    expect(visible!(access())).toBe(true)
    expect(visible!(access(['operations:clients:all']))).toBe(false)
    expect(visible!(access(['operations:clients:read']))).toBe(false)
    expect(visible!(access(['operations:clients:write']))).toBe(true)
    expect(visible!(null)).toBe(false)
  })
  it('shows the card to operations AND deployment admins - the same audience as the shift_time_changed notice', () => {
    expect(isAnomalyRuleVisible(shiftChangesToReviewRule, access([], ['operations']))).toBe(true)
    expect(isAnomalyRuleVisible(shiftChangesToReviewRule, access([], ['deployment']))).toBe(true)
    expect(isAnomalyRuleVisible(shiftChangesToReviewRule, access([], ['accounting']))).toBe(false)
  })
  it('a deployment admin restricted from the clients section still does not see it', () => {
    expect(isAnomalyRuleVisible(shiftChangesToReviewRule, access(['deployment:clients:read'], ['deployment']))).toBe(false)
  })
})
