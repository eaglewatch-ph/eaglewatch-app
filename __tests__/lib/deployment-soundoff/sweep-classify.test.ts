import { describe, it, expect } from 'vitest'
import {
  classifyArrivalSweepAction,
  DEFAULT_REMINDER_WINDOW_MINUTES,
  type ArrivalStatus,
} from '@/lib/deployment-soundoff/arrival-status'

// A deadline of 2026-06-10T00:00:00Z anchors all the window math below.
const DEADLINE = '2026-06-10T00:00:00.000Z'

function status(state: ArrivalStatus['state'], deadline = DEADLINE): ArrivalStatus {
  return {
    state,
    late: false,
    minutesLate: null,
    satisfiedBy: null,
    satisfiedAt: null,
    expectedArrival: '2026-06-09T22:00:00.000Z',
    deadline,
  }
}

const base = {
  overdueAlreadyNotified: false,
  officerEscalationAlreadySent: false,
  managerEscalationAlreadySent: false,
  reminderAlreadySent: false,
  guardHasAccount: true,
  tier1Minutes: 60,   // officer escalation @ deadline + 60 min
  tier2Minutes: 120,  // manager escalation @ deadline + 120 min
}

describe('classifyArrivalSweepAction — overdue', () => {
  it('fires overdue when state is overdue and not yet notified', () => {
    // now = T00:30Z → 30min past deadline, before tier1 (60min) and tier2 (120min)
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('overdue'),
      now: '2026-06-10T00:30:00Z',
    })
    expect(a.fireOverdue).toBe(true)
    expect(a.fireReminder).toBe(false)
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('does NOT re-fire overdue once already notified (idempotency)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      status: status('overdue'),
      now: '2026-06-10T01:00:00Z',
    })
    expect(a.fireOverdue).toBe(false)
  })

  it('fires overdue even when the guard has no account (mandatory, not guard-targeted)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      guardHasAccount: false,
      status: status('overdue'),
      now: '2026-06-10T01:00:00Z',
    })
    expect(a.fireOverdue).toBe(true)
  })

  it('never fires overdue for a confirmed obligation', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('confirmed'),
      now: '2026-06-10T01:00:00Z',
    })
    expect(a.fireOverdue).toBe(false)
    expect(a.fireReminder).toBe(false)
  })
})

describe('classifyArrivalSweepAction — reminder', () => {
  it('fires a reminder when pending, inside the window, guard has account, not yet sent', () => {
    // 20 min before the deadline (window default = 30).
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending'),
      now: '2026-06-09T23:40:00Z',
    })
    expect(a.fireReminder).toBe(true)
    expect(a.fireOverdue).toBe(false)
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('does NOT fire a reminder before the window opens (too early)', () => {
    // 45 min out — outside the 30-min window.
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending'),
      now: '2026-06-09T23:15:00Z',
    })
    expect(a.fireReminder).toBe(false)
  })

  it('does NOT fire a reminder when the guard has no account', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      guardHasAccount: false,
      status: status('pending'),
      now: '2026-06-09T23:40:00Z',
    })
    expect(a.fireReminder).toBe(false)
  })

  it('does NOT re-fire a reminder once already sent (idempotency)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      reminderAlreadySent: true,
      status: status('pending'),
      now: '2026-06-09T23:40:00Z',
    })
    expect(a.fireReminder).toBe(false)
  })

  it('does NOT fire a reminder exactly at the deadline (window is strictly before)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending'),
      now: DEADLINE,
    })
    expect(a.fireReminder).toBe(false)
  })

  it('honors a custom reminder window', () => {
    // 50 min out with a 60-min window → inside.
    const a = classifyArrivalSweepAction({
      ...base,
      reminderWindowMinutes: 60,
      status: status('pending'),
      now: '2026-06-09T23:10:00Z',
    })
    expect(a.fireReminder).toBe(true)
  })

  it('does not fire a reminder for an overdue obligation (overdue supersedes)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('overdue'),
      now: '2026-06-09T23:40:00Z',
    })
    expect(a.fireReminder).toBe(false)
  })

  it('suppresses the reminder on a malformed deadline rather than throwing', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending', 'not-a-date'),
      now: '2026-06-09T23:40:00Z',
    })
    expect(a.fireReminder).toBe(false)
  })
})

