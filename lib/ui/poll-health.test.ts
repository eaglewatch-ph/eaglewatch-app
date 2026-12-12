import { describe, it, expect } from 'vitest'
import {
  INITIAL_POLL_HEALTH,
  MAX_BACKOFF_STEPS,
  POLL_BASE_MS,
  STALE_AFTER_FAILURES,
  foldPollHealth,
  isPollStale,
  nextPollDelay,
} from './poll-health'

describe('foldPollHealth', () => {
  it('reports the first failure of a mount', () => {
    const { health, report } = foldPollHealth(INITIAL_POLL_HEALTH, false)
    expect(report).toBe(true)
    expect(health).toEqual({ consecutiveFailures: 1, reported: true })
  })

  it('does not report later failures — this is the 60-events-per-hour bug (EWIAPP-D)', () => {
    let health = INITIAL_POLL_HEALTH
    const reports: boolean[] = []
    // An hour of a dead server action at the base cadence.
    for (let i = 0; i < 60; i++) {
      const next = foldPollHealth(health, false)
      health = next.health
      reports.push(next.report)
    }
    expect(reports.filter(Boolean)).toHaveLength(1)
    expect(health.consecutiveFailures).toBe(60)
  })

  it('stays silent when a flapping poller fails again after recovering', () => {
    let health = INITIAL_POLL_HEALTH
    let reportCount = 0
    for (const ok of [false, true, false, true, false]) {
      const next = foldPollHealth(health, ok)
      health = next.health
      if (next.report) reportCount++
    }
    expect(reportCount).toBe(1)
  })

  it('resets the failure streak on success', () => {
    const failed = foldPollHealth(foldPollHealth(INITIAL_POLL_HEALTH, false).health, false).health
    expect(failed.consecutiveFailures).toBe(2)
    expect(foldPollHealth(failed, true).health.consecutiveFailures).toBe(0)
  })

  it('never reports a success', () => {
    expect(foldPollHealth(INITIAL_POLL_HEALTH, true).report).toBe(false)
  })
})

describe('nextPollDelay', () => {
  it('polls at the base cadence while healthy', () => {
    expect(nextPollDelay(INITIAL_POLL_HEALTH)).toBe(POLL_BASE_MS)
  })

  it('doubles per consecutive failure', () => {
    expect(nextPollDelay({ consecutiveFailures: 1, reported: true })).toBe(POLL_BASE_MS * 2)
    expect(nextPollDelay({ consecutiveFailures: 2, reported: true })).toBe(POLL_BASE_MS * 4)
    expect(nextPollDelay({ consecutiveFailures: 3, reported: true })).toBe(POLL_BASE_MS * 8)
  })

  it('caps the backoff so a recovered poller catches up within ~16 minutes', () => {
    const capped = POLL_BASE_MS * 2 ** MAX_BACKOFF_STEPS
    expect(nextPollDelay({ consecutiveFailures: MAX_BACKOFF_STEPS, reported: true })).toBe(capped)
    expect(nextPollDelay({ consecutiveFailures: 999, reported: true })).toBe(capped)
    expect(capped).toBe(16 * 60_000)
  })

  it('honours a caller-supplied base cadence', () => {
    expect(nextPollDelay(INITIAL_POLL_HEALTH, 5_000)).toBe(5_000)
    expect(nextPollDelay({ consecutiveFailures: 2, reported: true }, 5_000)).toBe(20_000)
  })
})

describe('isPollStale', () => {
  it('is quiet while healthy', () => {
    expect(isPollStale(INITIAL_POLL_HEALTH)).toBe(false)
  })

  it('tolerates a single failure — one dropped request is not an outage', () => {
    expect(isPollStale({ consecutiveFailures: 1, reported: true })).toBe(false)
  })

  it('flags from the second consecutive failure onward', () => {
    expect(isPollStale({ consecutiveFailures: STALE_AFTER_FAILURES, reported: true })).toBe(true)
    expect(isPollStale({ consecutiveFailures: 99, reported: true })).toBe(true)
  })

  it('clears the moment a poll succeeds, however long the outage was', () => {
    const recovered = foldPollHealth({ consecutiveFailures: 99, reported: true }, true).health
    expect(isPollStale(recovered)).toBe(false)
  })

  it('ignores the latched `reported` flag', () => {
    // `reported` never resets within a mount, so keying staleness off it would
    // leave a recovered poller greyed out until the page was reloaded.
    expect(isPollStale({ consecutiveFailures: 0, reported: true })).toBe(false)
  })

  it('starts flagging one step after the backoff first doubles', () => {
    // Ties the threshold to the observable delay: by the time we say "stale"
    // the next attempt is already >= 2 minutes out, so the number on screen is
    // provably minutes old rather than seconds.
    const atThreshold = { consecutiveFailures: STALE_AFTER_FAILURES, reported: true }
    expect(nextPollDelay(atThreshold)).toBeGreaterThanOrEqual(2 * POLL_BASE_MS)
  })
})
