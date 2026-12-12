// Node oracle for formatPhtDateTime (spec §1/§2). The frozen fixture holds what the LEGACY
// one-call toLocaleString printed in Node; the helper must reproduce it byte-for-byte.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { formatPhtDateTime, parsePhtInstant, PHT_DATETIME_PRESETS, type PhtDateTimePreset } from '../pht-datetime'
import { LEGACY_SHAPES, INSTANTS, buildFixture, decodeInput, legacyFormat } from '../../../scripts/lib/pht-datetime-cases.mjs'

type Case = { id: string; preset: PhtDateTimePreset; opts: Record<string, unknown> | null; input: { kind: string; value: unknown }; expected: string; tzSubset: boolean }
const FIXTURE_PATH = fileURLToPath(new URL('./pht-datetime.fixtures.json', import.meta.url))
const HELPER_PATH = fileURLToPath(new URL('../pht-datetime.ts', import.meta.url))
const PROBE_PATH = fileURLToPath(new URL('../../../scripts/lib/pht-datetime-tz-probe.mjs', import.meta.url))
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { presets: string[]; cases: Case[] }

const run = (c: Case) =>
  c.opts === null
    ? formatPhtDateTime(decodeInput(c.input), c.preset)
    : formatPhtDateTime(decodeInput(c.input), c.preset, c.opts as { hour12?: boolean; timeZone?: 'Asia/Manila' | 'UTC' })

afterEach(() => vi.restoreAllMocks())

describe('formatPhtDateTime — frozen fixtures (legacy one-call output)', () => {
  it('prints every fixture case byte-for-byte', () => {
    expect(fixture.cases.length).toBe(1053)
    const bad = fixture.cases.filter((c) => run(c) !== c.expected).map((c) => `${c.id}: got ${JSON.stringify(run(c))} want ${JSON.stringify(c.expected)}`)
    expect(bad).toEqual([])
  })

  it('the frozen fixture still equals the legacy output of THIS Node (ICU drift tripwire)', () => {
    expect(buildFixture().cases).toEqual(fixture.cases)
  })

  it('fixture presets === PHT_DATETIME_PRESETS keys === LEGACY_SHAPES keys', () => {
    const keys = Object.keys(PHT_DATETIME_PRESETS).sort()
    expect(keys).toEqual([...fixture.presets].sort())
    expect(keys).toEqual(Object.keys(LEGACY_SHAPES).sort())
  })
})

describe('formatPhtDateTime — every legacy shape a preset replaces', () => {
  it('matches each alternative legacy shape (e.g. dateStyle medium ≡ field form)', () => {
    const bad: string[] = []
    for (const [preset, shapes] of Object.entries(LEGACY_SHAPES) as [PhtDateTimePreset, object[]][]) {
      for (const shape of shapes) for (const inst of INSTANTS) for (const hour12 of [true, false, undefined]) for (const timeZone of ['Asia/Manila', 'UTC'] as const) {
        const opts = hour12 === undefined ? { timeZone } : { hour12, timeZone }
        const input = { kind: 'string', value: inst.iso }
        const want = legacyFormat(input, shape, opts)
        const got = formatPhtDateTime(inst.iso, preset, opts)
        if (got !== want) bad.push(`${preset} ${JSON.stringify(shape)} ${inst.label} ${JSON.stringify(opts)}: ${got} ≠ ${want}`)
      }
    }
    expect(bad).toEqual([])
  })
})

