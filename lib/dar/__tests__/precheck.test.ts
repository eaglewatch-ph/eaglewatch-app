import { describe, it, expect } from 'vitest'
import { darSubmitPrecheck, backwardsTimesMessage, noTimeInMessage, overlongTimesMessage, type SentRow } from '../precheck'

const row = (over: Partial<SentRow> = {}): SentRow => ({ post_id: 'p1', shift: 'DS', guard_id: 'g1', status_code: 'present', time_in: '2026-10-01T08:00:00+08:00', time_out: '2026-10-01T17:00:00+08:00', unmanned_reason: null, ...over })
const label = (r: SentRow) => (r.post_id === 'p1' ? 'Main Lobby' : r.post_id)

describe('darSubmitPrecheck — the server\'s certain refusals, decided locally', () => {
  it('a valid set passes', () => { expect(darSubmitPrecheck([row(), row({ post_id: 'p2', guard_id: null, status_code: 'absent', time_in: null, time_out: null, unmanned_reason: 'no one reported' })], label)).toBeNull() })
  it('an unmanned row without a reason (blank or whitespace) is refused with the server\'s message', () => {
    expect(darSubmitPrecheck([row({ guard_id: null, status_code: 'absent', unmanned_reason: '   ' })], label)).toBe('Unmanned post Main Lobby (DS) requires a reason')
    expect(darSubmitPrecheck([row({ guard_id: null, status_code: 'absent', unmanned_reason: null })], label)).toBe('Unmanned post Main Lobby (DS) requires a reason')
  })
  it('a missing status is refused', () => { expect(darSubmitPrecheck([row({ status_code: '' })], label)).toBe('Missing status for post p1/DS') })
  it('a present-status manned row with no time-in is refused; an absent-status one is not', () => {
    expect(darSubmitPrecheck([row({ time_in: null, time_out: null })], label)).toBe(noTimeInMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_in: null, time_out: null, status_code: 'absent' })], label)).toBeNull()
  })
  it('a time-out at or before the time-in is refused (equal counts); a missing time-out is fine', () => {
    expect(darSubmitPrecheck([row({ time_out: '2026-10-01T08:00:00+08:00' })], label)).toBe(backwardsTimesMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_out: '2026-10-01T07:00:00+08:00' })], label)).toBe(backwardsTimesMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_out: null })], label)).toBeNull()
  })
  it('a time-out more than 999 hours after the time-in is refused like the server (the hours column cannot hold it)', () => {
    expect(darSubmitPrecheck([row({ time_out: '2026-11-12T08:00:00+08:00' })], label)).toBe(overlongTimesMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_out: '2026-10-20T08:00:00+08:00' })], label)).toBeNull()
  })
  it('an unparseable time (hand-posted) is refused like an over-long span, never passed', () => {
    expect(darSubmitPrecheck([row({ time_out: 'not-a-time' })], label)).toBe(overlongTimesMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_in: 'garbage', time_out: null })], label)).toBe(overlongTimesMessage(['Main Lobby (DS)']))
  })
  it('a non-ISO string PostgreSQL could read differently from Node is refused (2-digit year), by name', () => {
    expect(darSubmitPrecheck([row({ time_in: '1960-01-01T00:00:00Z', time_out: 'Jan 2 60 00:00 GMT' })], label)).toBe(overlongTimesMessage(['Main Lobby (DS)']))
    expect(darSubmitPrecheck([row({ time_out: '2026-10-01T17:00:00' })], label)).toBe(overlongTimesMessage(['Main Lobby (DS)']))
  })
  it('a bare schedule pre-fill (HH:MM, anchored by the server) is not judged here', () => {
    expect(darSubmitPrecheck([row({ time_in: '07:00', time_out: '19:00' })], label)).toBeNull()
  })
  it('a night shift whose time-out is the NEXT day is valid', () => {
    expect(darSubmitPrecheck([row({ shift: 'NS', time_in: '2026-10-01T19:00:00+08:00', time_out: '2026-10-02T07:00:00+08:00' })], label)).toBeNull()
  })
  it('names at most five posts and counts the rest, like the server', () => {
    const many = Array.from({ length: 7 }, (_, i) => row({ post_id: `p${i + 10}`, time_in: null, time_out: null }))
    expect(darSubmitPrecheck(many, label)).toContain(', +2 more')
  })
})
