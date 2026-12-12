import { describe, it, expect } from 'vitest'
import { buildCriticallyShortRows } from './critically-short-rows'
import type { MapRow } from './pin-record'

function row(overrides: Partial<MapRow>): MapRow {
  return {
    id: 'd1', name: 'Eton Cyberpod', status: 'operational', detachment_id: 'EW-001',
    client_id: 'c1', client_name: 'Eton', city: 'Pasig', area: 'NCR', contact_number: null,
    latitude: 14.5, longitude: 121.0, geocode_precision: 'rooftop', geocode_source: 'google',
    geocode_stale: false, dc_name: 'Dela Cruz', dc_contact: '0917', dc_employee_id: null, health: 'red',
    authorized: 35, on_duty: 30, drift_reconciled_at: null,
    pooled_into_detachment_id: null, pooled_into_name: null, ...overrides,
  }
}

describe('buildCriticallyShortRows', () => {
  it('emits a header row first', () => {
    const [header] = buildCriticallyShortRows([])
    expect(header).toEqual(['Site', 'Client', 'Area', 'City', 'Authorized', 'On-duty', 'Gap', 'Commander', 'Commander contact'])
  })
  it('keeps only red rows and computes the gap', () => {
    const rows = buildCriticallyShortRows([
      row({ id: 'a', name: 'Red A', health: 'red', authorized: 35, on_duty: 30 }),
      row({ id: 'b', name: 'Amber B', health: 'amber' }),
      row({ id: 'c', name: 'Green C', health: 'green' }),
    ])
    expect(rows).toHaveLength(2) // header + the one red row
    expect(rows[1]).toEqual(['Red A', 'Eton', 'NCR', 'Pasig', '35', '30', '5', 'Dela Cruz', '0917'])
  })
  it('never negative gap; null contacts become empty strings', () => {
    const rows = buildCriticallyShortRows([
      row({ name: 'Surplus', health: 'red', authorized: 10, on_duty: 12, dc_name: null, dc_contact: null, client_name: null }),
    ])
    expect(rows[1]).toEqual(['Surplus', '', 'NCR', 'Pasig', '10', '12', '0', '', ''])
  })
  it('skips rows with no name', () => {
    const rows = buildCriticallyShortRows([row({ name: '', health: 'red' })])
    expect(rows).toHaveLength(1) // header only
  })
})
