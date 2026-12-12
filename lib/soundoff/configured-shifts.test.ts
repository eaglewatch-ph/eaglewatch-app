import { describe, it, expect } from 'vitest'
import {
  configuredShifts,
  formatShiftWindow,
  hasConfiguredShift,
  isUnpostedShift,
  soleConfiguredShift,
} from './configured-shifts'

/** McDo Zabarte — a single NIGHT post whose window runs 2PM–12AM. The store
 *  that motivated this helper: "2PM" reads as day, so guards filed DS. */
const ZABARTE = {
  duty_ds_start: null,
  duty_ds_end: null,
  duty_ns_start: '14:00:00',
  duty_ns_end: '00:00:00',
}

/** McDo Store 155 — night-only, conventional 6PM–6AM window. */
const NORTH_CONGRESSIONAL = {
  duty_ds_start: null,
  duty_ds_end: null,
  duty_ns_start: '18:00:00',
  duty_ns_end: '06:00:00',
}

/** Savano Store 167 — a genuine two-post store. */
const TWO_POST = {
  duty_ds_start: '12:00:00',
  duty_ds_end: '22:00:00',
  duty_ns_start: '22:00:00',
  duty_ns_end: '08:00:00',
}

const UNCONFIGURED = {
  duty_ds_start: null,
  duty_ds_end: null,
  duty_ns_start: null,
  duty_ns_end: null,
}

describe('configuredShifts', () => {
  it('reports night-only for a store with just an NS window', () => {
    expect(configuredShifts(ZABARTE)).toEqual(['NS'])
  })

  it('reports both, DS first, for a two-post store', () => {
    expect(configuredShifts(TWO_POST)).toEqual(['DS', 'NS'])
  })

  it('reports nothing for a store with no windows on file', () => {
    expect(configuredShifts(UNCONFIGURED)).toEqual([])
  })

  it('ignores a half-filled window — a start with no end is not a post', () => {
    expect(configuredShifts({ ...UNCONFIGURED, duty_ds_start: '07:00:00' })).toEqual([])
  })

  it('tolerates a missing detachment', () => {
    expect(configuredShifts(null)).toEqual([])
    expect(configuredShifts(undefined)).toEqual([])
  })
})

describe('hasConfiguredShift', () => {
  it('is false for the shift a single-post store does not post', () => {
    expect(hasConfiguredShift(ZABARTE, 'DS')).toBe(false)
    expect(hasConfiguredShift(ZABARTE, 'NS')).toBe(true)
  })
})

describe('soleConfiguredShift', () => {
  it('returns the only shift a single-post store posts', () => {
    expect(soleConfiguredShift(ZABARTE)).toBe('NS')
    expect(soleConfiguredShift(NORTH_CONGRESSIONAL)).toBe('NS')
  })

  it('returns null for a two-post store — genuinely ambiguous, do not guess', () => {
    expect(soleConfiguredShift(TWO_POST)).toBeNull()
  })

  it('returns null when nothing is configured', () => {
    expect(soleConfiguredShift(UNCONFIGURED)).toBeNull()
  })
})

describe('formatShiftWindow', () => {
  it('renders the Zabarte evening window that reads as daytime', () => {
    expect(formatShiftWindow(ZABARTE, 'NS')).toBe('2PM–12AM')
  })

  it('renders a conventional overnight window', () => {
    expect(formatShiftWindow(NORTH_CONGRESSIONAL, 'NS')).toBe('6PM–6AM')
  })

  it('keeps minutes when the window is not on the hour', () => {
    expect(formatShiftWindow({ ...UNCONFIGURED, duty_ds_start: '07:30:00', duty_ds_end: '19:30:00' }, 'DS'))
      .toBe('7:30AM–7:30PM')
  })

  it('returns null for a shift the store does not post', () => {
    expect(formatShiftWindow(ZABARTE, 'DS')).toBeNull()
  })
})

describe('isUnpostedShift', () => {
  it('flags the exact Zabarte misfile — DS at a night-only store', () => {
    expect(isUnpostedShift(ZABARTE, 'DS')).toBe(true)
  })

  it('does not flag the shift the store actually posts', () => {
    expect(isUnpostedShift(ZABARTE, 'NS')).toBe(false)
  })

  it('never flags at a two-post store', () => {
    expect(isUnpostedShift(TWO_POST, 'DS')).toBe(false)
    expect(isUnpostedShift(TWO_POST, 'NS')).toBe(false)
  })

  it('stays silent for an unconfigured store — absence of windows is not evidence', () => {
    expect(isUnpostedShift(UNCONFIGURED, 'DS')).toBe(false)
  })

  it('stays silent before a shift is picked', () => {
    expect(isUnpostedShift(ZABARTE, '')).toBe(false)
    expect(isUnpostedShift(ZABARTE, null)).toBe(false)
  })
})
