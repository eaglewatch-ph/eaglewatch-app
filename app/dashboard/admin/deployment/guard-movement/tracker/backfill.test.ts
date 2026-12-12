// app/dashboard/admin/deployment/guard-movement/tracker/backfill.test.ts
import { describe, it, expect } from 'vitest'
import {
  backfillPrefill,
  backfillNotes,
  filingProblem,
  partitionBackfillTargets,
  BACKFILLABLE_STATUSES,
  type BackfillTarget,
} from './backfill'

function target(over: Partial<BackfillTarget> = {}): BackfillTarget {
  return {
    guardId: 'g1', guardName: 'Dela Cruz, Juan', guardCode: '12345',
    detachmentId: 'd1', detachmentName: 'Site A',
    movementType: 'on_sick_leave', outSince: '2026-08-05',
    prefillEffectiveDate: '2026-08-05', prefillSource: 'status_audit',
    ...over,
  }
}

describe('backfillPrefill', () => {
  it('AWOL-case last_duty_date beats the status-audit date', () => {
    expect(backfillPrefill('2026-08-05', '2026-08-01'))
      .toEqual({ effectiveDate: '2026-08-01', source: 'awol_case' })
  })
  it('falls back to the status-audit date', () => {
    expect(backfillPrefill('2026-08-05', null))
      .toEqual({ effectiveDate: '2026-08-05', source: 'status_audit' })
    expect(backfillPrefill('2026-08-05', undefined))
      .toEqual({ effectiveDate: '2026-08-05', source: 'status_audit' })
  })
  it('returns nulls when no evidence exists', () => {
    expect(backfillPrefill(null, null)).toEqual({ effectiveDate: null, source: null })
  })
})

describe('backfillNotes', () => {
  it('carries the reseed provenance + out-since + evidence source', () => {
    const n = backfillNotes('2026-08-05', 'awol_case')
    expect(n).toContain('Backfilled')
    expect(n).toContain('status since 2026-08-05')
    expect(n).toContain('AWOL case last duty date')
  })
  it('names the status-audit source', () => {
    expect(backfillNotes('2026-08-05', 'status_audit')).toContain('status change date')
  })
  it('omits the evidence sentence when the date was hand-entered (no source)', () => {
    const n = backfillNotes(null, null)
    expect(n).toContain('Backfilled')
    expect(n).not.toContain('status since')
    expect(n).not.toContain('date from')
  })
  it('appends the shared extra note when provided', () => {
    expect(backfillNotes('2026-08-05', 'status_audit', 'per HR memo')).toContain('per HR memo')
  })
})

describe('filingProblem', () => {
  it('requires an effective date', () => {
    expect(filingProblem('awol_confirmed', '', null)).toMatch(/effective date/i)
  })
  it('requires an end date for REQUIRES_END types (all 8 leaves + suspended + under_investigation)', () => {
    expect(filingProblem('on_sick_leave', '2026-08-01', null)).toMatch(/end date/i)
    expect(filingProblem('suspended', '2026-08-01', null)).toMatch(/end date/i)
  })
  it('accepts AWOL-family types with no end date', () => {
    expect(filingProblem('awol_confirmed', '2026-08-01', null)).toBeNull()
    expect(filingProblem('awol_unverified', '2026-08-01', null)).toBeNull()
    expect(filingProblem('awol_notice_sent', '2026-08-01', null)).toBeNull()
  })
  it('rejects end date before effective date', () => {
    expect(filingProblem('on_sick_leave', '2026-08-10', '2026-08-01')).toMatch(/on or after/i)
  })
  it('accepts a complete leave filing', () => {
    expect(filingProblem('on_sick_leave', '2026-08-01', '2026-08-10')).toBeNull()
  })
})

describe('partitionBackfillTargets', () => {
  it('skips targets with no detachment', () => {
    const a = target()
    const b = target({ guardId: 'g2', detachmentId: '' })
    expect(partitionBackfillTargets([a, b])).toEqual({ fileable: [a], skipped: [b] })
  })
})

describe('BACKFILLABLE_STATUSES', () => {
  it('is exactly the 13 out-guard tracker statuses (incl. awol_unverified)', () => {
    expect(BACKFILLABLE_STATUSES.size).toBe(13)
    expect(BACKFILLABLE_STATUSES.has('awol_unverified')).toBe(true)
    expect(BACKFILLABLE_STATUSES.has('assignment_order')).toBe(false)
    expect(BACKFILLABLE_STATUSES.has('resigned')).toBe(false)
  })
})
