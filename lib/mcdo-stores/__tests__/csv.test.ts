import { describe, it, expect } from 'vitest'
import { buildStoresCsv } from '../csv'
import type { McdoStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/types'

const base: McdoStore = {
  id: '1', store_code: '742', store_name: 'Malasiqui', region: 'NORTH', pc: 'AYA',
  agency: 'Eaglewatch',
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Zhovek Quvrath', rgm_contact: '9000000345',
  rgm_email: 'zhovek.quvrath+synthetic@mcd.com.ph',
  source_quarter: 'May 2026', manually_edited: false, edited_at: null, closed_at: null,
  detachment_id: null, detachment_name: 'McDo Malasiqui', sa_name: 'Ana Reyes',
}

describe('buildStoresCsv', () => {
  it('emits a header + one row per store', () => {
    const csv = buildStoresCsv([base])
    const lines = csv.trim().split('\n')
    expect(lines[0]).toContain('store_code')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('742')
    expect(lines[1]).toContain('Malasiqui')
  })
  it('quotes values containing commas', () => {
    const csv = buildStoresCsv([{ ...base, store_name: 'Edsa, Boni' }])
    expect(csv).toContain('"Edsa, Boni"')
  })
  it('escapes embedded double-quotes', () => {
    const csv = buildStoresCsv([{ ...base, rgm_name: 'Jose "JR" Cruz' }])
    expect(csv).toContain('"Jose ""JR"" Cruz"')
  })
  it('includes agency and sa_name columns', () => {
    const csv = buildStoresCsv([base])
    const [header, row] = csv.trim().split('\n')
    expect(header).toContain('agency')
    expect(header).toContain('sa_name')
    expect(row).toContain('Eaglewatch')
    expect(row).toContain('Ana Reyes')
  })
  it('neutralizes formula-injection in cell values', () => {
    const csv = buildStoresCsv([{ ...base, store_name: '=cmd|calc' }])
    expect(csv).toContain("'=cmd|calc")
  })
})
