import { describe, it, expect } from 'vitest'
import {
  arrivalPillLabel,
  arrivalSatisfierLabel,
  formatLateAmount,
  phtNowLocal,
  phtLocalToIso,
} from '@/lib/deployment-soundoff/pill'
import type { ArrivalStatus } from '@/lib/deployment-soundoff/arrival-status'

function status(over: Partial<ArrivalStatus>): ArrivalStatus {
  return {
    state: 'pending',
    late: false,
    minutesLate: null,
    satisfiedBy: null,
    satisfiedAt: null,
    expectedArrival: '2026-05-31T22:00:00.000Z',
    deadline: '2026-06-01T00:00:00.000Z',
    ...over,
  }
}

describe('arrivalPillLabel — label/tone mapping', () => {
  it('pending → warning "Arrival pending"', () => {
    const r = arrivalPillLabel(status({ state: 'pending' }))
    expect(r.label).toBe('Arrival pending')
    expect(r.tone).toBe('warning')
    expect(r.methodSuffix).toBeNull()
  })

  it('overdue → danger "Arrival overdue"', () => {
    const r = arrivalPillLabel(status({ state: 'overdue' }))
    expect(r.label).toBe('Arrival overdue')
    expect(r.tone).toBe('danger')
  })

  it('confirmed + on time → success "Arrived on time"', () => {
    const r = arrivalPillLabel(status({ state: 'confirmed', late: false, satisfiedBy: 'verified' }))
    expect(r.label).toBe('Arrived on time')
    expect(r.tone).toBe('success')
    expect(r.methodSuffix).toBe('self')
  })

  it('confirmed + late with minutesLate > 0 → "Arrived late (+15m)"', () => {
    const r = arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: 15, satisfiedBy: 'relayed' }))
    expect(r.label).toBe('Arrived late (+15m)')
    expect(r.tone).toBe('warning')
    expect(r.methodSuffix).toBe('relayed')
  })

  it('confirmed + late with minutesLate === 0 → "Arrived late" (NO "(+0m)")', () => {
    const r = arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: 0, satisfiedBy: 'dar' }))
    expect(r.label).toBe('Arrived late')
    expect(r.tone).toBe('warning')
  })

  it('confirmed + late with minutesLate null → "Arrived late" (NO suffix)', () => {
    const r = arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: null, satisfiedBy: 'soundoff' }))
    expect(r.label).toBe('Arrived late')
  })

  it('switches to hours past 60 minutes (628m → "+10.5 hrs")', () => {
    const r = arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: 628, satisfiedBy: 'relayed' }))
    expect(r.label).toBe('Arrived late (+10.5 hrs)')
  })

  it('60 minutes stays in minutes; 61 flips to hours', () => {
    expect(arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: 60 })).label).toBe('Arrived late (+60m)')
    expect(arrivalPillLabel(status({ state: 'confirmed', late: true, minutesLate: 90 })).label).toBe('Arrived late (+1.5 hrs)')
  })
})

describe('formatLateAmount', () => {
  it('minutes up to 60, hours beyond, trailing .0 dropped', () => {
    expect(formatLateAmount(0)).toBe('')
    expect(formatLateAmount(45)).toBe('+45m')
    expect(formatLateAmount(60)).toBe('+60m')
    expect(formatLateAmount(90)).toBe('+1.5 hrs')
    expect(formatLateAmount(120)).toBe('+2 hrs')
    expect(formatLateAmount(628)).toBe('+10.5 hrs')
  })
})

describe('arrivalSatisfierLabel', () => {
  it('maps each satisfier', () => {
    expect(arrivalSatisfierLabel('verified')).toBe('self')
    expect(arrivalSatisfierLabel('relayed')).toBe('relayed')
    expect(arrivalSatisfierLabel('dar')).toBe('via DAR')
    expect(arrivalSatisfierLabel('soundoff')).toBe('via soundoff')
  })
})

describe('phtLocalToIso — PHT wall-clock → UTC ISO', () => {
  it('treats the local string as PHT (UTC+8): 06:00 PHT → 22:00Z prior day', () => {
    expect(phtLocalToIso('2026-06-01T06:00')).toBe('2026-05-31T22:00:00.000Z')
  })

  it('midday: 12:30 PHT → 04:30Z same day', () => {
    expect(phtLocalToIso('2026-06-01T12:30')).toBe('2026-06-01T04:30:00.000Z')
  })

  it('does NOT depend on the runtime zone (anchors +08:00 explicitly)', () => {
    // The conversion is independent of process.env.TZ because we append +08:00.
    expect(phtLocalToIso('2026-01-15T18:00')).toBe('2026-01-15T10:00:00.000Z')
  })

  it('returns null for empty / malformed input', () => {
    expect(phtLocalToIso('')).toBeNull()
    expect(phtLocalToIso('not-a-date')).toBeNull()
    expect(phtLocalToIso('2026-06-01')).toBeNull()
  })
})

describe('phtNowLocal — seed datetime-local from PHT now', () => {
  it('formats a fixed epoch as the PHT wall-clock "YYYY-MM-DDTHH:mm"', () => {
    // 2026-06-01T00:00:00Z is 2026-06-01T08:00 in PHT.
    const ms = Date.parse('2026-06-01T00:00:00.000Z')
    expect(phtNowLocal(ms)).toBe('2026-06-01T08:00')
  })

  it('round-trips through phtLocalToIso back to the same instant', () => {
    const ms = Date.parse('2026-06-01T03:45:00.000Z')
    const local = phtNowLocal(ms)
    expect(phtLocalToIso(local)).toBe('2026-06-01T03:45:00.000Z')
  })
})
