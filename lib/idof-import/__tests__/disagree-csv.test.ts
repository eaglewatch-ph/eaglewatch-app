import { describe, it, expect } from 'vitest'
import { buildDisagreeCsv } from '../disagree-csv'
import type { DisagreementItem, LineItem } from '../types'

const baseItem: LineItem = {
  rowRef: 'abc:1:day', line: 12, site: 'Site A', shift: 'day',
  requestType: 'increase', postType: 'permanent', postAssignment: 'General',
  startDate: '2024-05-01', endDate: null, hoursPerDay: 12,
  counts: { mon: 2, tue: 2, wed: 2, thu: 2, fri: 2, sat: 2, sun: 2 },
  idofNumber: null, idofType: null, remarks: null,
  reportedBy: null, reportedDate: null, receivedBy: null, receivedDate: null,
  informed: false, flags: [],
}

describe('buildDisagreeCsv', () => {
  it('emits one row per differing field with the entry edit deep-link', () => {
    const items: DisagreementItem[] = [{
      item: baseItem, detachmentId: 'd1', detachmentName: 'Site A', entryId: 'e1',
      kind: 'value_mismatch',
      diffs: [
        { field: 'post_type', sheet: 'temporary', app: 'permanent' },
        { field: 'end_date', sheet: '2024-06-30', app: '—' },
      ],
    }]
    const lines = buildDisagreeCsv(items).split('\n')
    expect(lines[0]).toBe('Sheet line,Site,Kind,Field,Sheet value,App value,Fix link')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain('12,Site A,value mismatch,post_type,temporary,permanent')
    expect(lines[1]).toContain('/dashboard/admin/clients/detachments/d1/idofs/e1')
  })

  it('links no_app_match rows to the new-IDOF form; quotes commas/quotes; guards formulas', () => {
    const items: DisagreementItem[] = [{
      item: baseItem, detachmentId: 'd1', detachmentName: 'Site, "A"', entryId: null,
      kind: 'no_app_match',
      diffs: [{ field: 'entry', sheet: '=SUM(1)', app: 'no entry found' }],
    }]
    const csv = buildDisagreeCsv(items)
    expect(csv).toContain('/dashboard/admin/clients/detachments/d1/idofs/new')
    expect(csv).toContain('"Site, ""A"""')
    expect(csv).toContain(",'=SUM(1),") // leading apostrophe defuses the formula in Sheets/Excel
  })
})
