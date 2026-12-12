import { describe, it, expect } from 'vitest'
import {
  projectCiStatsForViewer, projectCiStatsForViewerOrNull, projectCiStatsRowsForViewer, projectCiStatsNowForViewer,
  CI_ADMIN_ONLY_DELIVERY_FIELDS, CI_ADMIN_ONLY_DATA_QUALITY_FIELDS, CI_ADMIN_ONLY_ROW_COLUMNS,
} from './viewer-projection'
import { CI_CSV_COLUMNS } from './csv-columns'
import { FIXTURE } from './__fixtures__/result'
import type { CiStatsNow } from './types'

// A delivery object with values a test can tell apart from the DB gate's zeros:
// 20260911130000 makes a non-admin's `status` buckets come back 0 anyway, so a
// fixture of zeros cannot distinguish "the projection removed it" from "the RPC
// never filled it in". These numbers are all non-zero on purpose.
const LOUD = {
  ...FIXTURE,
  delivery: {
    status: { delivered: 58, sent: 2, delivery_delayed: 1, bounced: 4, complained: 1, failed: 3, no_record: 7 },
    resends: 9,
    awaiting: [{ id: 'i1', ref: 'CI-1', site: 'McDonalds Ortigas', detachment_id: 'd1', resolved_at: '2026-08-20T01:00:00Z', days: 5 }],
    share_issued: 11, share_opened: 6, sites_without_recipient: 3,
  },
  data_quality: { ...FIXTURE.data_quality, no_delivery_record: 7, bounced_failed: 7, sites_without_recipient: 3, no_site: 2 },
}

describe('projectCiStatsForViewer (the one server→client rule, D3/D17b)', () => {
  it('returns the tier untouched for an admin', () => {
    const out = projectCiStatsForViewer(LOUD, true)
    expect(out).toBe(LOUD)
    expect(out.delivery?.status?.bounced).toBe(4)
    expect(out.data_quality?.no_delivery_record).toBe(7)
  })

  it('omits every admin-only delivery field for a non-admin', () => {
    const out = projectCiStatsForViewer(LOUD, false)
    for (const f of CI_ADMIN_ONLY_DELIVERY_FIELDS) expect(f in (out.delivery ?? {})).toBe(false)
  })

  it('keeps delivery.awaiting — LagCard and insights L5 render it to every viewer', () => {
    // Not an oversight: removing it would silently regress the "Awaiting email"
    // tile and the L5 insight for every SA and supervisor. See the module header.
    const out = projectCiStatsForViewer(LOUD, false)
    expect(out.delivery?.awaiting).toEqual(LOUD.delivery.awaiting)
  })

  it('omits both delivery-derived data_quality counters for a non-admin', () => {
    const out = projectCiStatsForViewer(LOUD, false)
    for (const f of CI_ADMIN_ONLY_DATA_QUALITY_FIELDS) expect(f in (out.data_quality ?? {})).toBe(false)
  })

  it('OMITS rather than zeroes — a zero is indistinguishable from the truth', () => {
    const out = projectCiStatsForViewer(LOUD, false)
    expect(out.data_quality?.no_delivery_record).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('no_delivery_record')
    expect(JSON.stringify(out)).not.toContain('share_opened')
  })

  it('leaves every other data_quality counter, guard_days and kpis intact', () => {
    const out = projectCiStatsForViewer(LOUD, false)
    expect(out.data_quality?.no_site).toBe(2)
    // data_quality.sites_without_recipient is its OWN ungated row on
    // DataQualityList — same name as the delivery field, different exposure.
    expect(out.data_quality?.sites_without_recipient).toBe(3)
    expect(out.guard_days).toEqual(LOUD.guard_days)
    expect(out.kpis).toBe(LOUD.kpis)
  })

  it('does not invent keys the tier never requested', () => {
    // The tiered store distinguishes "not fetched" from "fetched and empty" by
    // key presence, so the projection must not add `delivery` / `data_quality`
    // to a tier that did not ask for them.
    const out = projectCiStatsForViewer({ kpis: LOUD.kpis }, false)
    expect(Object.keys(out)).toEqual(['kpis'])
  })

  it('does not mutate its input', () => {
    projectCiStatsForViewer(LOUD, false)
    expect(LOUD.delivery.status.bounced).toBe(4)
    expect(LOUD.data_quality.bounced_failed).toBe(7)
  })

  it('projects the compare window too, and passes null through', () => {
    expect(projectCiStatsForViewerOrNull(null, false)).toBeNull()
    const out = projectCiStatsForViewerOrNull(LOUD, false)
    expect(out?.delivery?.status).toBeUndefined()
  })
})

