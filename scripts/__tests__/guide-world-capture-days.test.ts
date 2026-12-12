import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  DAR_DAYS, DMC_DAYS, INSPECTIONS_DAYS, INSPECTIONS_FILED, STORY_LOOKBACK,
  STORY_CAPTURE_SECTIONS, STORY_SEED_SECTIONS,
  addDays, assertCaptureDay, captureDayProblem, captureDaysText, cutoffOf, needsStoryDay,
} from '../guides/guide-world.mjs'
import { darHistoryDays } from '../guides/world/dar.mjs'
import { storyFor } from '../guides/world/inspections.mjs'

// The staff-guide story is placed N days back from the capture day, but the app's pages show only the
// current payroll cut-off (1-15 / 16-end). captureDayProblem decides which days of a cut-off can be seeded
// and captured; these tests pin the date arithmetic it and the seed rely on (scripts/guides/README.md).

const guidesDir = path.join(__dirname, '..', 'guides')
const pad = (n: number) => String(n).padStart(2, '0')
const day = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`
const lastOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()

describe('cutoffOf', () => {
  it('splits a month into 1-15 and 16-end', () => {
    expect(cutoffOf('2026-10-01')).toEqual({ start: '2026-10-01', end: '2026-10-15' })
    expect(cutoffOf('2026-10-15')).toEqual({ start: '2026-10-01', end: '2026-10-15' })
    expect(cutoffOf('2026-10-16')).toEqual({ start: '2026-10-16', end: '2026-10-31' })
  })
  it.each([
    ['31-day month', '2026-01-20', '2026-01-31'],
    ['30-day month', '2026-04-20', '2026-04-30'],
    ['Feb 28 (non-leap)', '2026-02-20', '2026-02-28'],
    ['Feb 29 (leap)', '2028-02-20', '2028-02-29'],
  ])('ends the second half at the real month end: %s', (_label, from, end) => {
    expect(cutoffOf(from)).toEqual({ start: `${from.slice(0, 8)}16`, end })
  })
})

describe('darHistoryDays', () => {
  it('lists the cut-off from its first day through yesterday', () => {
    expect(darHistoryDays('2026-10-14')).toHaveLength(13)
    expect(darHistoryDays('2026-10-14')[0]).toBe('2026-10-01')
    expect(darHistoryDays('2026-10-14').at(-1)).toBe('2026-10-13')
    expect(darHistoryDays('2026-10-02')).toEqual(['2026-10-01'])
  })
  it('falls back to the whole previous cut-off on the 1st and the 16th (nothing yet in the current one)', () => {
    expect(darHistoryDays('2026-10-16')).toHaveLength(15)
    expect(darHistoryDays('2026-10-16')[0]).toBe('2026-10-01')
    expect(darHistoryDays('2026-10-16').at(-1)).toBe('2026-10-15')
    expect(darHistoryDays('2026-11-01')[0]).toBe('2026-10-16')
    expect(darHistoryDays('2026-11-01').at(-1)).toBe('2026-10-31')
    expect(darHistoryDays('2026-03-01')).toHaveLength(13) // previous half of Feb 2026: 16..28
  })
})

describe('STORY_LOOKBACK', () => {
  it('is the largest offset any module uses (11 today: the over-filed Tower 1 day)', () => {
    expect(STORY_LOOKBACK).toBe(11)
    expect(Object.keys(INSPECTIONS_FILED).map((k) => Number(k.split(':').pop()))).toContain(STORY_LOOKBACK)
    for (const k of [...Object.values(INSPECTIONS_DAYS), ...Object.values(DMC_DAYS)]) expect(STORY_LOOKBACK).toBeGreaterThanOrEqual(k)
    for (const position of Object.values(DAR_DAYS)) expect(STORY_LOOKBACK).toBeGreaterThanOrEqual(position + 1)
  })
  it('names the days of a month that work', () => {
    expect(captureDaysText()).toBe('12th–15th and 27th–end of month')
    expect(captureDaysText(1)).toBe('2nd–15th and 17th–end of month')
    expect(captureDaysText(2)).toBe('3rd–15th and 18th–end of month')
    expect(captureDaysText(10)).toBe('11th–15th and 26th–end of month')
    expect(captureDaysText(15)).toBe('no day')
  })
})

describe('captureDayProblem', () => {
  it('accepts the day this was built and captured on', () => {
    expect(captureDayProblem('2026-10-14')).toBeNull()
    expect(() => assertCaptureDay('2026-10-14')).not.toThrow()
  })

  it('rejects the 1st and the 16th (the current cut-off holds no day yet)', () => {
    for (const d of ['2026-10-01', '2026-10-16', '2026-11-01', '2027-01-01']) expect(captureDayProblem(d)).toEqual(expect.any(String))
  })

  it('last failing and first passing day of each half', () => {
    expect(captureDayProblem('2026-10-11')).toEqual(expect.any(String))
    expect(captureDayProblem('2026-10-12')).toBeNull()
    expect(captureDayProblem('2026-10-26')).toEqual(expect.any(String))
    expect(captureDayProblem('2026-10-27')).toBeNull()
  })

  it.each([
    ['31-day month', 2026, 10],
    ['31-day month, January (year start)', 2027, 1],
    ['30-day month', 2026, 4],
    ['Feb 28 (non-leap)', 2026, 2],
    ['Feb 29 (leap)', 2028, 2],
  ])('%s: only the 12th-15th and the 27th-end pass', (_label, y, m) => {
    const passing: number[] = []
    for (let d = 1; d <= lastOf(y, m); d++) if (captureDayProblem(day(y, m, d)) === null) passing.push(d)
    const last = lastOf(y, m)
    expect(passing).toEqual([12, 13, 14, 15, ...Array.from({ length: last - 26 }, (_, i) => 27 + i)])
    // Feb non-leap ends on 28 (27, 28), leap on 29 (27, 28, 29), the rest on 30 / 31.
    expect(passing.at(-1)).toBe(last)
  })

  it('every passing day holds the whole story inside the cut-off and its filings; the last failing day does not', () => {
    for (const [y, m] of [[2026, 10], [2026, 2], [2028, 2], [2027, 1], [2026, 4]]) {
      for (let d = 1; d <= lastOf(y, m); d++) {
        const today = day(y, m, d)
        const edge = addDays(today, -STORY_LOOKBACK)
        const inFilings = darHistoryDays(today).includes(edge) && cutoffOf(today).start <= edge
        expect(captureDayProblem(today) === null, today).toBe(inFilings)
        if (captureDayProblem(today) === null) {
          const story = storyFor(today)
          for (const storyDay of [story.cellListDay, story.bunchDay, story.farDay, addDays(today, -INSPECTIONS_DAYS.showcase)]) {
            expect(darHistoryDays(today), `${today} story day ${storyDay}`).toContain(storyDay)
          }
        }
      }
    }
  })

  it('assertCaptureDay explains the date, why, and which days work', () => {
    expect(() => assertCaptureDay('2026-10-05')).toThrow(/^\[guides\] 2026-10-05 is too early in its payroll cut-off \(2026-10-01 to 2026-10-15\)/)
    expect(() => assertCaptureDay('2026-10-05')).toThrow(/first day of this cut-off that works is 2026-10-12\. In any month the 12th–15th and 27th–end of month work/)
    expect(() => assertCaptureDay('2026-10-20')).toThrow(/first day of this cut-off that works is 2026-10-27/)
  })

  it('says so when no day of a cut-off can work (a lookback longer than the cut-off)', () => {
    expect(captureDayProblem('2026-10-10', 15)).toMatch(/No day of this cut-off works/)
    expect(captureDayProblem('2026-10-14', 14)).toMatch(/first day of this cut-off that works is 2026-10-15/)
    expect(captureDayProblem('2026-10-15', 14)).toBeNull()
  })
})

// An off day only matters to a run that includes a story (date-dependent) section: a run of `nav` alone
// shows no example day and must work any day of the cut-off.
describe('assertCaptureDay with sections', () => {
  const offDay = '2026-10-05'

  it('lists the story sections of each script', () => {
    expect(STORY_SEED_SECTIONS).toEqual(['dar', 'inspections', 'dmc'])
    expect(STORY_CAPTURE_SECTIONS).toEqual(['dar', 'dmc', 'inspections-admin'])
  })

  it('needsStoryDay: true when any selected section is a story section', () => {
    expect(needsStoryDay(['nav'], STORY_CAPTURE_SECTIONS)).toBe(false)
    expect(needsStoryDay(['nav', 'home', 'roster'], STORY_CAPTURE_SECTIONS)).toBe(false)
    expect(needsStoryDay(['nav', 'dmc'], STORY_CAPTURE_SECTIONS)).toBe(true)
    expect(needsStoryDay(['inspections-admin'], STORY_CAPTURE_SECTIONS)).toBe(true)
    expect(needsStoryDay([], STORY_CAPTURE_SECTIONS)).toBe(false)
  })

  it('lets a run of non-story sections capture on an off day', () => {
    expect(captureDayProblem(offDay)).toEqual(expect.any(String))
    expect(() => assertCaptureDay(offDay, ['nav'], STORY_CAPTURE_SECTIONS)).not.toThrow()
    expect(() => assertCaptureDay(offDay, ['base', 'roster', 'requests'], STORY_SEED_SECTIONS)).not.toThrow()
  })

  it('still refuses an off day when any selected section is a story section', () => {
    expect(() => assertCaptureDay(offDay, ['nav', 'dar'], STORY_CAPTURE_SECTIONS)).toThrow(/too early in its payroll cut-off/)
    expect(() => assertCaptureDay(offDay, ['base', 'dmc'], STORY_SEED_SECTIONS)).toThrow(/too early in its payroll cut-off/)
  })

  it('stays strict when no sections are given (the old behaviour)', () => {
    expect(() => assertCaptureDay(offDay)).toThrow(/too early/)
  })

  it('accepts a story run on a good day', () => {
    expect(() => assertCaptureDay('2026-10-14', ['dar', 'dmc'], STORY_CAPTURE_SECTIONS)).not.toThrow()
  })

  it('the lists cover every module that reads the story offsets (a new story module must be listed)', () => {
    const story = /\b(INSPECTIONS_DAYS|INSPECTIONS_FILED|DMC_DAYS|DAR_DAYS|STORY_LOOKBACK|storyFor|darHistoryDays)\b/
    const readers = (dir: string) => fs.readdirSync(path.join(guidesDir, dir))
      .filter((f) => f.endsWith('.mjs') && story.test(fs.readFileSync(path.join(guidesDir, dir, f), 'utf8')))
      .map((f) => f.replace(/\.mjs$/, ''))
    for (const name of readers('world')) expect(STORY_SEED_SECTIONS, `world/${name}`).toContain(name)
    for (const name of readers('capture')) expect(STORY_CAPTURE_SECTIONS, `capture/${name}`).toContain(name)
    for (const name of STORY_SEED_SECTIONS) expect(fs.existsSync(path.join(guidesDir, 'world', `${name}.mjs`)), name).toBe(true)
    for (const name of STORY_CAPTURE_SECTIONS) expect(fs.existsSync(path.join(guidesDir, 'capture', `${name}.mjs`)), name).toBe(true)
  })
})
