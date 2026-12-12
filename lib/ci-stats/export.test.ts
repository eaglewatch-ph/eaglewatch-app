import { describe, it, expect } from 'vitest'
import { stripDeliveryForExport, redactCsvCellForExport } from './export'
import { CI_ADMIN_ONLY_ROW_COLUMNS } from './viewer-projection'
import { FIXTURE } from './__fixtures__/result'

describe('stripDeliveryForExport (D3 / D17b)', () => {
  it('returns the result unchanged for an admin', () => {
    const out = stripDeliveryForExport(FIXTURE, true)
    expect(out.delivery).toBe(FIXTURE.delivery)
    expect(out.data_quality.no_delivery_record).toBe(FIXTURE.data_quality.no_delivery_record)
  })

  it('omits delivery and no_delivery_record for a non-admin', () => {
    const out = stripDeliveryForExport(FIXTURE, false)
    expect('delivery' in out).toBe(false)
    expect('no_delivery_record' in out.data_quality).toBe(false)
    // Was asserted as RETAINED until 2026-09-11 — the test encoded the leak.
    // bounced_failed is a delivery outcome and DataQualityList.tsx renders it
    // behind isAdmin, so an export must not carry it either.
    expect('bounced_failed' in out.data_quality).toBe(false)
  })

  it('leaves every other data_quality key and guard_days intact for a non-admin', () => {
    const out = stripDeliveryForExport(FIXTURE, false)
    expect(out.data_quality.no_site).toBe(FIXTURE.data_quality.no_site)
    expect(out.guard_days).toEqual(FIXTURE.guard_days)
  })
})

describe('redactCsvCellForExport (D3 / D17b, CSV twin of stripDeliveryForExport)', () => {
  it('empties the delivery_status cell for a non-admin', () => {
    expect(redactCsvCellForExport('delivery_status', 'delivered', false)).toBe('')
  })
  it('passes the delivery_status cell through unchanged for an admin', () => {
    expect(redactCsvCellForExport('delivery_status', 'delivered', true)).toBe('delivered')
  })
  it('empties the resent cell for a non-admin too', () => {
    // `resent` joined the rule on 2026-09-14: it is the per-row form of
    // delivery.resends, which DeliveryStatus.tsx has always treated as
    // admin-only — so the summary hid the aggregate while the CSV handed over
    // every instance of it.
    expect(redactCsvCellForExport('resent', true, false)).toBe('')
    expect(redactCsvCellForExport('resent', true, true)).toBe(true)
  })
  it('empties exactly the columns the shared rule names, and no others', () => {
    // Reads the list rather than restating it: the page projection and the CSV
    // must not be able to disagree about which columns are admin-only.
    for (const c of CI_ADMIN_ONLY_ROW_COLUMNS) expect(redactCsvCellForExport(c, 'x', false)).toBe('')
    expect(CI_ADMIN_ONLY_ROW_COLUMNS.length).toBeGreaterThan(0)
  })
  it('leaves a similarly-named column (review_status) untouched for a non-admin', () => {
    // Guards against a matcher that keys on a name PATTERN ("*status") instead
    // of the exact column — the review workflow's status is not delivery data.
    expect(redactCsvCellForExport('review_status', 'open', false)).toBe('open')
  })
  it('passes every other column through unchanged regardless of admin', () => {
    expect(redactCsvCellForExport('site', 'McDonalds Ortigas', false)).toBe('McDonalds Ortigas')
    expect(redactCsvCellForExport('cctv_given', true, false)).toBe(true)
  })
})