describe('projectCiStatsRowsForViewer', () => {
  const rows = [
    { id: 'a', ref: 'CI-1', stage: 'emailed', review_status: 'resolved', delivery_status: 'bounced', resent: true, site: 'Ortigas' },
    { id: 'b', ref: 'CI-2', stage: 'open', review_status: 'open', delivery_status: 'no_record', resent: false, site: 'Makati' },
  ]

  it('returns rows untouched for an admin', () => {
    expect(projectCiStatsRowsForViewer(rows, true)).toBe(rows)
  })

  it('drops every admin-only column for a non-admin, on every row', () => {
    const out = projectCiStatsRowsForViewer(rows, false)
    expect(out).toHaveLength(2)
    for (const r of out) for (const c of CI_ADMIN_ONLY_ROW_COLUMNS) expect(c in r).toBe(false)
  })

  it('leaves a similarly-named column (review_status) and the rest of the row alone', () => {
    // The rule is scoped to exact column keys, not a "*status" name pattern —
    // the review workflow's status is not delivery data.
    const out = projectCiStatsRowsForViewer(rows, false)
    expect(out[0].review_status).toBe('resolved')
    expect(out[0].ref).toBe('CI-1')
    expect(out[0].id).toBe('a')
  })

  it('does not mutate its input', () => {
    projectCiStatsRowsForViewer(rows, false)
    expect(rows[0].delivery_status).toBe('bounced')
  })
})

describe('the field lists themselves', () => {
  it('every admin-only row column is a real CSV column', () => {
    // Anti-blindness: a renamed column would otherwise leave the rule matching
    // nothing and every run would look clean.
    for (const c of CI_ADMIN_ONLY_ROW_COLUMNS) expect(CI_CSV_COLUMNS as readonly string[]).toContain(c)
  })

  it('every admin-only field names a field that exists on the fixture', () => {
    for (const f of CI_ADMIN_ONLY_DELIVERY_FIELDS) expect(f in FIXTURE.delivery).toBe(true)
    for (const f of CI_ADMIN_ONLY_DATA_QUALITY_FIELDS) expect(f in FIXTURE.data_quality).toBe(true)
  })

  it('classifies every field of the delivery object', () => {
    // The type system asserts this at compile time (see the module); this is the
    // runtime half, so a field added to the RPC without a classification cannot
    // reach a viewer just because someone silenced the type error.
    expect([...CI_ADMIN_ONLY_DELIVERY_FIELDS, 'awaiting'].sort()).toEqual(Object.keys(FIXTURE.delivery).sort())
  })
})

describe('projectCiStatsNowForViewer (the board — identity, on purpose)', () => {
  // The board's projection exists for its BRAND, not for anything it removes.
  // These tests pin the identity so a later "tidy-up" that starts deleting keys
  // here — or that quietly swaps in the delivery rule — is red rather than a
  // silent functional regression for every viewer, admin included.
  const NOW: CiStatsNow = {
    generated_at: '2026-09-16T01:00:00Z',
    targets: { resolve_days: 14, email_days: 2 },
    tiles: { open: 12, past_target: 3, past_30d: 5, oldest_days: 41, oldest_ref: 'CI-7', oldest_id: 'i7', median_age_days: 9, awaiting_email: 4, awaiting_past_target: 1, cctv_outstanding: 2, cctv_no_form: 1 },
    owners: [{ user_id: 'u1', name: 'A. Owner', open: 5, oldest_days: 41, past_target: 2 }],
    age_buckets: { lt7: 4, d7_14: 3, d14_30: 2, gt30: 3 },
    cases: [],
    awaiting: [],
  }

  it('returns the SAME object for an admin', () => {
    expect(projectCiStatsNowForViewer(NOW, true)).toBe(NOW)
  })

  it('returns the same object for a non-admin too — nothing on the board is admin-only', () => {
    expect(projectCiStatsNowForViewer(NOW, false)).toBe(NOW)
  })

  it('a non-admin keeps every top-level key and every tile', () => {
    // Stated as key sets rather than a deep-equal so the failure message names
    // what went missing if somebody starts deleting.
    const out = projectCiStatsNowForViewer(NOW, false)
    expect(Object.keys(out).sort()).toEqual(Object.keys(NOW).sort())
    expect(Object.keys(out.tiles).sort()).toEqual(Object.keys(NOW.tiles).sort())
  })

  it('does not apply the DELIVERY rule to the board by mistake', () => {
    // `status` is an admin-only field NAME on `delivery`. The board has no
    // `delivery` object, but `owners`/`tiles` could grow a same-named field, and
    // a copy-pasted rule would strip it for every non-admin. Pin the shape.
    const out = projectCiStatsNowForViewer(NOW, false)
    expect(out.tiles.past_target).toBe(3)
    expect(out.owners[0].past_target).toBe(2)
  })
})
