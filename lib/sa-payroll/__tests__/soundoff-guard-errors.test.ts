import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import {
  parseSoundoffGuardError, settledPeriodMessage, settledEndMessage, ownSettledPeriodMessage, ownSettledEndMessage, ownSubmittedChangeMessage,
  SA_SETTLED_WINDOW_ERROR, SA_START_ALREADY_OPEN_ERROR, SA_DAY_OFF_OPEN_START_ERROR, SA_END_START_CHANGED_ERROR,
  SA_DUPLICATE_NOT_INTERCHANGEABLE_ERROR, DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE,
} from '../soundoff-guard-errors'

const raise = (message: string, details?: string) => ({ code: 'P0001', message, details: details ?? null, hint: null })

describe('parseSoundoffGuardError', () => {
  it('maps each guard token to its kind; settled carries the DETAIL period code', () => {
    expect(parseSoundoffGuardError(raise('sa_settled_window', '2026-10-A'))).toEqual({ kind: 'settled', periodCode: '2026-10-A' })
    expect(parseSoundoffGuardError(raise('sa_start_already_open'))).toEqual({ kind: 'start_already_open' })
    expect(parseSoundoffGuardError(raise('sa_day_off_open_start'))).toEqual({ kind: 'day_off_open_start' })
    expect(parseSoundoffGuardError(raise('sa_end_start_changed'))).toEqual({ kind: 'end_start_changed' })
    expect(parseSoundoffGuardError(raise('sa_duplicate_not_interchangeable'))).toEqual({ kind: 'not_interchangeable' })
  })
  it('settled without a usable code keeps the kind and drops the code (never echoes a stray string)', () => {
    expect(parseSoundoffGuardError(raise('sa_settled_window'))).toEqual({ kind: 'settled', periodCode: null })
    expect(parseSoundoffGuardError(raise('sa_settled_window', ''))).toEqual({ kind: 'settled', periodCode: null })
    expect(parseSoundoffGuardError(raise('sa_settled_window', 'x'.repeat(80)))).toEqual({ kind: 'settled', periodCode: null })
    expect(parseSoundoffGuardError(raise('sa_settled_window', '<script>alert(1)</script>'))).toEqual({ kind: 'settled', periodCode: null })
  })
  it('is exact: another message, another SQLSTATE, a suffix or a non-error is not a guard refusal', () => {
    expect(parseSoundoffGuardError(raise('something else'))).toBeNull()
    expect(parseSoundoffGuardError({ code: '23505', message: 'sa_settled_window' })).toBeNull()
    expect(parseSoundoffGuardError({ code: 'P0001', message: 'sa_settled_window (detail)' })).toBeNull()
    expect(parseSoundoffGuardError({ message: 'sa_start_already_open' })).toBeNull()
    expect(parseSoundoffGuardError({ code: 'P0001' })).toBeNull()
    expect(parseSoundoffGuardError(null)).toBeNull()
    expect(parseSoundoffGuardError(undefined)).toBeNull()
    expect(parseSoundoffGuardError('sa_settled_window')).toBeNull()
  })
})

describe('copy', () => {
  it('names the period, or stays generic without a code', () => {
    expect(settledPeriodMessage('2026-10-A')).toBe('This day is in payroll period 2026-10-A, which is already submitted — ask a reviewer to send it back, or request a correction.')
    expect(settledPeriodMessage(null)).toBe('This day is in a payroll period that is already submitted — ask a reviewer to send it back, or request a correction.')
  })
  it('the overnight End copy adds the new-duties warning [F6]', () => {
    expect(settledEndMessage('P1')).toBe(`${settledPeriodMessage('P1')} You can't file new duties until it is done.`)
  })
})

describe("the SA's own refusal copy", () => {
  it('points at Withdraw submission, names the period, and leaves the shared admin copy alone', () => {
    expect(ownSettledPeriodMessage('2026-10-A')).toBe(
      'This day is in payroll period 2026-10-A, which is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then file this again. Otherwise ask a reviewer to send it back, or request a correction.',
    )
    expect(ownSettledPeriodMessage(null)).toBe(
      'This day is in a payroll period that is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then file this again. Otherwise ask a reviewer to send it back, or request a correction.',
    )
    expect(settledPeriodMessage('P1')).not.toContain('Withdraw')
  })
  it('the overnight End variant adds the new-duties warning', () => {
    expect(ownSettledEndMessage('P1')).toBe(`${ownSettledPeriodMessage('P1')} You can't file new duties until it is done.`)
  })
})

describe("ownSubmittedChangeMessage (the SA's own edit / Trash refusal)", () => {
  it('names the period, points at Withdraw submission, and is honest that a decided period cannot be withdrawn', () => {
    expect(ownSubmittedChangeMessage('2126')).toBe(
      'This sound-off is in payroll period 2126, which is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then change it. Otherwise ask a reviewer to send it back, or request a correction.',
    )
  })
  it('without a period code it uses the generic wording', () => {
    expect(ownSubmittedChangeMessage(null)).toBe(
      'This sound-off is in a payroll period that is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then change it. Otherwise ask a reviewer to send it back, or request a correction.',
    )
  })
  it('refactoring the shared builder left the own-filing copy byte-identical', () => {
    expect(ownSettledPeriodMessage('2126')).toBe(
      'This day is in payroll period 2126, which is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then file this again. Otherwise ask a reviewer to send it back, or request a correction.',
    )
    expect(ownSettledEndMessage('2126')).toBe(
      "This day is in payroll period 2126, which is already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then file this again. Otherwise ask a reviewer to send it back, or request a correction. You can't file new duties until it is done.",
    )
  })
})

describe('the duplicate-delete refusal', () => {
  it('has fixed copy that never echoes the token', () => {
    expect(DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE).not.toContain(SA_DUPLICATE_NOT_INTERCHANGEABLE_ERROR)
    expect(DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE).toMatch(/Nothing was changed/)
  })
  it('the migration raises exactly that token from the duplicate-copy function', () => {
    const sql = fs.readFileSync('supabase/migrations/20261020100001_sa_soundoff_guards.sql', 'utf8')
    expect(sql).toContain(`raise exception '${SA_DUPLICATE_NOT_INTERCHANGEABLE_ERROR}' using errcode = 'P0001'`)
  })
})

describe('the guard trigger and the app agree', () => {
  it('the migration raises exactly the tokens the parser maps (a typo on either side would leak the raw error)', () => {
    const sql = fs.readFileSync('supabase/migrations/20261020100001_sa_soundoff_guards.sql', 'utf8')
    for (const t of [SA_SETTLED_WINDOW_ERROR, SA_START_ALREADY_OPEN_ERROR, SA_DAY_OFF_OPEN_START_ERROR, SA_END_START_CHANGED_ERROR]) {
      expect(sql).toContain(`RAISE EXCEPTION '${t}' USING ERRCODE = 'P0001'`)
    }
  })
})
