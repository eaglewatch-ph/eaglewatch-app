import { describe, expect, it } from 'vitest'
import { REASON_PRESETS, isValidReasonText, needsTypedReason, reasonTextToStore, reasonWords } from '../presets'

describe('reasonTextToStore', () => {
  // A label shortened below the database's 10 characters would make every "pick and send" of that reason fail.
  it('stores a text the database accepts for every reason that needs no typing', () => {
    for (const p of REASON_PRESETS.filter((p) => !needsTypedReason(p))) expect(isValidReasonText(reasonTextToStore(p, '  '))).toBe(true)
  })

  // Sent on, these would be refused by the database after the person thought the reason was given.
  it('refuses Emergency and Other with nothing typed, and any reason with 1 to 9 characters', () => {
    expect(reasonTextToStore('emergency', '')).toBeNull()
    expect(reasonTextToStore('other', '   ')).toBeNull()
    for (const p of REASON_PRESETS) {
      expect(reasonTextToStore(p, 'a')).toBeNull()
      expect(reasonTextToStore(p, ' 123456789 ')).toBeNull()
    }
  })
})

describe('isValidReasonText', () => {
  // 11 UTF-16 units but 9 code points: the database's char_length refuses it on every ticked case.
  it('counts characters as the database does, not UTF-16 units', () => {
    expect(isValidReasonText('Please 😀😀')).toBe(false)
  })
})

describe('reasonWords', () => {
  // "Client request — Client request" on the row, the report and the sheet.
  it('says the label once when the stored text is the label', () => {
    expect(reasonWords('client_request', 'Client request')).toBe('Client request')
  })
})
