import { describe, it, expect } from 'vitest'
import { buildDdoSnapshot } from '@/lib/ddo/snapshot'
import { DDO_DEFAULTS } from '@/lib/ddo/constants'

const emp = (id: string, full_name: string, position: string | null) => ({ id, full_name, position, status: 'on_duty' })

describe('buildDdoSnapshot', () => {
  it('sorts leadership (OIC/supervisor) first, then alphabetically', () => {
    const roster = buildDdoSnapshot(
      [emp('1', 'Zumbek, Bel', 'Guard'), emp('2', 'Cruz, Ana', 'OIC'), emp('3', 'Bautista, Cid', 'Guard')],
      new Map(), {},
    ).roster
    expect(roster.map((r) => r.name)).toEqual(['Cruz, Ana', 'Bautista, Cid', 'Zumbek, Bel'])
  })

  it('defaults designation to "Guard" when position is blank', () => {
    const roster = buildDdoSnapshot([emp('1', 'Cruz, Ana', null), emp('2', 'Dela, Bo', '  ')], new Map(), {}).roster
    expect(roster.every((r) => r.designation === 'Guard')).toBe(true)
  })

  it('fills firearm cells with "—" when no firearm row, values when present', () => {
    const fa = new Map([['1', { kind: 'Pistol', makeCal: 'Glock 17', serial: 'X1', validity: '2025' }]])
    const { roster } = buildDdoSnapshot([emp('1', 'Cruz, Ana', 'Guard'), emp('2', 'Dela, Bo', 'Guard')], fa, {})
    expect(roster[0].firearm).toEqual({ kind: 'Pistol', makeCal: 'Glock 17', serial: 'X1', validity: '2025' })
    expect(roster[1].firearm).toEqual({ kind: '—', makeCal: '—', serial: '—', validity: '—' })
  })

  it('falls back to DDO_DEFAULTS for ALL FOUR signatories + header when settings unset', () => {
    const { signatories, header } = buildDdoSnapshot([], new Map(), {})
    expect(signatories.presidentName).toBe(DDO_DEFAULTS.presidentName)
    expect(signatories.presidentSignatureUrl).toBe(DDO_DEFAULTS.presidentSignatureUrl)
    expect(signatories.opsManagerName).toBe(DDO_DEFAULTS.opsManagerName)
    expect(signatories.custodianName).toBe(DDO_DEFAULTS.custodianName)
    expect(signatories.adminOfficerName).toBe(DDO_DEFAULTS.adminOfficerName)
    expect(header.agencyEmail).toBe(DDO_DEFAULTS.agencyEmail)
    expect(header.agencyAddress).toBe('')
  })

  it('the defaults carry no person: names and signature refs are blank, titles + agency e-mail stay', () => {
    const { signatories } = buildDdoSnapshot([], new Map(), {})
    expect(signatories).toEqual({
      presidentName: '', presidentTitle: 'President', presidentSignatureUrl: '',
      opsManagerName: '', opsManagerTitle: 'Operations Manager', opsManagerSignatureUrl: '',
      custodianName: '', custodianTitle: 'Authorized Bonded Firearms Custodian', custodianSignatureUrl: '',
      adminOfficerName: '', adminOfficerTitle: 'Admin Officer', adminOfficerSignatureUrl: '',
    })
    expect(DDO_DEFAULTS.agencyEmail).toBeTruthy()
  })

  it('uses provided settings when present', () => {
    const { signatories, header } = buildDdoSnapshot([], new Map(), {
      ddo_president_name: 'New Pres', ddo_custodian_name: 'New Custodian',
      ddo_header_address: '123 Main St', ddo_header_license_no: 'LIC-9',
    })
    expect(signatories.presidentName).toBe('New Pres')
    expect(signatories.custodianName).toBe('New Custodian')
    expect(header.agencyAddress).toBe('123 Main St')
    expect(header.agencyLicenseNo).toBe('LIC-9')
  })

  it('returns an empty roster for zero employees', () => {
    expect(buildDdoSnapshot([], new Map(), {}).roster).toEqual([])
  })

  it('resolves designation from detachment_supervisors position (most specific)', () => {
    const supMap = new Map([['1', 'Detachment Commander']])
    const { roster } = buildDdoSnapshot([emp('1', 'Cefofo, Nole', null)], new Map(), {}, supMap)
    expect(roster[0].designation).toBe('Detachment Commander')
  })

  it('falls back to "Supervisor" when employee_type=supervisor and no ds position', () => {
    const e = { id: '1', full_name: 'Puvono, Ralele', position: null, status: 'on_duty', employee_type: 'supervisor' }
    const { roster } = buildDdoSnapshot([e], new Map(), {}, new Map())
    expect(roster[0].designation).toBe('Supervisor')
  })

  it('sorts DC → ADC → Supervisor → Reliever → Guards, alphabetical within rank', () => {
    const r = (id: string, full_name: string, employee_type: string) =>
      ({ id, full_name, position: null, status: 'on_duty', employee_type })
    const supMap = new Map([
      ['dc', 'Detachment Commander'],
      ['adc', 'Assistant Detachment Commander'],
      ['rel', 'Supervisor Reliever'],
    ])
    const { roster } = buildDdoSnapshot(
      [
        r('g2', 'Zumbek, Bel', 'guard'),
        r('rel', 'Cruz, Ana', 'supervisor'),
        r('dc', 'Reyes, Bob', 'supervisor'),
        r('g1', 'Abelo, Cid', 'guard'),
        r('adc', 'Lim, Dan', 'supervisor'),
        r('sup', 'Tan, Eve', 'supervisor'), // employee_type supervisor, no ds row → "Supervisor"
      ],
      new Map(), {}, supMap,
    )
    expect(roster.map((x) => `${x.name}:${x.designation}`)).toEqual([
      'Reyes, Bob:Detachment Commander',
      'Lim, Dan:Assistant Detachment Commander',
      'Tan, Eve:Supervisor',
      'Cruz, Ana:Supervisor Reliever',
      'Abelo, Cid:Guard',
      'Zumbek, Bel:Guard',
    ])
  })
})