describe('DEFAULT_REMINDER_WINDOW_MINUTES', () => {
  it('is 30 minutes', () => {
    expect(DEFAULT_REMINDER_WINDOW_MINUTES).toBe(30)
  })
})

describe('classifyArrivalSweepAction — 3-rung deadline-relative escalation', () => {
  // DEADLINE = '2026-06-10T00:00:00.000Z'
  // tier1Minutes = 60 → officer escalation fires at DEADLINE + 60min = T01:00Z
  // tier2Minutes = 120 → manager escalation fires at DEADLINE + 120min = T02:00Z

  it('(a) pending in reminder window + guardHasAccount + !reminderAlreadySent → fireReminder true, all escalations false', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending'),
      now: '2026-06-09T23:40:00Z', // 20 min before deadline
    })
    expect(a.fireReminder).toBe(true)
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('(b) overdue, nothing notified, now < deadline+tier1 → fireOverdue true, both escalations false', () => {
    // deadline+tier1 = T01:00Z; now = T00:30Z (30min past deadline, before tier1)
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('overdue'),
      now: '2026-06-10T00:30:00Z',
    })
    expect(a.fireOverdue).toBe(true)
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('(c) overdue, now ≥ deadline+tier1, !officerEscalationAlreadySent → fireOfficerEscalation true (officers)', () => {
    // now = T01:30Z — past tier1 (T01:00Z), before tier2 (T02:00Z)
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true, // first alert already done
      status: status('overdue'),
      now: '2026-06-10T01:30:00Z',
    })
    expect(a.fireOfficerEscalation).toBe(true)
    expect(a.fireManagerEscalation).toBe(false)
    expect(a.fireOverdue).toBe(false)
  })

  it('(d) overdue, now ≥ deadline+tier2, !managerEscalationAlreadySent → fireManagerEscalation true (deployment manager)', () => {
    // now = T02:30Z — past tier2 (T02:00Z)
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      officerEscalationAlreadySent: true,
      status: status('overdue'),
      now: '2026-06-10T02:30:00Z',
    })
    expect(a.fireManagerEscalation).toBe(true)
    expect(a.fireOfficerEscalation).toBe(false) // already sent
    expect(a.fireOverdue).toBe(false)
  })

  it('(e-officer) officer escalation suppressed when officerEscalationAlreadySent is true', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      officerEscalationAlreadySent: true,
      status: status('overdue'),
      now: '2026-06-10T01:30:00Z',
    })
    expect(a.fireOfficerEscalation).toBe(false)
  })

  it('(e-manager) manager escalation suppressed when managerEscalationAlreadySent is true', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      officerEscalationAlreadySent: true,
      managerEscalationAlreadySent: true,
      status: status('overdue'),
      now: '2026-06-10T03:00:00Z',
    })
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('(f) fireOverdue suppressed when overdueAlreadyNotified is true', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      status: status('overdue'),
      now: '2026-06-10T00:30:00Z',
    })
    expect(a.fireOverdue).toBe(false)
  })

  it('fires both supervisor and deployment escalation simultaneously if neither sent and now ≥ tier2', () => {
    // If the sweep missed tier1 tick, both fire in the same tick
    const a = classifyArrivalSweepAction({
      ...base,
      overdueAlreadyNotified: true,
      status: status('overdue'),
      now: '2026-06-10T02:30:00Z',
    })
    expect(a.fireOfficerEscalation).toBe(true)
    expect(a.fireManagerEscalation).toBe(true)
  })

  it('does not fire any escalation for a confirmed obligation', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('confirmed'),
      now: '2026-06-10T03:00:00Z',
    })
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('does not fire escalation for a pending obligation (not yet overdue)', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('pending'),
      now: '2026-06-10T03:00:00Z', // past deadline+tier2 but state is pending
    })
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })

  it('suppresses escalations on a malformed deadline rather than throwing', () => {
    const a = classifyArrivalSweepAction({
      ...base,
      status: status('overdue', 'not-a-date'),
      now: '2026-06-10T03:00:00Z',
    })
    expect(a.fireOfficerEscalation).toBe(false)
    expect(a.fireManagerEscalation).toBe(false)
  })
})
