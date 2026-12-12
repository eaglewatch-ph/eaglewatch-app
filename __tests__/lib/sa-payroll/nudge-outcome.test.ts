import { describe, it, expect } from 'vitest'
import { USER_MESSAGES } from '@/lib/rate-limit/limits'
import { classifyNudgeResult, NUDGE_RATE_LIMIT_TEXT, NUDGE_STOPS_LOOP, NUDGE_TEXT, summarizeBulkNudge } from '@/lib/sa-payroll/nudge-outcome'

describe('classifyNudgeResult', () => {
  it('reads the registered hourly-limit message (non-empty, so a blank error can never classify as rate-limited)', () => {
    expect(NUDGE_RATE_LIMIT_TEXT).toBe(USER_MESSAGES.sa_payroll_nudge)
    expect(NUDGE_RATE_LIMIT_TEXT.length).toBeGreaterThan(10)
    expect(classifyNudgeResult({ ok: false, error: NUDGE_RATE_LIMIT_TEXT })).toBe('rate_limited')
    expect(classifyNudgeResult({ ok: false, error: '' })).toBe('failed')
  })
  it('maps each action answer', () => {
    expect(classifyNudgeResult({ ok: true })).toBe('sent')
    expect(classifyNudgeResult({ ok: false, error: NUDGE_TEXT.noElapsedPeriod })).toBe('nothing_outstanding')
    expect(classifyNudgeResult({ ok: false, error: NUDGE_TEXT.registryDisabled })).toBe('switched_off')
    expect(classifyNudgeResult({ ok: false, error: 'Not allowed' })).toBe('failed')      // a gate denial or anything unknown
  })
})

describe('inputsUnavailable (the payroll inputs could not be read, so NOTHING was sent)', () => {
  it('has the same sentence as the export actions, and is its own text (not the switched-off one)', () => {
    expect(NUDGE_TEXT.inputsUnavailable).toBe("Couldn't load payroll data right now — try again in a moment.")
    expect(NUDGE_TEXT.inputsUnavailable).not.toBe(NUDGE_TEXT.unavailable)
  })
  it('classifies as its own outcome — not "switched off" (wrong message), "failed" (the loop would go on) or "nothing outstanding" (a lie)', () => {
    expect(classifyNudgeResult({ ok: false, error: NUDGE_TEXT.inputsUnavailable })).toBe('inputs_unavailable')
    expect(classifyNudgeResult({ ok: false, error: NUDGE_TEXT.unavailable })).toBe('switched_off')
  })
  it('stops the bulk loop: the same unreadable inputs hit every remaining SA', () => {
    expect(NUDGE_STOPS_LOOP.has('inputs_unavailable')).toBe(true)
  })
  it('the bulk summary says why it stopped, in words that cannot be read as "reminders are off"', () => {
    expect(summarizeBulkNudge({ sent: 2 }, 'inputs_unavailable', 7)).toBe(
      '2 reminded. Stopped early — payroll data could not be loaded; 7 not reminded')
    expect(summarizeBulkNudge({}, 'inputs_unavailable', 9)).toBe('No reminders sent. Stopped early — payroll data could not be loaded; 9 not reminded')
  })
})

describe('summarizeBulkNudge', () => {
  it('leaves out zero counts and pluralises "has / have no app account"', () => {
    expect(summarizeBulkNudge({ sent: 5, already_today: 1, no_account: 1 }, null, 0)).toBe('5 reminded, 1 already reminded today, 1 has no app account')
    expect(summarizeBulkNudge({ no_account: 2 }, null, 0)).toBe('2 have no app account')
    expect(summarizeBulkNudge({}, null, 0)).toBe('No reminders sent')
  })
})
