import { describe, expect, it } from 'vitest'
import { heldInDetachment, heldReasonText } from './held-movements'

// Failure caught: the Held tab shows the carried store chip but lists every store's holds (Clear offered on movements the filter hides).
describe('heldInDetachment', () => {
  it('no filter keeps every hold, including one whose movement could not be read', () => {
    expect(heldInDetachment('d1', null)).toBe(true)
    expect(heldInDetachment(undefined, null)).toBe(true)
  })
  it('a filter keeps only that store and drops an unreadable movement', () => {
    expect(heldInDetachment('d1', 'd1')).toBe(true)
    expect(heldInDetachment('d2', 'd1')).toBe(false)
    expect(heldInDetachment(null, 'd1')).toBe(false)
    expect(heldInDetachment(undefined, 'd1')).toBe(false)
  })
})

describe('heldReasonText', () => {
  it('never shows a raw code: known codes are explained, unknown ones get the generic line', () => {
    for (const code of ['cutover_shape_new_guard', 'cutover_shape_relief_loan', 'something_new', '', null]) {
      expect(heldReasonText(code)).not.toMatch(/cutover_shape|something_new/)
    }
    expect(heldReasonText('cutover_shape_new_guard')).not.toBe(heldReasonText('cutover_shape_relief_loan'))
  })
})
