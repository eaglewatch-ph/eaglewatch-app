import { describe, it, expect } from 'vitest'
import {
  decideBatchReminder,
  buildReminderMessage,
  parseBatchReminderStartDay,
  parseBatchReminderEnabled,
  isoDayOfWeek,
  DEFAULT_START_DAY,
  type BatchReminderInput,
} from './batch-reminder'

/** Baseline input that FIRES on Wednesday with the default start day. */
function base(overrides: Partial<BatchReminderInput> = {}): BatchReminderInput {
  return {
    today: '2026-07-01', // Wednesday
    startDay: DEFAULT_START_DAY,
    enabled: true,
    batchStatus: null,
    dueCount: 3,
    lastNudgedOn: null,
    ...overrides,
  }
}

describe('isoDayOfWeek', () => {
  it('maps PHT calendar dates to ISO 1=Mon … 7=Sun', () => {
    expect(isoDayOfWeek('2026-06-29')).toBe(1) // Mon
    expect(isoDayOfWeek('2026-07-01')).toBe(3) // Wed
    expect(isoDayOfWeek('2026-07-03')).toBe(5) // Fri
    expect(isoDayOfWeek('2026-07-04')).toBe(6) // Sat
    expect(isoDayOfWeek('2026-07-05')).toBe(7) // Sun
  })
})

describe('parseBatchReminderStartDay', () => {
  it('accepts 1–5', () => {
    expect(parseBatchReminderStartDay('1')).toBe(1)
    expect(parseBatchReminderStartDay('5')).toBe(5)
  })
  it('falls back to Wednesday (3) for out-of-range or garbage', () => {
    expect(parseBatchReminderStartDay('0')).toBe(3)
    expect(parseBatchReminderStartDay('6')).toBe(3)
    expect(parseBatchReminderStartDay('abc')).toBe(3)
    expect(parseBatchReminderStartDay('')).toBe(3)
    expect(parseBatchReminderStartDay(null)).toBe(3)
    expect(parseBatchReminderStartDay(undefined)).toBe(3)
  })
})

describe('parseBatchReminderEnabled', () => {
  it("only the literal 'false' disables; default is enabled", () => {
    expect(parseBatchReminderEnabled('false')).toBe(false)
    expect(parseBatchReminderEnabled('true')).toBe(true)
    expect(parseBatchReminderEnabled('')).toBe(true)
    expect(parseBatchReminderEnabled(null)).toBe(true)
    expect(parseBatchReminderEnabled(undefined)).toBe(true)
  })
})

describe('decideBatchReminder — skip reasons (first match wins)', () => {
  it('disabled', () => {
    expect(decideBatchReminder(base({ enabled: false })))
      .toEqual({ fire: false, reason: 'disabled' })
  })
  it('weekend (Sat + Sun), even when everything else says fire', () => {
    expect(decideBatchReminder(base({ today: '2026-07-04' })))
      .toEqual({ fire: false, reason: 'weekend' })
    expect(decideBatchReminder(base({ today: '2026-07-05' })))
      .toEqual({ fire: false, reason: 'weekend' })
  })
  it('before_start_day (Mon/Tue with default Wednesday start)', () => {
    expect(decideBatchReminder(base({ today: '2026-06-29' })))
      .toEqual({ fire: false, reason: 'before_start_day' })
    expect(decideBatchReminder(base({ today: '2026-06-30' })))
      .toEqual({ fire: false, reason: 'before_start_day' })
  })
  it('already_nudged_today — cursor equals today', () => {
    expect(decideBatchReminder(base({ lastNudgedOn: '2026-07-01' })))
      .toEqual({ fire: false, reason: 'already_nudged_today' })
  })
  it("yesterday's cursor does NOT suppress today", () => {
    expect(decideBatchReminder(base({ lastNudgedOn: '2026-06-30' })).fire).toBe(true)
  })
  it('nothing_due', () => {
    expect(decideBatchReminder(base({ dueCount: 0 })))
      .toEqual({ fire: false, reason: 'nothing_due' })
  })
  it('batch_handled — approved or printed silences; draft does NOT', () => {
    expect(decideBatchReminder(base({ batchStatus: 'approved' })))
      .toEqual({ fire: false, reason: 'batch_handled' })
    expect(decideBatchReminder(base({ batchStatus: 'printed' })))
      .toEqual({ fire: false, reason: 'batch_handled' })
    expect(decideBatchReminder(base({ batchStatus: 'draft' })).fire).toBe(true)
  })
  it('the four pre-query reasons win over data reasons (order)', () => {
    // disabled beats weekend beats before_start_day beats cursor beats data.
    expect(decideBatchReminder(base({ enabled: false, today: '2026-07-04', dueCount: 0 })))
      .toEqual({ fire: false, reason: 'disabled' })
    expect(decideBatchReminder(base({ today: '2026-07-05', lastNudgedOn: '2026-07-05', dueCount: 0 })))
      .toEqual({ fire: false, reason: 'weekend' })
  })
})

