// lib/augmentation/__tests__/closeout-ack.test.ts
//
// Pins the CloseoutPanel zero-match enable/visibility rule to the server's
// actual gate (augmentation-actions.ts:closeoutAugmentation's
// `changesEndDate`) rather than a UI-only "has the date been touched" flag.
import { describe, it, expect } from 'vitest'
import { closeoutZeroMatchState, hasRealEndDateChange } from '../closeout-ack'

describe('closeoutZeroMatchState', () => {
  it('zero matched, no date change, no ack: shows the ack block, Complete disabled', () => {
    const s = closeoutZeroMatchState({
      matchedCount: 0, finalEndDate: '2026-09-30', reportEndDate: '2026-09-30', zeroMatchAck: false,
    })
    expect(s.realChange).toBe(false)
    expect(s.showAckBlock).toBe(true)
    expect(s.canComplete).toBe(false)
  })

  it('zero matched, real end-date change: hides the ack block, Complete enabled', () => {
    const s = closeoutZeroMatchState({
      matchedCount: 0, finalEndDate: '2026-09-26', reportEndDate: '2026-09-30', zeroMatchAck: false,
    })
    expect(s.realChange).toBe(true)
    expect(s.showAckBlock).toBe(false)
    expect(s.canComplete).toBe(true)
  })

  // The reported bug: the admin changes the date input (which used to
  // permanently flip `dateTouched`), then changes it BACK to the original
  // stored end date. "Was it ever touched" says yes; "does the final value
  // actually differ from what the server has on file" says no — and the
  // server is the one that actually enforces this. The panel must treat
  // this identically to never having touched the date at all, or Complete
  // looks enabled for a choice the server will reject.
  it('date touched then reverted to the original value behaves exactly like untouched', () => {
    const s = closeoutZeroMatchState({
      matchedCount: 0, finalEndDate: '2026-09-30', reportEndDate: '2026-09-30', zeroMatchAck: false,
    })
    expect(s.realChange).toBe(false)
    expect(s.showAckBlock).toBe(true)
    expect(s.canComplete).toBe(false)
  })

  it('zero matched, explicit acknowledgement: Complete enabled even with no date change', () => {
    const s = closeoutZeroMatchState({
      matchedCount: 0, finalEndDate: '2026-09-30', reportEndDate: '2026-09-30', zeroMatchAck: true,
    })
    expect(s.showAckBlock).toBe(true)
    expect(s.canComplete).toBe(true)
  })

  it('non-zero matched: Complete always enabled, ack block never shown, regardless of date', () => {
    const s = closeoutZeroMatchState({
      matchedCount: 2, finalEndDate: '2026-09-30', reportEndDate: '2026-09-30', zeroMatchAck: false,
    })
    expect(s.showAckBlock).toBe(false)
    expect(s.canComplete).toBe(true)
  })
})

describe('hasRealEndDateChange', () => {
  it('false for null/undefined/empty finalEndDate', () => {
    expect(hasRealEndDateChange(null, '2026-09-30')).toBe(false)
    expect(hasRealEndDateChange(undefined, '2026-09-30')).toBe(false)
    expect(hasRealEndDateChange('', '2026-09-30')).toBe(false)
  })

  it('false when finalEndDate matches the report end date exactly', () => {
    expect(hasRealEndDateChange('2026-09-30', '2026-09-30')).toBe(false)
  })

  it('true when finalEndDate genuinely differs', () => {
    expect(hasRealEndDateChange('2026-09-26', '2026-09-30')).toBe(true)
  })
})
