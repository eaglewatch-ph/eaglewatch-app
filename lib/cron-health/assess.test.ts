import { describe, it, expect } from 'vitest'
import { assessCronHealth } from './assess'

const H = 3600_000
const base = { nowMs: 100 * H, consecutiveFailures: 0, staleHours: 30, failStreak: 2 }

describe('assessCronHealth', () => {
  it('returns ok when the cron has never run (null heartbeat)', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: null })).toBe('ok')
  })

  it('returns ok with a fresh heartbeat and no failures', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 99 * H })).toBe('ok')
  })

  it('returns stale when the heartbeat is older than staleHours', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 31 * H })).toBe('stale')
  })

  it('returns failing when consecutiveFailures reaches failStreak', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 99 * H, consecutiveFailures: 2 })).toBe('failing')
  })

  it('prefers failing over stale (fires-but-throws keeps heartbeat fresh)', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 99 * H, consecutiveFailures: 5 })).toBe('failing')
  })

  it('returns failing (not stale) when BOTH staleness and streak thresholds are met', () => {
    // 31h stale AND streak reached — failing must win (guards the precedence ordering)
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 31 * H, consecutiveFailures: 2 })).toBe('failing')
  })

  it('does not trigger stale at exactly the threshold (strict >)', () => {
    // now - last === staleHours*3600000 → ok, not stale
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 30 * H })).toBe('ok')
  })

  it('returns missing when scheduled is false (pg_cron disabled/absent) even with a fresh heartbeat', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 99 * H, scheduled: false })).toBe('missing')
  })

  it('scheduled=true never forces missing (fresh heartbeat ⇒ ok)', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 99 * H, scheduled: true })).toBe('ok')
  })

  it('returns missing when never-run and the first-seen grace (stale window) has elapsed', () => {
    // first-seen 31h ago, staleHours 30 ⇒ past grace ⇒ missing
    expect(assessCronHealth({ ...base, lastCronAtMs: null, firstSeenAtMs: 100 * H - 31 * H })).toBe('missing')
  })

  it('returns ok when never-run but still within the first-seen grace window', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: null, firstSeenAtMs: 100 * H - 10 * H })).toBe('ok')
  })

  it('returns ok when never-run and first-seen is not yet stamped (null)', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: null, firstSeenAtMs: null })).toBe('ok')
  })

  it('does not go missing at exactly the grace threshold (strict >)', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: null, firstSeenAtMs: 100 * H - 30 * H })).toBe('ok')
  })

  it('returns degraded when the run is otherwise ok but stamped degraded', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 1 * H, degraded: true })).toBe('degraded')
  })

  it('failing beats degraded', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 1 * H, consecutiveFailures: 2, degraded: true })).toBe('failing')
  })

  it('stale beats degraded', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 31 * H, degraded: true })).toBe('stale')
  })

  it('degraded is ignored for a never-run cron', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: null, degraded: true })).toBe('ok')
  })

  it('missing (unscheduled) beats degraded', () => {
    expect(assessCronHealth({ ...base, lastCronAtMs: 100 * H - 1 * H, scheduled: false, degraded: true })).toBe('missing')
  })
})
