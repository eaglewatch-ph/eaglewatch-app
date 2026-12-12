import { describe, it, expect } from 'vitest'
import { isPgCronFailure, summarizePgCronRuns, type PgCronRunRow } from './pgcron'

// Helper: a run row (newest-first order is the caller's responsibility).
function run(status: string | null, start: string | null, msg: string | null = null): PgCronRunRow {
  return { status, start_time: start, end_time: start, return_message: msg }
}

const T = (h: number) => `2026-07-01T${String(h).padStart(2, '0')}:00:00.000Z`

describe('isPgCronFailure', () => {
  it('treats succeeded / starting / running as NOT failures (case-insensitive)', () => {
    expect(isPgCronFailure('succeeded')).toBe(false)
    expect(isPgCronFailure('SUCCEEDED')).toBe(false)
    expect(isPgCronFailure('starting')).toBe(false)
    expect(isPgCronFailure('running')).toBe(false)
  })
  it('treats null / empty as NOT a failure', () => {
    expect(isPgCronFailure(null)).toBe(false)
  })
  it('treats anything else as a failure', () => {
    expect(isPgCronFailure('failed')).toBe(true)
    expect(isPgCronFailure('timeout')).toBe(true)
    expect(isPgCronFailure('aborted')).toBe(true)
  })
})

describe('summarizePgCronRuns', () => {
  it('empty rows ⇒ all null / 0 (parity with "never ran")', () => {
    expect(summarizePgCronRuns([])).toEqual({
      lastCronAtMs: null, lastSuccessAtMs: null, consecutiveFailures: 0, lastStatus: null, lastError: null,
      lastDurationMs: null, baselineDurationMs: null, lastSucceededWindow: null,
    })
  })

  it('all-failed streak counts every leading failure', () => {
    const rows = [run('failed', T(4), 'boom-4'), run('failed', T(3), 'boom-3'), run('failed', T(2), 'boom-2')]
    const s = summarizePgCronRuns(rows)
    expect(s.consecutiveFailures).toBe(3)
    expect(s.lastCronAtMs).toBe(Date.parse(T(4)))
    expect(s.lastSuccessAtMs).toBeNull()
    expect(s.lastStatus).toBe('failed')
    expect(s.lastError).toBe('boom-4') // newest failed row's message
  })

  it('a succeeded row breaks the leading-failure streak', () => {
    const rows = [run('failed', T(6), 'b6'), run('failed', T(5), 'b5'), run('succeeded', T(4)), run('failed', T(3), 'b3')]
    const s = summarizePgCronRuns(rows)
    expect(s.consecutiveFailures).toBe(2) // stops at the succeeded row
    expect(s.lastSuccessAtMs).toBe(Date.parse(T(4))) // newest succeeded row
    expect(s.lastError).toBe('b6')
  })

  it('an in-flight run (running) at the head breaks the streak and is not a failure', () => {
    const rows = [run('running', T(7)), run('failed', T(6), 'b6'), run('failed', T(5), 'b5')]
    const s = summarizePgCronRuns(rows)
    expect(s.consecutiveFailures).toBe(0)
    expect(s.lastStatus).toBe('running')
    expect(s.lastCronAtMs).toBe(Date.parse(T(7)))
  })

  it('extracts lastSuccessAtMs from an older succeeded row even when head succeeded', () => {
    const rows = [run('succeeded', T(9)), run('failed', T(8), 'b8'), run('succeeded', T(7))]
    const s = summarizePgCronRuns(rows)
    expect(s.consecutiveFailures).toBe(0)
    expect(s.lastSuccessAtMs).toBe(Date.parse(T(9))) // newest succeeded
    expect(s.lastError).toBe('b8') // newest failed row's message, even though not leading
  })

  it('extracts the newest run duration and a median baseline from OLDER succeeded runs', () => {
    const rows = [
      { status: 'succeeded', start_time: '2026-07-03T00:05:00Z', end_time: '2026-07-03T00:10:00Z', return_message: null, duration_ms: 300_000 },
      { status: 'succeeded', start_time: '2026-07-02T00:05:00Z', end_time: null, return_message: null, duration_ms: 20_000 },
      { status: 'failed',    start_time: '2026-07-01T00:05:00Z', end_time: null, return_message: 'x', duration_ms: 999_999 },
      { status: 'succeeded', start_time: '2026-06-30T00:05:00Z', end_time: null, return_message: null, duration_ms: 30_000 },
      { status: 'succeeded', start_time: '2026-06-29T00:05:00Z', end_time: null, return_message: null, duration_ms: 40_000 },
    ]
    const s = summarizePgCronRuns(rows)
    expect(s.lastDurationMs).toBe(300_000)
    expect(s.baselineDurationMs).toBe(30_000) // median of 20k/30k/40k — failed run excluded
  })

  it('duration fields are null when history is empty or durations are missing', () => {
    expect(summarizePgCronRuns([]).lastDurationMs).toBeNull()
    expect(summarizePgCronRuns([]).baselineDurationMs).toBeNull()
    const s = summarizePgCronRuns([
      { status: 'succeeded', start_time: '2026-07-03T00:05:00Z', end_time: null, return_message: null, duration_ms: null },
    ])
    expect(s.lastDurationMs).toBeNull()
    expect(s.baselineDurationMs).toBeNull()
  })
})
