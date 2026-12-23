import { describe, expect, it } from 'vitest'
import { buildChecklist201 } from '../checklist-201'
import type { DocumentType } from '../document-types'
import type { DocumentRecord } from '../documents'

const TODAY = '2027-03-10'

let n = 0
const type = (key: string, o: Partial<DocumentType> = {}): DocumentType => ({
  id: `type-${key}`, key, label: key.toUpperCase(), default_validity_months: null, requires_expiry: true, is_required: false,
  applies_to: 'all', reminder_days: [60, 30, 7], sort_order: (n += 10), is_active: true, ...o,
})
const rec = (typeKey: string, o: Partial<DocumentRecord> = {}): DocumentRecord => ({
  id: `rec-${typeKey}`, employee_id: 'emp-1', document_type_id: `type-${typeKey}`, document_number: null, issue_date: null,
  expiry_date: null, file_path: `emp-1/${typeKey}.pdf`, file_name: `${typeKey}.pdf`, file_size: 100, mime_type: 'application/pdf', remarks: null, ...o,
})
const guard = { isSupervisor: false }

describe('buildChecklist201', () => {
  // Failure caught: a document type nobody has filed yet vanishes from the tab, so HR cannot see (or upload) what is missing.
  it('lists a type with no record as "Not on file", in catalog order, in the right table', () => {
    const types = [type('pltc'), type('bio_data', { requires_expiry: false }), type('firing')]
    const c = buildChecklist201(types, [], guard, TODAY)
    expect(c.expiring.map((r) => r.type.key)).toEqual(['pltc', 'firing'])
    expect(c.nonExpiring.map((r) => r.type.key)).toEqual(['bio_data'])
    expect([...c.expiring, ...c.nonExpiring].every((r) => r.status === 'not_on_file' && r.record === null && !r.hasFile)).toBe(true)
  })

  // Failure caught: a guard is shown (and counted against) papers only a supervisor holds.
  it('hides a supervisor-only type from a plain guard and shows it to a supervisor', () => {
    const types = [type('bssc', { applies_to: 'supervisor' }), type('tin', { requires_expiry: false })]
    expect(buildChecklist201(types, [], guard, TODAY).expiring).toEqual([])
    expect(buildChecklist201(types, [], { isSupervisor: true }, TODAY).expiring.map((r) => r.type.key)).toEqual(['bssc'])
  })

  // Failure caught: the header line ("N of M on file, X expired, Y due this month") disagrees with the rows under it.
  it('counts on file, expired and due this month from the listed rows only', () => {
    const types = [type('a'), type('b'), type('c'), type('d'), type('e', { requires_expiry: false }), type('f', { requires_expiry: false })]
    const records = [
      rec('a', { expiry_date: '2027-03-01' }), // expired 9 days ago
      rec('b', { expiry_date: '2027-03-25' }), // due this month
      rec('c', { expiry_date: '2027-05-02' }), // later
      rec('e'),
    ]
    const c = buildChecklist201(types, records, guard, TODAY)
    expect(c.counts).toEqual({ onFile: 4, total: 6, expired: 1, dueThisMonth: 1 })
    expect(c.expiring.map((r) => [r.type.key, r.status])).toEqual([
      ['a', 'expired'], ['b', 'expiring_soon'], ['c', 'valid'], ['d', 'not_on_file'],
    ])
    expect(c.expiring[0].statusText).toBe('Expired 9 days ago')
    expect(c.expiring[2].statusText).toBe('53 days left')
  })

  // Failure caught: a scan filed under a type HR later switched off (or one that does not apply to this person) disappears from the tab.
  it('keeps a record of an inactive or inapplicable type under "Other records"', () => {
    const types = [type('old', { is_active: false }), type('bssc', { applies_to: 'supervisor' }), type('tin', { requires_expiry: false })]
    const c = buildChecklist201(types, [rec('old'), rec('bssc'), rec('tin')], guard, TODAY)
    expect(c.other.map((o) => o.record.document_type_id).sort()).toEqual(['type-bssc', 'type-old'])
    expect(c.counts.total).toBe(1)
  })

  // Failure caught: the resignation letter's date (the last working day) is read as an expiry and shows a guard as "expired".
  it('never lists the resignation letter as an expiring row', () => {
    const types = [type('resignation_letter')]
    const c = buildChecklist201(types, [rec('resignation_letter', { expiry_date: '2027-01-01' })], guard, TODAY)
    expect(c.expiring).toEqual([])
    expect(c.other).toHaveLength(1)
    expect(c.counts.expired).toBe(0)
  })

  // Failure caught: a guard whose licence date lives only on the employee row reads "Not on file" for the Security License.
  it('reads the Security License date from the employee when its record has none', () => {
    const types = [type('security_license')]
    const c = buildChecklist201(types, [], { isSupervisor: false, licenseExpiry: '2027-03-01' }, TODAY)
    expect(c.expiring[0]).toMatchObject({ status: 'expired', record: null })
  })

  // Failure caught: a renewal HR has not reviewed (a placeholder record with no date) reads "On file" and is counted.
  it('does not count a renewal awaiting review as on file', () => {
    const c = buildChecklist201([type('nbi')], [rec('nbi', { pending_renewal_id: 'sub-1' })], guard, TODAY)
    expect(c.expiring[0]).toMatchObject({ status: 'not_on_file', statusText: 'Renewal awaiting review' })
    expect(c.counts.onFile).toBe(0)
  })

  // Failure caught: the dates are changed without a new file and the old scan is presented as the current document.
  it('marks a scan made for an earlier version as old, an unstamped or current one not', () => {
    const types = [type('a'), type('b'), type('c'), type('security_license')]
    const c = buildChecklist201(types, [
      rec('a', { generation: 'g2', file_generation: 'g1' }), rec('b', { generation: 'g2', file_generation: 'g2' }), rec('c', { generation: 'g2' }),
      rec('security_license', { file_license_generation: 'l1' }),
    ], { isSupervisor: false, licenseGeneration: 'l2' }, TODAY)
    expect(c.expiring.map((r) => r.oldScan)).toEqual([true, false, false, true])
  })
})
