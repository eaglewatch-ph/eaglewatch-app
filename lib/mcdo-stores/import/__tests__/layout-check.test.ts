import { describe, it, expect } from 'vitest'
import {
  isPhoneShaped, isEmailShaped, isRowMalformed, evaluateSheetLayout,
  LAYOUT_MIN_ROWS, LAYOUT_MALFORMED_RATIO,
} from '../layout-check'
import type { NormalizedStoreRow } from '../types'

const row = (o: Partial<NormalizedStoreRow>): NormalizedStoreRow => ({
  store_code: '1', store_name: 'Alpha', region: 'NORTH', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann Cruz', rgm_contact: '09171234567', rgm_email: 'ann+synthetic@mcd.com.ph', ...o,
})

/** n well-formed rows. */
const good = (n: number) =>
  Array.from({ length: n }, (_, i) => row({ store_code: String(i), store_name: `S${i}` }))

/** n rows shaped like a one-column shift: name<-marker, contact<-name, email<-phone. */
const shifted = (n: number) =>
  Array.from({ length: n }, (_, i) => row({
    store_code: String(i), store_name: `S${i}`,
    rgm_name: 'RGM', rgm_contact: 'Ann Cruz', rgm_email: '09171234567',
  }))

describe('isPhoneShaped', () => {
  it('accepts a plain mobile number', () => {
    expect(isPhoneShaped('09171234567')).toBe(true)
  })

  // PARITZ and CHRISTIAN write phones this way. Scoring these as malformed
  // would flag PARITZ at 100% — the false positive this tolerance exists for.
  it('accepts dot-separated phones', () => {
    expect(isPhoneShaped('900.000.1234')).toBe(true)
  })

  it('accepts dashes, spaces, parens and a leading +', () => {
    expect(isPhoneShaped('0917-123-4567')).toBe(true)
    expect(isPhoneShaped('0917 123 4567')).toBe(true)
    expect(isPhoneShaped('(0917) 1234567')).toBe(true)
    expect(isPhoneShaped('+639171234567')).toBe(true)
  })

  it('rejects a person name and an email', () => {
    expect(isPhoneShaped('Ann Cruz')).toBe(false)
    expect(isPhoneShaped('ann+synthetic@mcd.com.ph')).toBe(false)
  })

  it('rejects digit strings of the wrong length', () => {
    expect(isPhoneShaped('12345')).toBe(false)
    expect(isPhoneShaped('123456789012345')).toBe(false)
  })
})

describe('isEmailShaped', () => {
  it('accepts anything containing @', () => {
    expect(isEmailShaped('ann+synthetic@mcd.com.ph')).toBe(true)
  })
  it('rejects a phone number', () => {
    expect(isEmailShaped('09171234567')).toBe(false)
  })
})

describe('isRowMalformed', () => {
  it('passes a well-formed row', () => {
    expect(isRowMalformed(row({}))).toBe(false)
  })

  // Blank is the DROPPED-column case, already handled by the blank guard.
  // Only a cell filled with the wrong KIND of value signals a shift.
  it('never counts blanks as malformed', () => {
    expect(isRowMalformed(row({ rgm_contact: null, rgm_email: null, rgm_name: null }))).toBe(false)
  })

  it('flags a non-empty email with no @', () => {
    expect(isRowMalformed(row({ rgm_email: '09171234567' }))).toBe(true)
  })

  it('flags a non-empty contact that is not phone-shaped', () => {
    expect(isRowMalformed(row({ rgm_contact: 'Ann Cruz' }))).toBe(true)
  })

  // OR, not AND: an insertion between the contact and email columns corrupts
  // only the email, and the email signal is the clean one (0/510 noise).
  it('flags on the email alone even when the contact is fine', () => {
    expect(isRowMalformed(row({ rgm_email: 'not-an-email' }))).toBe(true)
  })
})

describe('evaluateSheetLayout', () => {
  it('returns null for a clean sheet', () => {
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', good(10))).toBeNull()
  })

  it('flags a fully shifted sheet', () => {
    const v = evaluateSheetLayout('RRO NORTH - PC AYA', shifted(6))
    expect(v).not.toBeNull()
    expect(v).toMatchObject({ sheet: 'RRO NORTH - PC AYA', storeCount: 6, checked: 6, malformed: 6 })
  })

  // Below the floor the ratio is noise: 3 of 3 malformed is as likely to be
  // three odd rows as a shifted column.
  it('does not flag below the row floor even at 100%', () => {
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', shifted(LAYOUT_MIN_ROWS - 1))).toBeNull()
  })

  it('does not flag a minority of malformed rows', () => {
    // 2 malformed of 10 = 20%, well under the 50% cut and above the worst
    // real-data tab (CHRISTIAN, 3.6%).
    const rows = [...good(8), ...shifted(2)]
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', rows)).toBeNull()
  })

  it('flags strictly above the ratio, not at it', () => {
    // Exactly 50% must NOT flag — the rule is "> ratio".
    const half = [...good(5), ...shifted(5)]
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', half)).toBeNull()
    const overHalf = [...good(4), ...shifted(6)]
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', overHalf)).not.toBeNull()
  })

  it('exposes its thresholds', () => {
    expect(LAYOUT_MIN_ROWS).toBe(5)
    expect(LAYOUT_MALFORMED_RATIO).toBe(0.5)
  })

  it('returns null for an empty sheet', () => {
    expect(evaluateSheetLayout('RRO NORTH - PC AYA', [])).toBeNull()
  })
})