describe('decideBatchReminder — escalation by days-until-Friday (R2)', () => {
  it('Wednesday: medium, 2 days left', () => {
    expect(decideBatchReminder(base({ today: '2026-07-01' })))
      .toEqual({ fire: true, priority: 'medium', daysLeft: 2, deadlineDay: false })
  })
  it('Thursday: high, 1 day left', () => {
    expect(decideBatchReminder(base({ today: '2026-07-02' })))
      .toEqual({ fire: true, priority: 'high', daysLeft: 1, deadlineDay: false })
  })
  it('Friday: high + deadlineDay', () => {
    expect(decideBatchReminder(base({ today: '2026-07-03' })))
      .toEqual({ fire: true, priority: 'high', daysLeft: 0, deadlineDay: true })
  })
  it('Monday start day fires Monday at medium with 4 days left', () => {
    expect(decideBatchReminder(base({ today: '2026-06-29', startDay: 1 })))
      .toEqual({ fire: true, priority: 'medium', daysLeft: 4, deadlineDay: false })
  })
  it('Friday start day stays silent Thursday, fires Friday', () => {
    expect(decideBatchReminder(base({ today: '2026-07-02', startDay: 5 })))
      .toEqual({ fire: false, reason: 'before_start_day' })
    expect(decideBatchReminder(base({ today: '2026-07-03', startDay: 5 })).fire).toBe(true)
  })
})

describe('buildReminderMessage', () => {
  const common = { dueCount: 3, weekOf: '2026-06-29', deadline: '2026-07-03' }
  it('mid-week, no batch: state first, then deadline with days left', () => {
    const m = buildReminderMessage({ ...common, daysLeft: 2, deadlineDay: false, batchStatus: null })
    expect(m.title).toBe('Weekly AWOL batch behind — 3 guards due, not yet approved')
    expect(m.body).toBe(
      'No batch has been started for this week. Approve by Friday 2026-07-03 (2 days left). Open AWOL Notices → Weekly Batch.',
    )
  })
  it('draft batch phrasing', () => {
    const m = buildReminderMessage({ ...common, daysLeft: 1, deadlineDay: false, batchStatus: 'draft' })
    expect(m.body).toBe(
      'A draft batch exists but has not been approved. Approve by Friday 2026-07-03 (1 day left). Open AWOL Notices → Weekly Batch.',
    )
  })
  it('deadline day leads with "mails TODAY" (item C)', () => {
    const m = buildReminderMessage({ ...common, daysLeft: 0, deadlineDay: true, batchStatus: 'draft' })
    expect(m.body).toBe(
      'Letters mail TODAY (2026-07-03). A draft batch exists but has not been approved. Open AWOL Notices → Weekly Batch.',
    )
  })
  it('singular guard', () => {
    const m = buildReminderMessage({ ...common, dueCount: 1, daysLeft: 2, deadlineDay: false, batchStatus: null })
    expect(m.title).toBe('Weekly AWOL batch behind — 1 guard due, not yet approved')
  })
  it('message includes rider + unresolved-returned lines when > 0', () => {
    const { body } = buildReminderMessage({
      dueCount: 3, weekOf: '2026-07-06', deadline: 'Jul 10', daysLeft: 2, deadlineDay: false,
      batchStatus: null, riderCount: 2, unresolvedReturnedCount: 4,
    })
    expect(body).toContain('2 re-mail(s) ride this batch.')
    expect(body).toContain('Also: 4 returned letter(s) unresolved.')
  })
  it('omits the lines at zero', () => {
    const { body } = buildReminderMessage({ ...common, daysLeft: 2, deadlineDay: false, batchStatus: null })
    expect(body).not.toContain('re-mail')
    expect(body).not.toContain('unresolved')
  })
})
