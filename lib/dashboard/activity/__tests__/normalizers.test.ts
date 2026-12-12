import { describe, it, expect } from 'vitest'
import {
  normalizeMovementAudit, normalizeRequestAudit, normalizeBiometricViolation,
  normalizeIasFiled, normalizeDarEscalation, normalizeDeparture,
  normalizeUir, normalizeInspection, normalizeAugmentation,
} from '../normalizers'

const names = new Map<string, string>([
  ['g1', 'Juan dela Cruz'], ['u1', 'Admin One'], ['sup1', 'Supervisor X'],
])
const dets = new Map<string, string>([['d1', 'McDo Camarin']])

describe('normalizers', () => {
  it('movement insert → movement_filed', () => {
    const e = normalizeMovementAudit(
      { id: 'a1', movement_id: 'm1', op: 'insert', changed_at: '2026-05-30T01:00:00Z', changed_by: 'u1',
        new_row: { guard_id: 'g1', detachment_id: 'd1', movement_type: 'on_sick_leave' }, changed_fields: [] },
      names, dets,
    )
    expect(e).toMatchObject({ type: 'movement_filed', actorName: 'Admin One', classification: 'deployment' })
    expect(e?.title).toContain('Juan dela Cruz')
    expect(e?.subtitle).toContain('McDo Camarin')
    expect(e?.href).toBe('/dashboard/admin/deployment/guard-movement?focus=m1')
  })
  it('movement_filed title uses the canonical MOVEMENT_LABEL, not the raw key', () => {
    const e = normalizeMovementAudit(
      { id: 'a9', movement_id: 'm9', op: 'insert', changed_at: '2026-06-11T01:00:00Z', changed_by: 'u1',
        new_row: { guard_id: 'g1', detachment_id: 'd1', movement_type: 'awol_unverified' }, changed_fields: [] },
      names, dets,
    )
    expect(e?.title).toContain('AWOL (Unverified)')
    expect(e?.title).not.toContain('awol_unverified')
  })
  it('movement update to review_status=acknowledged → movement_acknowledged', () => {
    const e = normalizeMovementAudit(
      { id: 'a2', movement_id: 'm1', op: 'update', changed_at: '2026-05-30T02:00:00Z', changed_by: 'u1',
        new_row: { guard_id: 'g1', detachment_id: 'd1', movement_type: 'on_sick_leave', review_status: 'acknowledged' },
        changed_fields: ['review_status'] },
      names, dets,
    )
    expect(e?.type).toBe('movement_acknowledged')
  })
  it('movement update that did not change review_status → null (skip)', () => {
    const e = normalizeMovementAudit(
      { id: 'a3', movement_id: 'm1', op: 'update', changed_at: '2026-05-30T02:00:00Z', changed_by: 'u1',
        new_row: { guard_id: 'g1', detachment_id: 'd1', movement_type: 'on_sick_leave' }, changed_fields: ['notes'] },
      names, dets,
    )
    expect(e).toBeNull()
  })
  it('request audit filed (to_status pending, from null) → request_filed', () => {
    const e = normalizeRequestAudit(
      { id: 'r1', request_id: 'q1', from_status: null, to_status: 'pending', actor_id: 'sup1', actor_role: 'supervisor', occurred_at: '2026-05-30T03:00:00Z' },
      { q1: { request_type: 'vacation_leave', subject_guard_id: 'g1', detachment_id: 'd1' } }, names, dets,
    )
    expect(e).toMatchObject({ type: 'request_filed', classification: 'deployment' })
  })
  it('biometric violation → compliance event', () => {
    const e = normalizeBiometricViolation(
      { id: 'v1', guard_id: 'g1', detachment_id: 'd1', violation_type: 'no_time_in', created_at: '2026-05-30T04:00:00Z' },
      names, dets,
    )
    expect(e).toMatchObject({ type: 'biometric_violation', classification: 'discipline' })
    expect(e.href).toBe('/dashboard/admin/deployment/biometrics')
  })
  it('departure → coverage event with exit reason', () => {
    const e = normalizeDeparture(
      { id: 'ep1', employee_id: 'g1', detachment_id: 'd1', exit_reason: 'resigned', end_date: '2026-05-30', created_at: '2026-05-30T05:00:00Z' },
      names, dets,
    )
    expect(e).toMatchObject({ type: 'employee_departure', classification: 'deployment' })
    expect(e.title.toLowerCase()).toContain('resigned')
  })

  describe('normalizeAugmentation', () => {
    it('pending report → 1 event (filed only)', () => {
      const events = normalizeAugmentation(
        { id: 'ag1', detachment_id: 'd1', submitted_by: 'sup1', augmenting_guard_id: 'g1',
          report_date: '2026-07-01', end_date: null, review_status: 'pending', report_kind: 'augmentation',
          created_at: '2026-07-01T01:00:00Z', reviewed_at: null, reviewer_id: null,
          completed_at: null, completed_by: null },
        names, dets,
      )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ type: 'augmentation_filed', classification: 'deployment', actorName: 'Supervisor X' })
      expect(events[0].title).toContain('Juan dela Cruz')
      expect(events[0].subtitle).toContain('McDo Camarin')
      expect(events[0].href).toBe('/dashboard/admin/clients/idof/augmentation?kind=augmentation')
    })

    it('filed + approved → 2 events', () => {
      const events = normalizeAugmentation(
        { id: 'ag2', detachment_id: 'd1', submitted_by: 'sup1', augmenting_guard_id: 'g1',
          report_date: '2026-07-01', end_date: '2026-07-05', review_status: 'approved', report_kind: 'augmentation',
          created_at: '2026-07-01T01:00:00Z', reviewed_at: '2026-07-01T05:00:00Z', reviewer_id: 'u1',
          completed_at: null, completed_by: null },
        names, dets,
      )
      expect(events).toHaveLength(2)
      expect(events.map((e) => e.type)).toEqual(['augmentation_filed', 'augmentation_approved'])
      expect(events[1].actorName).toBe('Admin One')
    })

    it('filed + approved + completed → 3 events', () => {
      const events = normalizeAugmentation(
        { id: 'ag3', detachment_id: 'd1', submitted_by: 'sup1', augmenting_guard_id: 'g1',
          report_date: '2026-07-01', end_date: '2026-07-05', review_status: 'completed', report_kind: 'augmentation',
          created_at: '2026-07-01T01:00:00Z', reviewed_at: '2026-07-01T05:00:00Z', reviewer_id: 'u1',
          completed_at: '2026-07-06T02:00:00Z', completed_by: 'u1' },
        names, dets,
      )
      expect(events).toHaveLength(3)
      expect(events.map((e) => e.type)).toEqual(['augmentation_filed', 'augmentation_approved', 'augmentation_completed'])
    })

    it('rejected report with no reviewed_at → 1 event (filed only, no approved)', () => {
      const events = normalizeAugmentation(
        { id: 'ag4', detachment_id: 'd1', submitted_by: 'sup1', augmenting_guard_id: 'g1',
          report_date: '2026-07-01', end_date: null, review_status: 'rejected', report_kind: 'augmentation',
          created_at: '2026-07-01T01:00:00Z', reviewed_at: '2026-07-01T05:00:00Z', reviewer_id: 'u1',
          completed_at: null, completed_by: null },
        names, dets,
      )
      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('augmentation_filed')
    })

    it('temporary_reduction kind with no guard → title omits guard, href reflects kind', () => {
      const events = normalizeAugmentation(
        { id: 'ag5', detachment_id: 'd1', submitted_by: 'sup1', augmenting_guard_id: null,
          report_date: '2026-07-01', end_date: null, review_status: 'pending', report_kind: 'temporary_reduction',
          created_at: '2026-07-01T01:00:00Z', reviewed_at: null, reviewer_id: null,
          completed_at: null, completed_by: null },
        names, dets,
      )
      expect(events).toHaveLength(1)
      expect(events[0].title).toBe('Temporary reduction filed')
      expect(events[0].href).toBe('/dashboard/admin/clients/idof/augmentation?kind=temporary_reduction')
    })
  })
})

