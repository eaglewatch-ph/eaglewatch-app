import { describe, it, expect } from 'vitest'
import {
  severityForPinError,
  formatCoords,
  describePinError,
  type WronglyPinnedDetachment,
} from '@/lib/dashboard/wrongly-pinned'
import { wronglyPinnedDetachmentsRule } from '@/lib/dashboard/anomalies/rules/wrongly-pinned-detachments'

function row(over: Partial<WronglyPinnedDetachment> = {}): WronglyPinnedDetachment {
  return {
    detachment_id: 'det-1',
    detachment_name: 'McDo Blas Oples',
    client_name: 'McDonalds',
    city: 'Marilao, Bulacan',
    geocode_precision: 'rooftop',
    geocode_source: 'google',
    pin_lat: 14.759018,
    pin_lng: 120.943889,
    suggested_lat: 14.850573,
    suggested_lng: 120.804921,
    guards: 3,
    far_guards: 3,
    total_rows: 30,
    median_km: 18.08,
    spread_m: 8,
    confirmed: true,
    last_row_date: '2026-08-08',
    ...over,
  }
}

describe('severityForPinError', () => {
  it('is danger once a confirmed error reaches the misfile card floor', () => {
    // At this range the bad pin corrupts two other surfaces: it manufactures
    // false misfile clusters, and it warns an innocent guard every shift.
    expect(severityForPinError(row({ confirmed: true, median_km: 18.08 }))).toBe('danger')
    expect(severityForPinError(row({ confirmed: true, median_km: 10 }))).toBe('danger')
  })

  it('is warn for a confirmed error below the floor', () => {
    expect(severityForPinError(row({ confirmed: true, median_km: 9.99 }))).toBe('warn')
    expect(severityForPinError(row({ confirmed: true, median_km: 1.24 }))).toBe('warn')
  })

  it('never escalates an unconfirmed single-guard site, however far off', () => {
    // Planet Sports Tagum City is 42.9 km out but has one guard — from the data
    // alone that is indistinguishable from that guard filing at the wrong store,
    // so it must not read as a settled fact.
    expect(severityForPinError(row({ confirmed: false, median_km: 42.87 }))).toBe('warn')
  })
})

describe('formatCoords', () => {
  it('renders 6 decimal places', () => {
    expect(formatCoords(14.850573, 120.804921)).toBe('14.850573, 120.804921')
    expect(formatCoords(14.85, 120.8)).toBe('14.850000, 120.800000')
  })

  it('returns null when either half is missing', () => {
    expect(formatCoords(null, 120.8)).toBeNull()
    expect(formatCoords(14.85, null)).toBeNull()
  })

  it('does not treat a zero coordinate as missing', () => {
    // 0 is falsy — a naive `!lat` check would drop the equator.
    expect(formatCoords(0, 0)).toBe('0.000000, 0.000000')
  })
})

describe('describePinError', () => {
  it('names the guard count and the suggested pin for a confirmed site', () => {
    const s = describePinError(row())
    expect(s).toContain('all 3 guards')
    expect(s).toContain('18 km away')
    expect(s).toContain('30 sound-offs')
    expect(s).toContain('suggested pin 14.850573, 120.804921')
    expect(s).toContain('McDonalds')
  })

  it('says out loud that a single-guard site is not settled', () => {
    expect(describePinError(row({ confirmed: false, guards: 1, far_guards: 1 }))).toContain(
      'needs a second guard to confirm',
    )
  })

  it('never suggests a pin for an unconfirmed site', () => {
    // The suggested pin on a single-guard site is wherever that one guard
    // stands. If they are misfiling, that is another client's site — Accenture
    // Cybergate One computes a pin sitting on McDo Store 140 Road. Printing
    // it invites moving the wrong record.
    const s = describePinError(
      row({ confirmed: false, guards: 1, far_guards: 1, suggested_lat: 14.944902, suggested_lng: 120.841419 }),
    )
    expect(s).not.toContain('suggested pin')
    expect(s).not.toContain('14.944902')
  })

  it('keeps one decimal for short distances and rounds long ones', () => {
    expect(describePinError(row({ median_km: 1.24 }))).toContain('1.2 km away')
    expect(describePinError(row({ median_km: 18.08 }))).toContain('18 km away')
  })

  it('omits the suggested pin rather than printing a half-coordinate', () => {
    const s = describePinError(row({ suggested_lat: null }))
    expect(s).not.toContain('suggested pin')
    expect(s).toContain('30 sound-offs')
  })
})

describe('wronglyPinnedDetachmentsRule', () => {
  it('links each site to the geocoding page, where its pin can be moved', async () => {
    // The profile has no pin field, so a link there leaves the office with nowhere to fix it.
    const supabase = { rpc: async () => ({ data: [row()], error: null }) }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await wronglyPinnedDetachmentsRule.compute({ supabase: supabase as any, today: '2026-10-07' })
    expect(result.items[0].href).toBe('/dashboard/admin/clients/detachments/geocoding?site=det-1')
  })
})
