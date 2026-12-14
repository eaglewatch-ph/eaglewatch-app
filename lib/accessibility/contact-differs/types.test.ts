import { describe, expect, it } from 'vitest'
import { mapContactDiffRow, type ContactDiffRowRaw } from './types'

const raw = (over: Partial<ContactDiffRowRaw> = {}): ContactDiffRowRaw => ({
  code: 'ok', total_count: 3, employee_id: 'e1', guard_name: 'Test Guard', guard_code: 'T-001', detachment_name: 'Det A',
  app_number: '09000000001', app_source: 'account_link', app_source_at: '2026-01-09T00:00:00Z',
  old_site_number: '09000000002', old_site_export_day: '2026-01-05', will_keep: true, ...over,
})

describe('mapContactDiffRow', () => {
  it('maps a full row', () => {
    expect(mapContactDiffRow(raw())).toMatchObject({ employeeId: 'e1', source: 'account_link', willKeep: true, oldSiteNumber: '09000000002', exportDay: '2026-01-05' })
  })
  it('drops a refusal row, so a not_allowed answer never renders as a guard', () => {
    expect(mapContactDiffRow(raw({ code: 'not_allowed', employee_id: null }))).toBeNull()
  })
  it('reads an unknown source as other and a missing will_keep as "will be overwritten", never as kept', () => {
    const r = mapContactDiffRow(raw({ app_source: 'something_new', will_keep: null }))
    expect(r?.source).toBe('other')
    expect(r?.willKeep).toBe(false)
  })
})
