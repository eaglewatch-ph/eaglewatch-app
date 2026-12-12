import { describe, it, expect } from 'vitest'
import {
  deriveDeploymentCategory,
  classifyDeployment,
  aggregateDeploymentStats,
  type DeploymentCountRow,
} from '@/lib/movements/deployment-category'

const T = (priorStatus: string | null, priorDetachmentId: string | null, detachmentId: string | null) =>
  deriveDeploymentCategory({ priorStatus, priorDetachmentId, detachmentId })

describe('deriveDeploymentCategory', () => {
  it('classifies leave returns as back_to_duty / leave', () => {
    for (const s of ['on_sick_leave', 'on_vacation_leave', 'on_emergency_leave', 'on_maternity_leave', 'on_201_completion_leave']) {
      expect(T(s, 'd1', 'd1')).toEqual({ category: 'back_to_duty', subGroup: 'leave' })
    }
  })
  it('classifies AWOL / suspension / investigation returns as back_to_duty / disciplinary', () => {
    for (const s of ['awol_unverified', 'awol_confirmed', 'suspended', 'under_investigation']) {
      expect(T(s, 'd1', 'd1')).toEqual({ category: 'back_to_duty', subGroup: 'disciplinary' })
    }
  })
  it('classifies pipeline / reserve / floating as fresh', () => {
    for (const s of ['new_guard', 'for_interview', 'for_ojt', 'reserve', 'floating']) {
      expect(T(s, null, 'd1')).toEqual({ category: 'fresh', subGroup: null })
    }
  })
  it('classifies on_duty + detachment change as transferred', () => {
    expect(T('on_duty', 'd1', 'd2')).toEqual({ category: 'transferred', subGroup: null })
  })
  it('classifies on_duty + same detachment as other', () => {
    expect(T('on_duty', 'd1', 'd1')).toEqual({ category: 'other', subGroup: null })
  })
  it('classifies null prior_status (legacy) as other', () => {
    expect(T(null, null, 'd1')).toEqual({ category: 'other', subGroup: null })
    expect(T('something_unknown', null, 'd1')).toEqual({ category: 'other', subGroup: null })
  })
  it('treats on_duty with a null prior detachment as transferred (had no prior posting on file)', () => {
    expect(T('on_duty', null, 'd2')).toEqual({ category: 'transferred', subGroup: null })
  })
})

describe('classifyDeployment (by boolean)', () => {
  it('matches deriveDeploymentCategory across the branches', () => {
    expect(classifyDeployment({ priorStatus: 'on_sick_leave', detachmentChanged: false }))
      .toEqual({ category: 'back_to_duty', subGroup: 'leave' })
    expect(classifyDeployment({ priorStatus: 'awol_confirmed', detachmentChanged: false }))
      .toEqual({ category: 'back_to_duty', subGroup: 'disciplinary' })
    expect(classifyDeployment({ priorStatus: 'reserve', detachmentChanged: false }))
      .toEqual({ category: 'fresh', subGroup: null })
    expect(classifyDeployment({ priorStatus: 'on_duty', detachmentChanged: true }))
      .toEqual({ category: 'transferred', subGroup: null })
    expect(classifyDeployment({ priorStatus: 'on_duty', detachmentChanged: false }))
      .toEqual({ category: 'other', subGroup: null })
    expect(classifyDeployment({ priorStatus: null, detachmentChanged: true }))
      .toEqual({ category: 'other', subGroup: null })
  })
})

describe('aggregateDeploymentStats', () => {
  const rows: DeploymentCountRow[] = [
    { prior_status: 'on_sick_leave',     detachment_changed: false, distinct_guards: 4, total: 4 },
    { prior_status: 'on_vacation_leave', detachment_changed: false, distinct_guards: 2, total: 2 },
    { prior_status: 'awol_confirmed',    detachment_changed: false, distinct_guards: 1, total: 1 },
    { prior_status: 'suspended',         detachment_changed: false, distinct_guards: 1, total: 1 },
    { prior_status: 'reserve',           detachment_changed: false, distinct_guards: 1, total: 1 },
    { prior_status: 'new_guard',         detachment_changed: false, distinct_guards: 1, total: 1 },
    { prior_status: 'on_duty',           detachment_changed: true,  distinct_guards: 1, total: 1 },
    { prior_status: 'on_duty',           detachment_changed: false, distinct_guards: 3, total: 3 },
  ]
  const s = aggregateDeploymentStats(rows)
  it('totals every deployment', () => {
    expect(s.total).toBe(14) // 4+2+1+1 (BTD) + 1+1 (fresh) + 1 (transfer) + 3 (other)
  })
  it('rolls Back to Duty into Leave vs Disciplinary with per-origin items', () => {
    expect(s.backToDuty.total).toBe(8)
    expect(s.backToDuty.leave.total).toBe(6)
    expect(s.backToDuty.disciplinary.total).toBe(2)
    expect(s.backToDuty.leave.items.map((i) => i.total).reduce((a, b) => a + b, 0)).toBe(6)
    expect(s.backToDuty.disciplinary.items.find((i) => i.key === 'suspended')?.total).toBe(1)
  })
  it('rolls Fresh / Transferred / Other', () => {
    expect(s.fresh.total).toBe(2)
    expect(s.transferred.total).toBe(1)
    expect(s.other.total).toBe(3)
  })
  it('labels origins via the movement dictionary', () => {
    expect(s.backToDuty.leave.items.find((i) => i.key === 'on_sick_leave')?.label).toBe('Sick Leave')
  })
})
