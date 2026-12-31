import { describe, expect, it } from 'vitest'
import { REASON_PRESETS, isValidReasonText, needsTypedReason, reasonTextToStore, reasonLabel, reasonWords } from '../presets'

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
    expect(reasonWords({ reason_preset: 'client_request', reason_text: 'Client request' })).toBe('Client request')
  })

  // An older case the form never asked, read as "did not ask"; or the answer lost where only the label was stored.
  it('shows the reliever answer, and nothing when there is none', () => {
    const none = { reason_preset: 'no_reliever' as const, reason_text: 'No reliever available' }
    expect(reasonWords(none)).toBe('No reliever available')
    expect(reasonWords({ ...none, reliever_asked: null })).toBe('No reliever available')
    expect(reasonWords({ ...none, reliever_asked: true })).toBe('No reliever available (asked for one)')
    expect(reasonWords({ ...none, reason_text: 'The relief called in sick.', reliever_asked: false }, ': '))
      .toBe('No reliever available (did not ask for one): The relief called in sick.')
    expect(reasonLabel('emergency', false)).toBe('Emergency')
  })
})
