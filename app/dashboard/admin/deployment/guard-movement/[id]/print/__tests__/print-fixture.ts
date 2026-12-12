// Shared fixture for the single-AO print characterization test and the batch print tests.
import type { PrintDocProps } from '../MovementPrintDocument'

export function printProps(over: Partial<PrintDocProps> = {}): PrintDocProps {
  return {
    report: {
      id: 'r-1', title: 'Assignment Order', control_no: 'AO-2026-0001', report_date: '2026-10-09',
      report_time: '0600', shift: 'DS', remarks: '', created_at: '2026-10-08T00:00:00Z',
    },
    guard: { full_name: 'Dela Cruz, Juan', guard_code: 'G-100', previous_guard_codes: ['G-050'], position: 'SG' },
    detachment: { name: 'Store One', address_1: '1 Main St', address_2: 'Makati', phone: '0917' },
    client: { name: 'Client Co' },
    guardSupervisor: { full_name: 'Sup Visor', phone: '0999' },
    sic: { full_name: 'Sic Person', position: 'SIC' },
    preparedBy: { full_name: 'Prep Are', position: 'Deployment Officer', signature_url: null },
    approvedBy: { full_name: 'App Rove', position: 'Deployment Manager', signature_url: null },
    soundoffPhone: '0917-000-0000',
    footerText: 'Call the office',
    ddo: {
      ddoNo: 'DDO-1', dateLong: 'October 09, 2026', durationLabel: 'Oct 9 to Oct 10', guardName: 'Dela Cruz, Juan',
      designation: 'SG', place: 'Store One', shiftLabel: 'Day Shift',
      firearm: { kind: 'Shotgun', makeCal: '12ga', serial: 'S1', validity: '2027-01-01' },
      presidentName: 'Pres', presidentTitle: 'President', presidentSignatureUrl: '',
      opsManagerName: 'Ops', opsManagerTitle: 'Ops Manager', opsManagerSignatureUrl: '',
      custodianName: 'Cus', custodianTitle: 'Custodian', custodianSignatureUrl: '',
      adminOfficerName: 'Adm', adminOfficerTitle: 'Admin Officer', adminOfficerSignatureUrl: '',
      showCustodian: true, showAdminOfficer: true,
      agencyAddress: '', agencyLicenseNo: '', agencyEmail: 'a@b.c',
    },
    voidLabel: 'CANCELLED',
    ...over,
  }
}