describe('formatPhtDateTime — behaviour', () => {
  it('joins with " at " only for long and weekdayLong', () => {
    const joiners = Object.fromEntries(Object.entries(PHT_DATETIME_PRESETS).map(([k, v]) => [k, v.joiner]))
    expect(joiners).toEqual({
      medium: ', ', mediumSeconds: ', ', mediumZone: ', ', monthDay: ', ', weekdayMedium: ', ',
      short: ', ', long: ' at ', weekdayLong: ' at ', numeric: ', ',
    })
  })

  it('returns "Invalid Date" once for an invalid value (not "Invalid Date, Invalid Date")', () => {
    expect(formatPhtDateTime('x', 'medium')).toBe('Invalid Date')
    expect(formatPhtDateTime(Number.NaN, 'long')).toBe('Invalid Date')
    expect(formatPhtDateTime(new Date('nope'), 'numeric')).toBe('Invalid Date')
    expect(formatPhtDateTime('', 'short')).toBe('—')
  })

  it('defaults: no opts ≡ {} ≡ { hour12: true, timeZone: "Asia/Manila" }', () => {
    const iso = '2026-10-04T12:05:09Z'
    const want = formatPhtDateTime(iso, 'medium', { hour12: true, timeZone: 'Asia/Manila' })
    expect(formatPhtDateTime(iso, 'medium')).toBe(want)
    expect(formatPhtDateTime(iso, 'medium', {})).toBe(want)
    expect(formatPhtDateTime(iso, 'medium', { hour12: undefined })).toBe(want)
    expect(formatPhtDateTime(iso, 'medium', { timeZone: undefined })).toBe(want)
    expect(want).toBe('Oct 4, 2026, 8:05 PM')
  })

  it('accepts Date, epoch number, …Z string and …+08:00 string alike', () => {
    const ms = Date.parse('2026-10-04T12:05:09Z')
    for (const v of [new Date(ms), ms, '2026-10-04T12:05:09Z', '2026-10-04T20:05:09+08:00']) {
      expect(formatPhtDateTime(v, 'mediumSeconds')).toBe('Oct 4, 2026, 8:05:09 PM')
    }
  })

  // The mocks use \u escapes on purpose: raw U+202F / U+00A0 are invisible in an editor.
  const NNBSP = '\u202f'
  const NBSP = '\u00a0'
  const mockHalves = (date: string, time: string) => {
    vi.spyOn(Date.prototype, 'toLocaleDateString').mockReturnValue(date)
    vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue(time)
  }
  it('normalises NNBSP / NBSP in the TIME half to a plain space', () => {
    for (const odd of [NNBSP, NBSP]) {
      mockHalves('Oct 4, 2026', `8:05${odd}PM`)
      expect(formatPhtDateTime('2026-10-04T12:05:09Z', 'medium')).toBe('Oct 4, 2026, 8:05 PM')
    }
  })
  it('normalises NNBSP / NBSP in the DATE half to a plain space (identical to the plain-space output)', () => {
    const plain = formatPhtDateTime('2026-10-04T12:05:09Z', 'medium')
    for (const odd of [NNBSP, NBSP]) {
      mockHalves(`Oct${odd}4,${odd}2026`, '8:05 PM')
      const out = formatPhtDateTime('2026-10-04T12:05:09Z', 'medium')
      expect(out).toBe('Oct 4, 2026, 8:05 PM')
      expect(out).toBe(plain)
      expect(out).not.toMatch(/[\u202f\u00a0]/)
    }
  })
  it('normalises both halves at once, and keeps the " at " joiner of the long presets', () => {
    mockHalves(`October${NBSP}4,${NNBSP}2026`, `8:05${NNBSP}PM`)
    expect(formatPhtDateTime('2026-10-04T12:05:09Z', 'long')).toBe('October 4, 2026 at 8:05 PM')
  })

  it('UTC pin on a fake-UTC value (OtherActivityForm / AdminDashboard shape)', () => {
    expect(formatPhtDateTime(new Date('2026-10-04T23:59:59Z'), 'mediumSeconds', { hour12: false, timeZone: 'UTC' })).toBe('Oct 4, 2026, 23:59:59')
    expect(formatPhtDateTime(new Date('2026-10-04T20:05:00Z'), 'weekdayMedium', { timeZone: 'UTC' })).toBe('Sun, Oct 4, 2026, 8:05 PM')
  })

  it('the one Intl.DateTimeFormat site (DeviationActionMenu) now renders "Invalid Date" instead of throwing', () => {
    expect(() => new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date('x'))).toThrow(RangeError)
    expect(formatPhtDateTime(new Date('x'), 'medium', { hour12: false })).toBe('Invalid Date')
  })
})

describe('pht-datetime.ts — zero imports (the parity script loads it standalone)', () => {
  it('has no import, export-from, require() or import()', () => {
    const sf = ts.createSourceFile(HELPER_PATH, readFileSync(HELPER_PATH, 'utf8'), ts.ScriptTarget.Latest, true)
    const found: string[] = []
    const visit = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n)) found.push(n.getText(sf))
      if (ts.isExportDeclaration(n) && n.moduleSpecifier) found.push(n.getText(sf))
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) found.push(n.getText(sf))
      ts.forEachChild(n, visit)
    }
    visit(sf)
    expect(found).toEqual([])
  })
})