describe('normalizer hrefs open the record, not a folder with no page', () => {
  it('UIR → the SA/admin UIR detail', () => {
    const e = normalizeUir({ id: 'u-1', submitted_by: 'g1', detachment_id: 'd1', uir_ref: 'UIR-9', incident_type: 'theft', created_at: '2026-09-01T00:00:00Z' }, names, dets)
    expect(e.href).toBe('/dashboard/reports/securityassistant/uir/u-1')
  })

  it('inspection → the detail page of the table it came from', () => {
    const base = { submitted_by: 'u1', detachment_id: 'd1', total_violations: 0, submitted_at: '2026-09-01T00:00:00Z' }
    expect(normalizeInspection({ ...base, id: 'i-det', _source: 'det' }, names, dets).href)
      .toBe('/dashboard/reports/securityassistant/inspection/det/i-det')
    expect(normalizeInspection({ ...base, id: 'i-sp', _source: 'sp' }, names, dets).href)
      .toBe('/dashboard/reports/securityassistant/mcdonalds/inspection/i-sp')
    expect(normalizeInspection({ ...base, id: 'i-ps', _source: 'ps_sp' }, names, dets).href)
      .toBe('/dashboard/reports/securityassistant/planet-sports/inspection/i-ps')
  })

  it('inspection time: SP rows use inspected_at (visit), det and old rows use submitted_at', () => {
    const base = { submitted_by: 'u1', detachment_id: 'd1', submitted_at: '2026-10-08T09:00:00Z' }
    expect(normalizeInspection({ ...base, id: 'a', _source: 'sp', visit_date: '2026-10-05', inspected_at: '2026-10-05T02:00:00Z' }, names, dets))
      .toMatchObject({ occurredAt: '2026-10-05T02:00:00Z', title: 'Store inspection', id: 'insp:a:submitted' })
    expect(normalizeInspection({ ...base, id: 'b', _source: 'ps_sp', visit_date: null, inspected_at: '2026-10-08T09:00:00Z' }, names, dets))
      .toMatchObject({ occurredAt: '2026-10-08T09:00:00Z', title: 'Inspection submitted' })
    // det rows have no inspected_at; an sp row from before the migration reached prod has none either.
    expect(normalizeInspection({ ...base, id: 'c', _source: 'det', total_violations: 2 }, names, dets))
      .toMatchObject({ occurredAt: '2026-10-08T09:00:00Z', title: 'Inspection submitted · 2 violation(s)' })
    expect(normalizeInspection({ ...base, id: 'd', _source: 'sp' }, names, dets).occurredAt).toBe('2026-10-08T09:00:00Z')
  })

  it('every href resolves to a real page', async () => {
    const { routePatternFor } = await import('@/lib/nav/breadcrumbs/build-trail')
    const hrefs = [
      normalizeUir({ id: 'x' }, names, dets).href,
      normalizeInspection({ id: 'x', _source: 'det' }, names, dets).href,
      normalizeInspection({ id: 'x', _source: 'sp' }, names, dets).href,
      normalizeInspection({ id: 'x', _source: 'ps_sp' }, names, dets).href,
    ]
    for (const h of hrefs) expect(routePatternFor(h!.split('?')[0]), h).not.toBeNull()
  })
})
