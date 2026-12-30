import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FINAL_REQUIRED_BEYOND_12,
  FINAL_REQUIRED_COMMON,
  FINAL_REQUIRED_UNMANNED,
  MAX_BEYOND_12_SPAN_HOURS,
  MAX_UNMANNED_SPAN_DAYS,
  RECALL_FIELDS,
  inconsistentFields,
  missingAtAnyStage,
  missingFinal,
  problemsAtInitial,
} from '../validate'
import type { Beyond12Report } from '../types'

const migration = (file: string) => join(__dirname, '..', '..', '..', 'supabase', 'migrations', file)
const MIGRATION = migration('20261205100100_beyond_12_supervisor_rpcs.sql')
/** The newest definition of beyond12__missing_final: point this at any later migration that restates it. */
const MISSING_FINAL_MIGRATION = migration('20270317110000_beyond_12_final_without_recall.sql')

/** The text of one `CREATE OR REPLACE FUNCTION public.<name>` ... `$fn$;` body. */
function functionBody(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `${name} is in the migration`).toBeGreaterThan(-1)
  const open = sql.indexOf('$fn$', start)
  const close = sql.indexOf('$fn$', open + 4)
  return sql.slice(open, close)
}

const appended = (s: string) => [...s.matchAll(/array_append\(v, '([a-z_]+)'\)/g)].map((m) => m[1])

const BLANK: Beyond12Report = {
  report_type: 'beyond_12_hours',
  stage: 'final',
  guard_id: null,
  guard_name: null,
  detachment_name: null,
  incident_date: '',
  shift: null,
  post_assigned: null,
  reason: null,
  regular_end_at: null,
  time_out_at: null,
  recalled_guard_id: null,
  recalled_guard_name: null,
  recalled_at: null,
  recalled_time_in_at: null,
  recalled_duty_end_at: null,
  unmanned_from_at: null,
  hazard_pay: null,
  reported_by_name: null,
  no_guard_recalled: false,
}

// Night-shift guide example, PHT: regular end 0700H 11-15 = 2026-11-14T23:00Z.
const FULL_B12: Beyond12Report = {
  ...BLANK,
  guard_id: 'g1',
  incident_date: '2026-11-14',
  shift: 'night',
  post_assigned: 'Post 1',
  regular_end_at: '2026-11-14T23:00:00Z',
  time_out_at: '2026-11-14T23:34:00Z',
  recalled_guard_id: 'g2',
  recalled_at: '2026-11-14T23:16:00Z',
  recalled_time_in_at: '2026-11-14T23:34:00Z',
  recalled_duty_end_at: '2026-11-15T11:00:00Z',
  hazard_pay: true,
}
const FULL_UNMANNED: Beyond12Report = {
  ...BLANK,
  report_type: 'unmanned_post',
  guard_id: 'g1',
  incident_date: '2026-11-14',
  post_assigned: 'Gate 2',
  reason: 'AWOL',
  unmanned_from_at: '2026-11-14T15:00:00Z', // 2300H 11-14
}

/** The SQL test for "the reason holds a character JavaScript's trim() keeps": both report types must use it. */
const REASON_HAS_TEXT = String.raw`coalesce(r.reason ~ '[^ \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', false)`

describe('parity with beyond12__missing_final in the migration', () => {
  const sql = readFileSync(MIGRATION, 'utf8')
  const body = functionBody(readFileSync(MISSING_FINAL_MIGRATION, 'utf8'), 'beyond12__missing_final')
  const [common, rest] = body.split("IF r.report_type = 'beyond_12_hours' THEN")
  const [b12, unmanned] = rest.split(/\n  ELSE\n/)

  it('finds the three groups (anti-blindness)', () => {
    expect(appended(common).length).toBeGreaterThan(0)
    expect(appended(b12).length).toBeGreaterThan(0)
    expect(appended(unmanned).length).toBeGreaterThan(0)
  })

  it('required-at-Final fields equal the SQL lists', () => {
    expect([...FINAL_REQUIRED_COMMON].sort()).toEqual(appended(common).sort())
    expect([...FINAL_REQUIRED_BEYOND_12].sort()).toEqual(appended(b12).sort())
    expect([...FINAL_REQUIRED_UNMANNED].sort()).toEqual(appended(unmanned).sort())
  })

  it('the SQL exemption tests exactly RECALL_FIELDS and the reason, and waives only those fields', () => {
    const [, condition, waived] = b12.match(/IF NOT \(([\s\S]*?)\) THEN\n([\s\S]*?)\n    END IF;/)!
    expect([...condition.matchAll(/r\.([a-z_]+) IS NULL/g)].map((m) => m[1])).toEqual([...RECALL_FIELDS])
    expect(condition).toContain(`AND ${REASON_HAS_TEXT}`)
    expect(appended(waived)).toEqual([...RECALL_FIELDS])
  })

  // Failure: the Unmanned Post branch alone goes back to btrim(), so a reason of only non-breaking spaces is accepted at Final.
  it('an Unmanned Post reason of only invisible characters is missing in the SQL and in the form', () => {
    expect(unmanned).toContain(`IF NOT ${REASON_HAS_TEXT} THEN v := array_append(v, 'reason'); END IF;`)
    expect(missingFinal({ ...FULL_UNMANNED, reason: '\u00a0\u2003\ufeff' })).toEqual(['reason'])
  })

  it('the span caps equal the SQL caps', () => {
    const inconsistent = functionBody(sql, 'beyond12__inconsistent')
    expect(inconsistent).toContain(`c_span constant interval := interval '${MAX_BEYOND_12_SPAN_HOURS} hours'`)
    expect(inconsistent).toContain(`interval '${MAX_UNMANNED_SPAN_DAYS} days'`)
  })

  it('every field the SQL can name is a field of the report type', () => {
    const named = new Set([...appended(common), ...appended(b12), ...appended(unmanned), ...appended(functionBody(sql, 'beyond12__inconsistent'))])
    for (const f of named) expect(Object.keys(BLANK), f).toContain(f)
  })
})

