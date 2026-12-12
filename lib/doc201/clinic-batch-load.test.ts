import { describe, it, expect } from 'vitest'
import { groupClinicRows, type ClinicRow } from './clinic-batch-load'

const row = (over: Partial<ClinicRow> = {}): ClinicRow => ({
  detachmentId: 'd1',
  detachmentName: 'HTI Panel',
  employeeId: 'e1',
  guardName: 'Santos, Maria',
  guardCode: 'EW-001',
  docLabel: 'Chest PA',
  expiryDate: '2026-08-14',
  ...over,
})

describe('groupClinicRows', () => {
  it('groups by detachment alphabetically', () => {
    const g = groupClinicRows([
      row({ detachmentId: 'd2', detachmentName: 'Zeta Site' }),
      row({ detachmentId: 'd3', detachmentName: 'Alpha Site' }),
    ])
    expect(g.map((x) => x.detachmentName)).toEqual(['Alpha Site', 'Zeta Site'])
  })

  it('puts unassigned guards last regardless of name', () => {
    const g = groupClinicRows([
      row({ detachmentId: null, detachmentName: 'Unassigned' }),
      row({ detachmentId: 'd3', detachmentName: 'Zeta Site' }),
    ])
    expect(g.map((x) => x.detachmentName)).toEqual(['Zeta Site', 'Unassigned'])
  })

  it('sorts rows within a detachment by guard name', () => {
    const g = groupClinicRows([
      row({ guardName: 'Zumbek, Bel' }),
      row({ guardName: 'Abelo, Ana' }),
    ])
    expect(g[0].rows.map((r) => r.guardName)).toEqual(['Abelo, Ana', 'Zumbek, Bel'])
  })

  it('keeps a guard with two due docs as two rows', () => {
    const g = groupClinicRows([
      row({ guardName: 'Abelo, Ana', docLabel: 'APE' }),
      row({ guardName: 'Abelo, Ana', docLabel: 'Chest PA' }),
    ])
    expect(g[0].rows).toHaveLength(2)
  })

  it('counts guards distinctly from documents', () => {
    const g = groupClinicRows([
      row({ employeeId: 'e1', guardName: 'Abelo, Ana', docLabel: 'APE' }),
      row({ employeeId: 'e1', guardName: 'Abelo, Ana', docLabel: 'Chest PA' }),
      row({ employeeId: 'e2', guardName: 'Cruz, Bea', docLabel: 'APE' }),
    ])
    expect(g[0].guardCount).toBe(2)
    expect(g[0].rows).toHaveLength(3)
  })

  it('counts two same-named guards with different ids as 2, not 1', () => {
    const g = groupClinicRows([
      row({ employeeId: 'e1', guardName: 'Santos, Maria', docLabel: 'APE' }),
      row({ employeeId: 'e2', guardName: 'Santos, Maria', docLabel: 'APE' }),
    ])
    expect(g[0].guardCount).toBe(2)
    expect(g[0].rows).toHaveLength(2)
  })
})
