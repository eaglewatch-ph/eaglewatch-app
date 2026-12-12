import { describe, it, expect } from 'vitest'
import { buildSampleDdoPrintGroup } from './sample'
import type { DdoSnapshot } from './types'

const snapshot: DdoSnapshot = {
  roster: [],
  signatories: {
    presidentName: 'P', presidentTitle: 'President', presidentSignatureUrl: '',
    opsManagerName: 'O', opsManagerTitle: 'Ops', opsManagerSignatureUrl: '',
    custodianName: 'C', custodianTitle: 'Custodian', custodianSignatureUrl: '',
    adminOfficerName: 'A', adminOfficerTitle: 'Admin', adminOfficerSignatureUrl: '',
  },
  header: { agencyAddress: 'Addr', agencyLicenseNo: 'LIC', agencyEmail: 'a@b.com' },
}

describe('buildSampleDdoPrintGroup', () => {
  it('produces a non-empty single-page group with sample guards + configured signatories', () => {
    const g = buildSampleDdoPrintGroup({ snapshot, dateLong: 'June 28, 2026' })
    expect(g.voidLabel).toBeNull()
    expect(g.pages.length).toBe(1)
    expect(g.pages[0].rows.length).toBeGreaterThanOrEqual(2)
    expect(g.pages[0].signatories.presidentName).toBe('P')
    expect(g.pages[0].agencyEmail).toBe('a@b.com')
    expect(g.pages[0].dateLong).toBe('June 28, 2026')
  })
})