describe('missingFinal', () => {
  it('a complete Beyond 12 report has nothing missing; a complete Unmanned report too', () => {
    expect(missingFinal(FULL_B12)).toEqual([])
    expect(missingFinal(FULL_UNMANNED)).toEqual([])
  })

  it('an empty Beyond 12 report names every required field, sorted like the database', () => {
    const want = [...FINAL_REQUIRED_COMMON, ...FINAL_REQUIRED_BEYOND_12].sort()
    expect(missingFinal(BLANK)).toEqual(want)
    expect(missingFinal(BLANK)).toEqual([...missingFinal(BLANK)].sort())
  })

  it('an empty Unmanned report names its own list (the covering pair only counts together)', () => {
    const want = [...FINAL_REQUIRED_COMMON, 'reason', 'unmanned_from_at'].sort()
    expect(missingFinal({ ...BLANK, report_type: 'unmanned_post' })).toEqual(want)
  })

  it('blank or whitespace text counts as missing', () => {
    expect(missingFinal({ ...FULL_B12, post_assigned: '   ' })).toEqual(['post_assigned'])
    expect(missingFinal({ ...FULL_UNMANNED, reason: '' })).toEqual(['reason'])
  })

  it('Unmanned: a covering guard without a time, or a time without a guard, is incomplete', () => {
    expect(missingFinal({ ...FULL_UNMANNED, recalled_guard_id: 'g2' })).toEqual(['recalled_time_in_at'])
    expect(missingFinal({ ...FULL_UNMANNED, recalled_time_in_at: '2026-11-14T17:30:00Z' })).toEqual(['recalled_guard_id'])
    expect(missingFinal({ ...FULL_UNMANNED, recalled_guard_id: 'g2', recalled_time_in_at: '2026-11-14T17:30:00Z' })).toEqual([])
  })

  it('also names inconsistent fields, once, in the same sorted order', () => {
    const r = { ...FULL_B12, post_assigned: null, time_out_at: '2026-11-14T22:00:00Z' }
    expect(missingFinal(r)).toEqual(['post_assigned', 'time_out_at'])
  })
})

describe('missingFinal with no replacement guard called (#524)', () => {
  const NO_RECALL: Beyond12Report = {
    ...FULL_B12, recalled_guard_id: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null,
    reason: 'Client asked the guard to stay',
  }

  it('nothing recalled and a reason: can be Final', () => {
    expect(missingFinal(NO_RECALL)).toEqual([])
  })

  it('nothing recalled and a blank reason: the four recalled fields are missing, as in the database', () => {
    expect(missingFinal({ ...NO_RECALL, reason: '  ' })).toEqual([...RECALL_FIELDS].sort())
  })

  it('one recalled field filled: the other three are required even with a reason', () => {
    expect(missingFinal({ ...NO_RECALL, recalled_at: FULL_B12.recalled_at })).toEqual(['recalled_duty_end_at', 'recalled_guard_id', 'recalled_time_in_at'])
  })

  it('waives nothing else', () => {
    expect(missingFinal({ ...NO_RECALL, hazard_pay: null, time_out_at: null })).toEqual(['hazard_pay', 'time_out_at'])
  })
})

