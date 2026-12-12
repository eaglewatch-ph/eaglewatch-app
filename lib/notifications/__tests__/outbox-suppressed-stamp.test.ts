import { describe, it, expect } from 'vitest'
import { outboxOutcome, blastOutcome } from '../outbox-outcome'
import type { SendEmailResult } from '../email'

describe('outboxOutcome', () => {
  it('sent → stamp + count sent', () => {
    expect(outboxOutcome({ ok: true })).toEqual({ stamp: true, bucket: 'sent' })
  })
  it('suppressed (throttled) → stamp + count skipped, NOT failed', () => {
    expect(outboxOutcome({ ok: false, error: 'Email throttled (min 14400s per recipient)', suppressed: 'throttled' }))
      .toEqual({ stamp: true, bucket: 'skipped' })
  })
  it('real failure → no stamp, count failed (retries next run)', () => {
    expect(outboxOutcome({ ok: false, error: 'Resend 500: boom' }))
      .toEqual({ stamp: false, bucket: 'failed' })
  })
  it('master-pause → stamp + count skipped (a pause day must not accumulate a re-enable flood)', () => {
    expect(outboxOutcome({ ok: false, error: 'Email paused (master switch)', suppressed: 'paused' }))
      .toEqual({ stamp: true, bucket: 'skipped' })
  })
})

describe('blastOutcome', () => {
  const okRes: SendEmailResult = { ok: true }
  const throttledRes: SendEmailResult = { ok: false, error: 'Email throttled (min 14400s per recipient)', suppressed: 'throttled' }
  const failedRes: SendEmailResult = { ok: false, error: 'Resend 500: boom' }

  it('any success wins even in a mixed blast → sent', () => {
    expect(blastOutcome([throttledRes, okRes, failedRes])).toBe('sent')
  })
  it('every send throttled → suppressed (deliberate drop, stamp — no retry loop)', () => {
    expect(blastOutcome([throttledRes, throttledRes])).toBe('suppressed')
  })
  it('PARTIAL: one throttled + one hard-failed → failed (real failure keeps its retry path)', () => {
    expect(blastOutcome([throttledRes, failedRes])).toBe('failed')
  })
  it('all hard-failed → failed', () => {
    expect(blastOutcome([failedRes, failedRes])).toBe('failed')
  })
  it('empty blast → failed (never treat zero results as a deliberate drop)', () => {
    expect(blastOutcome([])).toBe('failed')
  })
  it('every send paused → suppressed (stamp-and-drop, same as throttle)', () => {
    const pausedRes: SendEmailResult = { ok: false, error: 'Email paused (master switch)', suppressed: 'paused' }
    expect(blastOutcome([pausedRes, pausedRes])).toBe('suppressed')
  })
})
