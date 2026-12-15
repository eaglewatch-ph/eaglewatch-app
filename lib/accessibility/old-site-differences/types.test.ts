import { describe, expect, it } from 'vitest'
import { displayOldSiteValue, isWritableField, mapOldSiteDiffRow, oldSiteFieldCountsOf, oldSiteSourceLabel, type OldSiteDiffRowRaw } from './types'

const raw = (over: Partial<OldSiteDiffRowRaw> = {}): OldSiteDiffRowRaw => ({
  code: 'ok', total_count: 3, employee_id: 'e1', guard_name: 'Test Guard', guard_code: 'T-001', detachment_name: 'Det A',
  field: 'contact', app_value: '09000000001', app_source: 'account_link', app_source_at: '2026-01-09T00:00:00Z',
  old_site_value: '09000000002', old_site_export_day: '2026-01-05', will_keep: true,
  contact_count: 1, civil_status_count: 1, address_count: 1, ...over,
})

describe('mapOldSiteDiffRow', () => {
  it('maps a full row', () => {
    expect(mapOldSiteDiffRow(raw())).toMatchObject({ key: 'e1:contact', employeeId: 'e1', field: 'contact', source: 'account_link', willKeep: true, oldSiteValue: '09000000002', exportDay: '2026-01-05' })
  })
  it('drops a refusal row, so a not_allowed answer never renders as a guard', () => {
    expect(mapOldSiteDiffRow(raw({ code: 'not_allowed', employee_id: null, field: null }))).toBeNull()
  })
  it('drops a row of a field this page does not know, instead of showing a row with a made-up label and a write button', () => {
    expect(mapOldSiteDiffRow(raw({ field: 'barangay' }))).toBeNull()
    expect(mapOldSiteDiffRow(raw({ field: null }))).toBeNull()
  })
  it('keeps an address row whose app value is empty (the app holds none), but not one with no value at all', () => {
    expect(mapOldSiteDiffRow(raw({ field: 'address', app_value: '', old_site_value: '1 Test Street, Testville' }))?.appValue).toBe('')
    expect(mapOldSiteDiffRow(raw({ field: 'address', app_value: null }))).toBeNull()
  })
  it('reads an unknown source as other and a missing will_keep as "will be overwritten", never as kept', () => {
    const r = mapOldSiteDiffRow(raw({ app_source: 'something_new', will_keep: null }))
    expect(r?.source).toBe('other')
    expect(r?.willKeep).toBe(false)
  })
  it('does not turn the no_rows answer (an empty field, or a page past the end) into a guard row', () => {
    expect(mapOldSiteDiffRow(raw({ code: 'no_rows', employee_id: null, field: null, app_value: null, old_site_value: null, old_site_export_day: null, will_keep: null }))).toBeNull()
  })
  it('gives two fields of one guard two different keys (a row key that repeats makes the list drop or merge a row)', () => {
    expect(mapOldSiteDiffRow(raw({ field: 'civil_status' }))?.key).not.toBe(mapOldSiteDiffRow(raw())?.key)
  })
})

describe('oldSiteFieldCountsOf', () => {
  it('reads the three sizes off a no_rows answer too, so an empty field still shows the other tabs\' counts', () => {
    expect(oldSiteFieldCountsOf(raw({ code: 'no_rows', total_count: 0, contact_count: 7, civil_status_count: 2, address_count: 0 }))).toEqual({ contact: 7, civilStatus: 2, address: 0 })
  })
  it('gives no counts when one is missing (an older answer), never a made-up zero', () => {
    expect(oldSiteFieldCountsOf(raw({ address_count: null }))).toBeNull()
    expect(oldSiteFieldCountsOf(undefined)).toBeNull()
  })
})

describe('isWritableField', () => {
  it('never offers a write for an address (the app\'s address is the newer one; HR fixes the old site)', () => {
    expect(isWritableField('contact')).toBe(true)
    expect(isWritableField('civil_status')).toBe(true)
    expect(isWritableField('address')).toBe(false)
  })
})

describe('displayOldSiteValue', () => {
  it('shows the stored lower-case civil status with a capital and an empty value as a dash', () => {
    expect(displayOldSiteValue('civil_status', 'married')).toBe('Married')
    expect(displayOldSiteValue('address', '')).toBe('—')
    expect(displayOldSiteValue('contact', '09000000001')).toBe('09000000001')
  })
})

describe('oldSiteSourceLabel', () => {
  it('does not call an unconfirmed address an HR edit or import (a guard\'s own update still waiting for its check lands here)', () => {
    expect(oldSiteSourceLabel('address', 'other')).not.toMatch(/^HR edit or import/)
    expect(oldSiteSourceLabel('address', 'other')).toMatch(/guard's update/)
    expect(oldSiteSourceLabel('contact', 'other')).toBe('HR edit or import')
  })
})