describe('inconsistentFields (any stage)', () => {
  it('the guide example is consistent', () => {
    expect(inconsistentFields(FULL_B12)).toEqual([])
  })

  it('names the later field when a time runs backwards', () => {
    expect(inconsistentFields({ ...FULL_B12, time_out_at: '2026-11-14T22:59:00Z' })).toEqual(['time_out_at'])
    expect(inconsistentFields({ ...FULL_B12, recalled_time_in_at: '2026-11-14T23:15:00Z' })).toEqual(['recalled_time_in_at'])
    expect(inconsistentFields({ ...FULL_B12, recalled_duty_end_at: '2026-11-14T23:34:00Z' })).toEqual(['recalled_duty_end_at'])
  })

  it('recall before the regular end is fine (within 36 h)', () => {
    expect(inconsistentFields({ ...FULL_B12, recalled_at: '2026-11-14T22:50:00Z', recalled_time_in_at: '2026-11-14T23:34:00Z' })).toEqual([])
  })

  it('the 36 h cap: 36 h passes, 37 h fails', () => {
    const out36 = new Date(Date.parse(FULL_B12.regular_end_at!) + 36 * 3600_000).toISOString()
    const out37 = new Date(Date.parse(FULL_B12.regular_end_at!) + 37 * 3600_000).toISOString()
    expect(inconsistentFields({ ...FULL_B12, time_out_at: out36 })).toEqual([])
    expect(inconsistentFields({ ...FULL_B12, time_out_at: out37 })).toEqual(['time_out_at'])
  })

  it('the anchor date must be the incident date or the next day', () => {
    expect(inconsistentFields({ ...FULL_B12, incident_date: '2026-11-13' })).toContain('regular_end_at')
    expect(inconsistentFields({ ...FULL_B12, incident_date: '2026-11-16' })).toContain('regular_end_at')
    expect(inconsistentFields({ ...FULL_B12, incident_date: '2026-11-14' })).not.toContain('regular_end_at')
    expect(inconsistentFields({ ...FULL_B12, incident_date: '2026-11-15' })).not.toContain('regular_end_at')
  })

  it('the recalled guard cannot be the extending guard; the shift must be day or night', () => {
    expect(inconsistentFields({ ...FULL_B12, recalled_guard_id: 'g1' })).toEqual(['recalled_guard_id'])
    expect(inconsistentFields({ ...FULL_B12, shift: 'evening' as never })).toEqual(['shift'])
  })

  it('Unmanned: 26 h covered later is accepted, 40 h accepted, 8 days refused (7 day cap)', () => {
    const from = Date.parse(FULL_UNMANNED.unmanned_from_at!)
    const at = (h: number) => new Date(from + h * 3600_000).toISOString()
    expect(inconsistentFields({ ...FULL_UNMANNED, recalled_guard_id: 'g2', recalled_time_in_at: at(26) })).toEqual([])
    expect(inconsistentFields({ ...FULL_UNMANNED, recalled_guard_id: 'g2', recalled_time_in_at: at(40) })).toEqual([])
    expect(inconsistentFields({ ...FULL_UNMANNED, recalled_guard_id: 'g2', recalled_time_in_at: at(8 * 24) })).toEqual(['recalled_time_in_at'])
    expect(inconsistentFields({ ...FULL_UNMANNED, recalled_guard_id: 'g2', recalled_time_in_at: at(-1) })).toEqual(['recalled_time_in_at'])
  })
})

describe('what an Initial needs (R1-B4)', () => {
  it('the guard and the incident date are required at every stage, like beyond12_file / beyond12_update', () => {
    expect(missingAtAnyStage({ ...BLANK, stage: 'initial' })).toEqual(['guard_id', 'incident_date'])
    expect(missingAtAnyStage({ ...BLANK, stage: 'initial', guard_id: 'g1' })).toEqual(['incident_date'])
    expect(missingAtAnyStage({ ...BLANK, stage: 'initial', incident_date: '2026-11-14' })).toEqual(['guard_id'])
    expect(missingAtAnyStage({ ...BLANK, stage: 'initial', guard_id: 'g1', incident_date: '2026-11-14' })).toEqual([])
  })

  it('an Initial with only those two is fine; the other Final fields stay optional', () => {
    expect(problemsAtInitial({ ...BLANK, stage: 'initial', guard_id: 'g1', incident_date: '2026-11-14' })).toEqual([])
  })

  it('adds the inconsistent values, each field once, sorted', () => {
    const r: Beyond12Report = { ...BLANK, stage: 'initial', guard_id: 'g1', recalled_guard_id: 'g1', shift: 'dusk' as never }
    expect(problemsAtInitial(r)).toEqual(['incident_date', 'recalled_guard_id', 'shift'])
  })

  it('the database refuses a missing guard / date at any stage (the migration still says so)', () => {
    const sql = readFileSync(MIGRATION, 'utf8')
    expect(sql).toMatch(/IF r\.guard_id IS NULL THEN v_bad := array_append\(v_bad, 'guard_id'\)/)
    expect(sql).toMatch(/IF r\.incident_date IS NULL THEN v_bad := array_append\(v_bad, 'incident_date'\)/)
  })
})
