import { describe, it, expect } from 'vitest'
import {
  FATIGUE_ALERT_DAYS,
  FATIGUE_WATCH_DAYS,
  classifyFatigueAlerts,
  episodeKey,
  splitBands,
  streakStartDate,
  type AlertLedger,
  type FatigueRow,
} from '@/lib/fatigue/fatigue-rules'

function row(over: Partial<FatigueRow> = {}): FatigueRow {
  const streak = over.streak ?? 14
  const latestWorkDate = over.latestWorkDate ?? '2026-08-18'
  return {
    guardId: 'g1',
    detachmentId: 'd1',
    latestWorkDate,
    streak,
    shift: 'day',
    evidence: 'rested',
    guardName: 'Zugu Guse, Vobadi',
    detachmentName: 'A&F MOA',
    streakStart: streakStartDate(latestWorkDate, streak),
    ...over,
  }
}

describe('streakStartDate', () => {
  it('counts the latest work day as day 1 of the run', () => {
    // A 1-day streak starts on the day itself, not the day before.
    expect(streakStartDate('2026-08-18', 1)).toBe('2026-08-18')
    expect(streakStartDate('2026-08-18', 14)).toBe('2026-08-05')
  })

  it('is STABLE as the same streak grows — the episode key must not drift', () => {
    // Day 14 (worked through the 18th) and day 15 (worked through the 19th)
    // are the same run, so they must resolve to the same episode.
    expect(streakStartDate('2026-08-18', 14)).toBe(streakStartDate('2026-08-19', 15))
    expect(streakStartDate('2026-08-18', 14)).toBe(streakStartDate('2026-08-25', 21))
  })

  it('crosses a month boundary correctly', () => {
    expect(streakStartDate('2026-09-02', 14)).toBe('2026-08-20')
  })
})

describe('classifyFatigueAlerts', () => {
  it('fires for an episode never alerted, marked as not an escalation', () => {
    const fired = classifyFatigueAlerts([row({ streak: 14 })], new Map())
    expect(fired).toHaveLength(1)
    expect(fired[0].escalation).toBe(false)
  })

  it('does NOT re-fire the next day — the whole point of the ledger', () => {
    const r = row({ streak: 15, latestWorkDate: '2026-08-19' })
    const ledger: AlertLedger = new Map([[episodeKey(r.guardId, r.streakStart), 14]])
    expect(classifyFatigueAlerts([r], ledger)).toHaveLength(0)
  })

  it('re-fires once the streak has run another full cadence, as an escalation', () => {
    const r = row({ streak: 21, latestWorkDate: '2026-08-25' })
    const ledger: AlertLedger = new Map([[episodeKey(r.guardId, r.streakStart), 14]])
    const fired = classifyFatigueAlerts([r], ledger)
    expect(fired).toHaveLength(1)
    expect(fired[0].escalation).toBe(true)
  })

  it('holds fire one day short of the cadence', () => {
    const r = row({ streak: 20, latestWorkDate: '2026-08-24' })
    const ledger: AlertLedger = new Map([[episodeKey(r.guardId, r.streakStart), 14]])
    expect(classifyFatigueAlerts([r], ledger)).toHaveLength(0)
  })

  it('re-arms after a real rest day, because the new run has a new start date', () => {
    // Alerted at 20 days on an episode that began Aug 5. The guard then rests
    // and starts a fresh 14-day run — a DIFFERENT episode, so it alerts again
    // even though 14 < 20.
    const old = row({ streak: 20, latestWorkDate: '2026-08-24' })
    const ledger: AlertLedger = new Map([[episodeKey(old.guardId, old.streakStart), 20]])
    const fresh = row({ streak: 14, latestWorkDate: '2026-09-20' })
    expect(fresh.streakStart).not.toBe(old.streakStart)
    const fired = classifyFatigueAlerts([fresh], ledger)
    expect(fired).toHaveLength(1)
    expect(fired[0].escalation).toBe(false)
  })

  it('never fires below the threshold, ledger or not', () => {
    expect(classifyFatigueAlerts([row({ streak: FATIGUE_ALERT_DAYS - 1 })], new Map())).toHaveLength(0)
  })

  it('keys the ledger per guard — one guard alerting does not mute another', () => {
    const a = row({ guardId: 'g1', streak: 14 })
    const b = row({ guardId: 'g2', streak: 14 })
    const ledger: AlertLedger = new Map([[episodeKey('g1', a.streakStart), 14]])
    const fired = classifyFatigueAlerts([a, b], ledger)
    expect(fired.map((r) => r.guardId)).toEqual(['g2'])
  })
})

describe('splitBands', () => {
  it('splits at the alarm threshold and drops anyone below the watch floor', () => {
    const rows = [
      row({ guardId: 'a', streak: 18 }),
      row({ guardId: 'b', streak: FATIGUE_ALERT_DAYS }),
      row({ guardId: 'c', streak: FATIGUE_ALERT_DAYS - 1 }),
      row({ guardId: 'd', streak: FATIGUE_WATCH_DAYS }),
      row({ guardId: 'e', streak: FATIGUE_WATCH_DAYS - 1 }),
    ]
    const { urgent, watch } = splitBands(rows)
    expect(urgent.map((r) => r.guardId)).toEqual(['a', 'b'])
    expect(watch.map((r) => r.guardId)).toEqual(['c', 'd'])
  })

  it('sorts each band worst-first', () => {
    const { urgent } = splitBands([
      row({ guardId: 'a', streak: 15 }),
      row({ guardId: 'b', streak: 30 }),
      row({ guardId: 'c', streak: 20 }),
    ])
    expect(urgent.map((r) => r.streak)).toEqual([30, 20, 15])
  })
})
