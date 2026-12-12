// __tests__/lib/notifications/email-controls-meta-drift.test.ts
//
// The "no more drift" guarantee for PR4's per-kind digest cadence work:
// EMAIL_CONTROL_META's hand-maintained `schedule` strings used to describe
// each digest's cron cadence in prose (drift-prone — nothing kept them in
// sync with vercel.json). humanizeCron() now derives `schedule` FROM the
// cron expression at module init; this file asserts (a) humanizeCron renders
// correctly and (b) every digest's recorded `cron`+`cronPath` still matches
// what's actually registered in vercel.json.
import { describe, it, expect } from 'vitest'
import vercelConfig from '@/vercel.json'
import { humanizeCron, EMAIL_CONTROL_META } from '@/lib/notifications/email-controls-meta'

describe('humanizeCron', () => {
  it('renders a daily UTC cron as a PHT daily cadence', () => {
    expect(humanizeCron('0 0 * * *')).toBe('Daily, 8:00 AM PHT')
  })
  it('renders a single-weekday UTC cron as a PHT weekly cadence', () => {
    expect(humanizeCron('30 0 * * 1')).toBe('Every Mon, 8:30 AM PHT')
    expect(humanizeCron('30 1 * * 1')).toBe('Every Mon, 9:30 AM PHT')
  })
  it('renders a multi-weekday UTC cron joined with "&"', () => {
    expect(humanizeCron('0 0 * * 1,4')).toBe('Every Mon & Thu, 8:00 AM PHT')
  })
  it('joins 3+ weekdays with commas and a trailing "&"', () => {
    expect(humanizeCron('0 0 * * 1,3,5')).toBe('Every Mon, Wed & Fri, 8:00 AM PHT')
  })
  it('rolls the weekday forward across the UTC→PHT midnight crossing', () => {
    // 21:30 UTC + 8h = 05:30 the NEXT calendar day — a "Sun" UTC cron reads
    // as "Mon 5:30 AM PHT" to a human in Manila (matches sa-payroll-period-digest: "30 21 * * *").
    expect(humanizeCron('30 21 * * 0')).toBe('Every Mon, 5:30 AM PHT')
    expect(humanizeCron('30 21 * * *')).toBe('Daily, 5:30 AM PHT')
  })
  it('falls back to the raw expression for shapes it does not understand', () => {
    expect(humanizeCron('0 */6 * * *')).toBe('0 */6 * * *')   // step values
    expect(humanizeCron('0 0 1 * *')).toBe('0 0 1 * *')       // day-of-month
    expect(humanizeCron('*/15 * * * *')).toBe('*/15 * * * *') // unparsed minute
    expect(humanizeCron('not a cron')).toBe('not a cron')     // garbage
  })
})

describe('EMAIL_CONTROL_META — no drift vs vercel.json', () => {
  const crons = (vercelConfig as { crons: { path: string; schedule: string }[] }).crons
  const scheduleByPath = new Map(crons.map((c) => [c.path, c.schedule]))

  const withCron = Object.entries(EMAIL_CONTROL_META).filter(([, v]) => v.cron && v.cronPath)

  it('has at least one digest entry with cron metadata (guards against an accidental empty test)', () => {
    expect(withCron.length).toBeGreaterThan(0)
  })

  for (const [key, meta] of withCron) {
    it(`${key}: cronPath "${meta.cronPath}" is registered in vercel.json with schedule "${meta.cron}"`, () => {
      expect(scheduleByPath.has(meta.cronPath!)).toBe(true)
      expect(scheduleByPath.get(meta.cronPath!)).toBe(meta.cron)
    })
  }

  it('every isDigest entry carries a cron + cronPath (so this drift test actually covers every digest)', () => {
    for (const [key, meta] of Object.entries(EMAIL_CONTROL_META)) {
      if (meta.isDigest) {
        expect(meta.cron, `${key} missing cron`).toBeTruthy()
        expect(meta.cronPath, `${key} missing cronPath`).toBeTruthy()
      }
    }
  })
})
