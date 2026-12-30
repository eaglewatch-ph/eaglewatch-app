import { describe, it, expect } from 'vitest'
import { computeArrivalDeadline, deriveArrivalState } from '@/lib/deployment-soundoff/arrival-status'

const SHIFT_TIMES = { duty_ds_start: '06:00', duty_ns_start: '18:00' }
// effective 2026-06-10, DS start 06:00 PHT = 2026-06-09T22:00:00Z.
const ACK_EARLY = '2026-06-09T20:00:00Z' // acknowledged before shift start

describe('computeArrivalDeadline', () => {
  it('DS: deadline = shift start + 2h grace when acknowledged before shift start', () => {
    const { expectedArrival, deadline } = computeArrivalDeadline({
      effectiveDate: '2026-06-10', shift: 'DS', shiftTimes: SHIFT_TIMES, acknowledgedAt: ACK_EARLY,
    })
    expect(expectedArrival.toISOString()).toBe('2026-06-09T22:00:00.000Z') // 06:00 PHT
    expect(deadline.toISOString()).toBe('2026-06-10T00:00:00.000Z')        // +2h grace
  })

  it('uses fallback DS 06:00 / NS 18:00 when the detachment time is null', () => {
    const { expectedArrival } = computeArrivalDeadline({
      effectiveDate: '2026-06-10', shift: 'NS',
      shiftTimes: { duty_ds_start: null, duty_ns_start: null },
      acknowledgedAt: ACK_EARLY,
    })
    expect(expectedArrival.toISOString()).toBe('2026-06-10T10:00:00.000Z') // 18:00 PHT
  })

  it('late paperwork: anchors on acknowledged_at when the AO was acknowledged after shift start', () => {
    const ackLate = '2026-06-10T03:00:00Z' // 11:00 PHT, well after 06:00 start
    const { deadline } = computeArrivalDeadline({
      effectiveDate: '2026-06-10', shift: 'DS', shiftTimes: SHIFT_TIMES, acknowledgedAt: ackLate,
    })
    expect(deadline.toISOString()).toBe('2026-06-10T05:00:00.000Z') // ack + 2h
  })

  it('shift unknown: deadline = end of effective PHT day (no extra grace)', () => {
    const { deadline } = computeArrivalDeadline({
      effectiveDate: '2026-06-10', shift: null, shiftTimes: SHIFT_TIMES, acknowledgedAt: ACK_EARLY,
    })
    expect(deadline.toISOString()).toBe('2026-06-10T15:59:00.000Z') // 23:59 PHT
  })
})

