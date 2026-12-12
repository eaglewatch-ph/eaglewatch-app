// lib/map-lenses/buckets.test.ts
import { describe, it, expect } from 'vitest'
import {
  WORKFORCE_BUCKETS, BUCKET_META, bucketForStatus, bucketForMovementType, RTB_STATUSES,
} from './buckets'
import {
  EMPLOYEE_II_ACTIVE_STATUSES, EMPLOYEE_III_TEMP_INACTIVE_STATUSES, EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'

describe('bucketForStatus', () => {
  it('maps the active group to deployed', () => {
    for (const s of EMPLOYEE_II_ACTIVE_STATUSES) expect(bucketForStatus(s)).toBe('deployed')
  })
  it('maps the discipline subset (incl. all AWOL) to rtb', () => {
    for (const s of RTB_STATUSES) expect(bucketForStatus(s)).toBe('rtb')
  })
  it('maps the rest of temp-inactive (leave + misc) to tempOut', () => {
    for (const s of EMPLOYEE_III_TEMP_INACTIVE_STATUSES) {
      const expected = (RTB_STATUSES as readonly string[]).includes(s) ? 'rtb' : 'tempOut'
      expect(bucketForStatus(s)).toBe(expected)
    }
  })
  it('maps the inactive group to permOut', () => {
    for (const s of EMPLOYEE_INACTIVE_STATUSES) expect(bucketForStatus(s)).toBe('permOut')
  })
  it('returns null for in-process / unknown statuses', () => {
    expect(bucketForStatus('new_guard')).toBeNull()
    expect(bucketForStatus('for_interview')).toBeNull()
    expect(bucketForStatus('something_else')).toBeNull()
  })
  it('RTB is exactly the agreed five statuses', () => {
    expect([...RTB_STATUSES].sort()).toEqual(
      ['awol_confirmed', 'awol_notice_sent', 'awol_unverified', 'suspended', 'under_investigation'].sort(),
    )
  })
})

describe('bucketForMovementType', () => {
  it('maps deploy-type movements to deployed', () => {
    for (const t of ['assignment_order', 'request_back_to_duty', 'on_duty_borrowed', 'deployed'])
      expect(bucketForMovementType(t)).toBe('deployed')
  })
  it('maps leave movements to tempOut', () => {
    for (const t of ['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
      'on_paternity_leave', 'on_training_leave', 'on_educational_leave', 'on_201_completion_leave'])
      expect(bucketForMovementType(t)).toBe('tempOut')
  })
  it('maps discipline movements to rtb', () => {
    for (const t of ['awol_unverified', 'awol_confirmed', 'awol_notice_sent', 'under_investigation', 'suspended'])
      expect(bucketForMovementType(t)).toBe('rtb')
  })
  it('maps separation movements to permOut', () => {
    for (const t of ['resigned', 'dismissed', 'backout', 'awol_permanent'])
      expect(bucketForMovementType(t)).toBe('permOut')
  })
  it('returns null for unknown types', () => {
    expect(bucketForMovementType('mystery')).toBeNull()
  })
})

describe('BUCKET_META', () => {
  it('orders deployed → tempOut → rtb → permOut and carries a colour + label each', () => {
    expect(WORKFORCE_BUCKETS).toEqual(['deployed', 'tempOut', 'rtb', 'permOut'])
    for (const b of WORKFORCE_BUCKETS) {
      expect(BUCKET_META[b].label).toBeTruthy()
      expect(BUCKET_META[b].color).toMatch(/^#/)
    }
  })
})
