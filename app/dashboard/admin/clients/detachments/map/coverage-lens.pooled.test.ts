// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { coverageRowToPin } from './coverage-lens'
import { pinTooltipText } from './pin-tooltip'
import { pinLabelText } from './pin-label'
import type { MapRow } from './pin-record'

const row = (over: Partial<MapRow>): MapRow => ({
  id: 'd1', name: 'Sub Store', status: 'operational', detachment_id: null, client_id: null, client_name: null,
  city: null, area: null, contact_number: null, latitude: 14.6, longitude: 121.0,
  geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null,
  dc_name: null, dc_contact: null, dc_employee_id: null,
  health: 'pooled', authorized: 3, on_duty: 0, drift_reconciled_at: null,
  pooled_into_detachment_id: 'm', pooled_into_name: 'Main Store', ...over,
})

describe('coverageRowToPin — a pooled sub never carries a verdict on the map', () => {
  it('has no coverage figures, so hover tooltip and always-on label show the name only', () => {
    const pin = coverageRowToPin(row({}))!
    expect(pin.coverage).toBeUndefined()
    expect(pin.healthKey).toBe('pooled')
    expect(pinTooltipText(pin)).toBe('Sub Store')
    expect(pinLabelText(pin)).toBe('Sub Store')
    // the popup keeps its "Pooled with <main>" line
    expect(pin.popup.rows).toContainEqual(['Coverage', 'Pooled with Main Store'])
  })
  it('a normal row keeps coverage on the pin', () => {
    const pin = coverageRowToPin(row({ health: 'amber', authorized: 12, on_duty: 8, pooled_into_detachment_id: null, pooled_into_name: null }))!
    expect(pin.coverage).toEqual({ onDuty: 8, authorized: 12 })
    expect(pinTooltipText(pin)).toBe('Sub Store · On duty 8/12 · 4 short')
  })
})