describe('deriveArrivalState', () => {
  const base = {
    effectiveDate: '2026-06-10', shift: 'DS' as const, shiftTimes: SHIFT_TIMES, acknowledgedAt: ACK_EARLY,
  }

  it('pending before the deadline, no signal', () => {
    const s = deriveArrivalState({ ...base, signals: {}, now: '2026-06-09T23:00:00Z' })
    expect(s.state).toBe('pending')
  })

  it('overdue past the deadline, no signal', () => {
    const s = deriveArrivalState({ ...base, signals: {}, now: '2026-06-10T01:00:00Z' })
    expect(s.state).toBe('overdue')
  })

  it('surfaces expectedArrival (the shift start) alongside the deadline', () => {
    const s = deriveArrivalState({ ...base, signals: {}, now: '2026-06-09T23:00:00Z' })
    expect(s.expectedArrival).toBe('2026-06-09T22:00:00.000Z') // 06:00 PHT
    expect(s.deadline).toBe('2026-06-10T00:00:00.000Z')        // +2h grace
  })

  it('confirmed on-time via explicit verified sound-off before shift start', () => {
    const s = deriveArrivalState({
      ...base,
      signals: { explicit: { soundedOffAt: '2026-06-09T21:55:00Z', method: 'verified' } },
      now: '2026-06-09T23:00:00Z',
    })
    expect(s.state).toBe('confirmed'); expect(s.late).toBe(false); expect(s.satisfiedBy).toBe('verified')
  })

  it('confirmed-LATE when the sound-off lands after shift start (records minutesLate vs shift start)', () => {
    // shift start 06:00 PHT = 22:00Z prev day; sounded off 06:30 PHT = 22:30Z prev day = 30 min late
    const s = deriveArrivalState({
      ...base,
      signals: { explicit: { soundedOffAt: '2026-06-09T22:30:00Z', method: 'relayed' } },
      now: '2026-06-10T02:00:00Z',
    })
    expect(s.state).toBe('confirmed'); expect(s.late).toBe(true); expect(s.minutesLate).toBe(30)
  })

  it('auto-satisfies from a DAR present time_in', () => {
    const s = deriveArrivalState({
      ...base, signals: { darTimeIn: '2026-06-09T22:10:00Z' }, now: '2026-06-10T02:00:00Z',
    })
    expect(s.state).toBe('confirmed'); expect(s.satisfiedBy).toBe('dar')
  })

  it('auto-satisfies from a daily soundoff start', () => {
    const s = deriveArrivalState({
      ...base, signals: { soundoffStartAt: '2026-06-09T22:05:00Z' }, now: '2026-06-10T02:00:00Z',
    })
    expect(s.state).toBe('confirmed'); expect(s.satisfiedBy).toBe('soundoff')
  })

  it('picks the EARLIEST satisfying signal across sources', () => {
    const s = deriveArrivalState({
      ...base,
      signals: {
        explicit: { soundedOffAt: '2026-06-09T23:00:00Z', method: 'relayed' },
        darTimeIn: '2026-06-09T22:05:00Z',
      },
      now: '2026-06-10T02:00:00Z',
    })
    expect(s.satisfiedBy).toBe('dar'); expect(s.satisfiedAt).toBe('2026-06-09T22:05:00Z')
  })

  it('NS confirmed-LATE: NS start 18:00 PHT = 10:00Z; sound-off 18:40 PHT = 10:40Z → 40 min late', () => {
    const s = deriveArrivalState({
      effectiveDate: '2026-06-10', shift: 'NS', shiftTimes: SHIFT_TIMES,
      acknowledgedAt: '2026-06-10T08:00:00Z', // 16:00 PHT, before 18:00 start
      signals: { explicit: { soundedOffAt: '2026-06-10T10:40:00Z', method: 'verified' } },
      now: '2026-06-10T13:00:00Z',
    })
    expect(s.state).toBe('confirmed'); expect(s.late).toBe(true); expect(s.minutesLate).toBe(40)
  })

  it('exactly at the deadline is still pending (strict > exclusive contract)', () => {
    const { deadline } = computeArrivalDeadline(base)
    const s = deriveArrivalState({ ...base, signals: {}, now: deadline.toISOString() })
    expect(s.state).toBe('pending')
  })

  it('satisfied AFTER the deadline is still confirmed (late), never overdue', () => {
    const { deadline } = computeArrivalDeadline(base)
    const afterDeadline = new Date(deadline.getTime() + 60 * 60_000).toISOString() // +1h
    const s = deriveArrivalState({
      ...base,
      signals: { explicit: { soundedOffAt: afterDeadline, method: 'relayed' } },
      now: '2026-06-10T12:00:00Z', // far past the deadline
    })
    expect(s.state).toBe('confirmed'); expect(s.late).toBe(true)
  })
})

// Failure caught: a site that started filing weeks later making every earlier deployment read ~1,500 hours late.
describe('deriveArrivalState — a passive signal long after the due time', () => {
  // Due 2026-06-10 06:00 PHT = 2026-06-09T22:00:00Z.
  const at = (signals: Parameters<typeof deriveArrivalState>[0]['signals']) => deriveArrivalState({
    effectiveDate: '2026-06-10', shift: 'DS', shiftTimes: SHIFT_TIMES, acknowledgedAt: ACK_EARLY, signals, now: '2026-09-01T00:00:00Z',
  })

  it('a first DAR entry 60 days later is not an arrival time: confirmed, not late, unrecorded', () => {
    expect(at({ darTimeIn: '2026-08-08T22:00:00Z' }))
      .toMatchObject({ state: 'confirmed', late: false, minutesLate: null, arrivalUnrecorded: true })
  })

  it('a DAR entry 3 h after the due time is still 180 minutes late', () => {
    expect(at({ darTimeIn: '2026-06-10T01:00:00Z' })).toMatchObject({ late: true, minutesLate: 180, arrivalUnrecorded: false })
  })

  it('an explicit sound-off 3 days late is still late', () => {
    expect(at({ explicit: { soundedOffAt: '2026-06-12T22:00:00Z', method: 'relayed' } }))
      .toMatchObject({ late: true, minutesLate: 4320, arrivalUnrecorded: false })
  })
})
