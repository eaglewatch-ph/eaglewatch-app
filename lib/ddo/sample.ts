// Pure builder for a synthetic "sample" DDO print group, used only by the
// test-email button when no real current DDO exists. Uses the CONFIGURED
// signatories + header (passed in) so the test PDF looks real.
import type { DdoPrintGroup, DdoSignatoryVisibility } from './print-groups'
import type { DdoSnapshot } from './types'

export function buildSampleDdoPrintGroup(opts: {
  snapshot: DdoSnapshot
  dateLong: string
  /** Optional render-time signatory visibility so the delivery-test sample
   *  mirrors what a real DDO would print. Both default to shown. */
  visibility?: DdoSignatoryVisibility
}): DdoPrintGroup {
  const { snapshot, dateLong, visibility } = opts
  return {
    voidLabel: null,
    pages: [
      {
        agencyEmail: snapshot.header.agencyEmail,
        ddoNo: 'TEST-SAMPLE',
        dateLong,
        durationLabel: 'Sample period (delivery test)',
        place: 'SAMPLE DETACHMENT',
        shiftLabel: '12 Hours',
        signatories: snapshot.signatories,
        showCustodian: visibility?.showCustodian !== false,
        showAdminOfficer: visibility?.showAdminOfficer !== false,
        rows: [
          { name: 'JUAN DELA CRUZ', designation: 'Detachment Commander', firearm: { kind: 'Pistol', makeCal: '9mm', serial: 'SAMPLE-001', validity: '2027-12-31' } },
          { name: 'PEDRO SANTOS', designation: 'Security Guard', firearm: { kind: '—', makeCal: '—', serial: '—', validity: '—' } },
          { name: 'MARIA REYES', designation: 'Security Guard', firearm: { kind: '—', makeCal: '—', serial: '—', validity: '—' } },
        ],
      },
    ],
  }
}
