import { describe, it, expect } from 'vitest'
import { MSG_VISIT_PERIOD_LOCKED, MSG_VISIT_TOO_OLD, visitDbErrorMessage } from './visit-fields'

// The app may run against either database text during a rollout (migration 20261107150000 changes the wording of the locked-period
// refusal), so the mapper must give the same fixed copy for both and never echo the raw text.
const OLD_DB_TEXT = 'This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.'
const NEW_DB_TEXT =
  'This visit date is in a payroll period that is already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then try again. Otherwise ask an admin to record it.'

describe('visitDbErrorMessage', () => {
  it.each([
    ['the original database text', OLD_DB_TEXT],
    ['the withdraw-submission database text', NEW_DB_TEXT],
  ])('maps the locked-period refusal (%s) to MSG_VISIT_PERIOD_LOCKED', (_label, message) => {
    expect(visitDbErrorMessage({ code: '42501', message })).toBe(MSG_VISIT_PERIOD_LOCKED)
    expect(visitDbErrorMessage({ code: '23514', message })).toBe(MSG_VISIT_PERIOD_LOCKED)
  })

  it('keeps the too-old refusal on its own copy', () => {
    expect(visitDbErrorMessage({ code: '42501', message: 'This visit date is more than 7 days ago. Ask an admin to record it.' }))
      .toBe(MSG_VISIT_TOO_OLD)
  })

  it('ignores other error codes and a missing error', () => {
    expect(visitDbErrorMessage({ code: '23505', message: NEW_DB_TEXT })).toBeNull()
    expect(visitDbErrorMessage(null)).toBeNull()
  })
})
