import { describe, it, expect } from 'vitest'
import { recsToDdoPrintGroups, type DdoPrintRec } from '@/lib/ddo/print-groups'
import type { DdoSignatories } from '@/lib/ddo/types'

const sig: DdoSignatories = {
  presidentName: 'P', presidentTitle: 'President', presidentSignatureUrl: '',
  opsManagerName: 'O', opsManagerTitle: 'Ops Manager', opsManagerSignatureUrl: '',
  custodianName: 'C', custodianTitle: 'Custodian', custodianSignatureUrl: '',
  adminOfficerName: 'A', adminOfficerTitle: 'Admin Officer', adminOfficerSignatureUrl: '',
}
const firearm = { kind: '', makeCal: '', serial: '', validity: '' }
function roster(n: number) {
  return Array.from({ length: n }, (_, i) => ({ employeeId: `e${i}`, name: `Guard ${i}`, designation: 'Guard', firearm }))
}
function rec(over: Partial<DdoPrintRec>): DdoPrintRec {
  return {
    id: 'x', ddo_no: '2026-06-01-1', issued_date: '2026-06-01', period_label: 'June 01–30, 2026',
    shift_hours: 12, voided_at: null, detachments: { name: 'Alpha' },
    snapshot: { roster: roster(2), signatories: sig, header: { agencyAddress: '', agencyLicenseNo: '', agencyEmail: 'ops@x.ph' } },
    ...over,
  }
}

describe('recsToDdoPrintGroups', () => {
  it('maps one record to one group with agency email + ddoNo + place', () => {
    const [g] = recsToDdoPrintGroups([rec({})])
    expect(g.voidLabel).toBeNull()
    expect(g.pages).toHaveLength(1)
    expect(g.pages[0].ddoNo).toBe('2026-06-01-1')
    expect(g.pages[0].place).toBe('Alpha')
    expect(g.pages[0].agencyEmail).toBe('ops@x.ph')
    expect(g.pages[0].durationLabel).toBe('June 01–30, 2026')
    expect(g.pages[0].rows).toHaveLength(2)
  })
  it('an empty roster still yields one (shell) page', () => {
    const [g] = recsToDdoPrintGroups([rec({ snapshot: { roster: [], signatories: sig, header: { agencyAddress: '', agencyLicenseNo: '', agencyEmail: '' } } })])
    expect(g.pages).toHaveLength(1)
    expect(g.pages[0].rows).toHaveLength(0)
  })
  it('chunks > 33 guards across multiple pages', () => {
    const [g] = recsToDdoPrintGroups([rec({ snapshot: { roster: roster(34), signatories: sig, header: { agencyAddress: '', agencyLicenseNo: '', agencyEmail: '' } } })])
    expect(g.pages).toHaveLength(2)
  })
  it('voided records carry the VOIDED label', () => {
    const [g] = recsToDdoPrintGroups([rec({ voided_at: '2026-06-02T00:00:00Z' })])
    expect(g.voidLabel).toBe('VOIDED')
  })
  it('preserves the requested id order', () => {
    const groups = recsToDdoPrintGroups(
      [rec({ id: 'a', ddo_no: 'AA' }), rec({ id: 'b', ddo_no: 'BB' })],
      ['b', 'a'],
    )
    expect(groups.map((g) => g.pages[0].ddoNo)).toEqual(['BB', 'AA'])
  })
})