describe('formatPhtDateTime — host time zone does not matter', () => {
  for (const TZ of ['UTC', 'Asia/Manila', 'America/Los_Angeles']) {
    it(`TZ=${TZ}: the tzSubset cases equal the fixture`, () => {
      const r = spawnSync(process.execPath, [PROBE_PATH], { env: { ...process.env, TZ }, encoding: 'utf8' })
      expect(r.status, r.stderr).toBe(0)
      const out = JSON.parse(r.stdout) as { zone: string; results: { id: string; out: string }[] }
      expect(out.zone).toBe(TZ)
      const want = new Map(fixture.cases.map((c) => [c.id, c.expected]))
      expect(out.results.length).toBe(fixture.cases.filter((c) => c.tzSubset).length)
      expect(out.results.filter((r) => r.out !== want.get(r.id))).toEqual([])
    })
  }
})

describe('formatPhtDateTime — fallback (PR B)', () => {
  it('null / undefined / "" print the fallback, default "—"', () => {
    expect(formatPhtDateTime(null, 'medium')).toBe('—')
    expect(formatPhtDateTime(undefined, 'medium')).toBe('—')
    expect(formatPhtDateTime('', 'medium')).toBe('—')
    expect(formatPhtDateTime(null, 'medium', { fallback: '' })).toBe('')
    expect(formatPhtDateTime(undefined, 'long', { fallback: 'n/a', hour12: false })).toBe('n/a')
  })
  it('epoch 0 is an instant, not empty; an invalid value is still "Invalid Date"', () => {
    expect(formatPhtDateTime(0, 'medium')).toBe('Jan 1, 1970, 8:00 AM')
    expect(formatPhtDateTime('x', 'medium', { fallback: '' })).toBe('Invalid Date')
    expect(formatPhtDateTime(Number.NaN, 'medium')).toBe('Invalid Date')
  })
})

// V8 rolls a non-existent calendar day over (2026-02-30 → March 2); JavaScriptCore (every iPhone) returns
// Invalid Date → the server and an iPhone would print different text. parsePhtInstant makes it Invalid everywhere.
describe('parsePhtInstant — engine-stable instant parsing', () => {
  const OVERFLOW = ['2026-02-30', '2026-02-29', '2025-02-29', '2026-04-31', '2026-06-31', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-00-10', '2026-01-32', '2026-01-00']
  it('a non-existent calendar day is Invalid Date, whatever follows the date', () => {
    for (const s of OVERFLOW) expect(Number.isNaN(parsePhtInstant(s).getTime()), s).toBe(true)
  })
  it('real days (incl. leap day) and every real shape parse exactly as new Date(value) does', () => {
    for (const s of ['2024-02-29', '2024-02-29T12:00:00Z', '2026-12-31', '2026-10-04T12:05:09.123456+00:00', '2026-10-04 12:05:09+00', '2026-10-04T20:05:09+08:00', '2026-10-04T12:05:09Z', '1970-01-01T00:00:00Z', 'not-a-date', '', '10/04/2026']) {
      expect(Object.is(parsePhtInstant(s).getTime(), new Date(s).getTime()), s).toBe(true)
    }
    expect(parsePhtInstant('2024-02-29').getTime()).toBe(Date.UTC(2024, 1, 29))
  })
  it('a Date and a number pass through as today', () => {
    const d = new Date(1234567890123)
    expect(parsePhtInstant(d).getTime()).toBe(1234567890123)
    expect(parsePhtInstant(0).getTime()).toBe(0)
    expect(Number.isNaN(parsePhtInstant(Number.NaN).getTime())).toBe(true)
  })
  it('formatPhtDateTime prints "Invalid Date" for an overflow string, every preset, and is unchanged for real instants', () => {
    for (const s of OVERFLOW) for (const p of Object.keys(PHT_DATETIME_PRESETS)) expect(formatPhtDateTime(s, p as PhtDateTimePreset), `${s} ${p}`).toBe('Invalid Date')
    expect(formatPhtDateTime('2026-10-04T12:05:09Z', 'medium')).toBe('Oct 4, 2026, 8:05 PM')
  })
})
