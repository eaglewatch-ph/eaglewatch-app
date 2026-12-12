// Cross-engine parity for the three PHT date/time helpers (formatDatePHT, formatTimestampDatePHT,
// formatPhtTimeIso): the case list, the bundled loader and the runner's negative controls. Engines are
// faked in Node — a broken run must produce a problem (-> exit 1), never a vacuous pass.
// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { compareDateTimeRun, runDateTimeParity, runDateTimeCasesInRealm } from '../lib/datetime-parity.mjs'
import { buildDateTimeCases, dateTimeClassicScript, loadDateTimeHelpersInNode, DATE_TIME_GLOBAL, DATE_TIME_EXPORTS, OVERFLOW_YMDS, EXTRA_INSTANTS, OVERFLOW_INSTANTS, MONTH_YMDS, MONTH_INSTANTS } from '../lib/load-pht-date-time.mjs'
import { formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'

const fixture = JSON.parse(readFileSync(new URL('../../lib/datetime/__tests__/pht-datetime.fixtures.json', import.meta.url), 'utf8'))
type Case = { id: string; fn: string; args: unknown[]; expected?: string }
const cases: Case[] = buildDateTimeCases(fixture)
const G = globalThis as Record<string, unknown>
const installed = new Set<string>()
afterEach(() => { for (const n of installed) delete G[n]; installed.clear() })
const install = (name: string) => { installed.add(name); new Function(dateTimeClassicScript(name))() }
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const goodRun = (name = '__phtDateOnlyTest') => { install(name); return runDateTimeCasesInRealm([cases, name]) }
const reference = () => new Map(goodRun().results.map((r: { id: string; out: string }) => [r.id, r.out]))

describe('buildDateTimeCases', () => {
  it('covers every helper and every option arm (a dropped arm fails here)', () => {
    const has = (fn: string, f: (a: unknown[]) => boolean) => cases.some((c) => c.fn === fn && f(c.args))
    expect(has('formatTimestampDatePHT', (a) => a.length === 1)).toBe(true)
    expect(has('formatTimestampDatePHT', (a) => (a[1] as { month?: string })?.month === 'short')).toBe(true)
    expect(has('formatTimestampDatePHT', (a) => (a[1] as { month?: string })?.month === 'long')).toBe(true)
    expect(has('formatPhtTimeIso', (a) => a.length === 1)).toBe(true)
    expect(has('formatPhtTimeIso', (a) => a[1] === true)).toBe(true)
    expect(has('formatPhtTimeIso', (a) => a[1] === false)).toBe(true)
    expect(has('formatDatePHT', (a) => a.length === 1)).toBe(true)
    expect(has('formatDatePHT', (a) => a[0] === '2024-02-29')).toBe(true)
  })
  it('covers all 12 PHT months in both the formatDatePHT arm and the formatTimestampDatePHT arm (month absent / short / long)', () => {
    expect(MONTH_YMDS).toHaveLength(12)
    expect(MONTH_INSTANTS).toHaveLength(12)
    for (let m = 1; m <= 12; m++) {
      const mm = String(m).padStart(2, '0')
      expect(cases.some((c) => c.fn === 'formatDatePHT' && typeof c.args[0] === 'string' && c.args[0].slice(5, 7) === mm && /^\d{4}-\d\d-\d\d$/.test(c.args[0])), 'ymd month ' + mm).toBe(true)
      for (const opt of [undefined, 'short', 'long']) {
        expect(cases.some((c) => c.fn === 'formatTimestampDatePHT' && c.args[0] === `2026-${mm}-15T04:00:00Z` && (c.args[1] as { month?: string } | undefined)?.month === opt), `ts month ${mm} ${opt ?? '-'}`).toBe(true)
      }
    }
  })
  it('runs every fixture instant through every instant arm, with unique ids', () => {
    const n = fixture.instants.length + EXTRA_INSTANTS.length
    expect(cases.filter((c) => c.fn === 'formatTimestampDatePHT').length).toBe(n * 3)
    expect(cases.filter((c) => c.fn === 'formatPhtTimeIso').length).toBe(n * 3)
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length)
  })
  it('also pins formatPhtDateTime on overflow strings (the shared preset path) and fails loudly if an anchored fixture instant is dropped', () => {
    for (const i of OVERFLOW_INSTANTS) for (const preset of ['medium', 'weekdayLong', 'numeric']) expect(cases.some((c) => c.fn === 'formatPhtDateTime' && c.args[0] === i && c.args[1] === preset), i + preset).toBe(true)
    expect(cases.filter((c) => c.fn === 'formatPhtDateTime').every((c) => c.expected === 'Invalid Date')).toBe(true)
    const dropped = { ...fixture, instants: fixture.instants.slice(1) }
    expect(() => buildDateTimeCases(dropped)).toThrow(/anchor/)
  })
  it('pins engine-equality for non-existent calendar days (ymd and instant lists) and for real string shapes', () => {
    for (const y of OVERFLOW_YMDS) expect(cases.some((c) => c.fn === 'formatDatePHT' && c.args[0] === y), y).toBe(true)
    for (const i of EXTRA_INSTANTS) for (const fn of ['formatTimestampDatePHT', 'formatPhtTimeIso']) expect(cases.some((c) => c.fn === fn && c.args[0] === i), i + fn).toBe(true)
    expect(cases.filter((c) => c.expected === 'Invalid Date').length).toBeGreaterThanOrEqual(4)
  })
  it('includes a PHT midnight and a PHT noon instant for the time helper', () => {
    const t = (iso: string) => cases.some((c) => c.fn === 'formatPhtTimeIso' && c.args[0] === iso && c.args[1] === false)
    expect(t('2026-10-03T16:00:00Z')).toBe(true)
    expect(t('2026-10-04T04:00:00Z')).toBe(true)
  })
  it('freezes anchor literals so Node itself is not the only oracle', () => {
    expect(cases.filter((c) => typeof c.expected === 'string').length).toBeGreaterThanOrEqual(6)
  })
})

describe('the bundled helpers', () => {
  it('the in-page readiness list (inlined in runDateTimeCasesInRealm) is exactly the bundle export list, and every case fn is in it', () => {
    const src = runDateTimeCasesInRealm.toString()
    const inlined = /\[((?:\s*'[A-Za-z]+',?)+)\s*\]\.some/.exec(src)
    expect(inlined, 'inlined list not found').not.toBeNull()
    expect(inlined![1].match(/[A-Za-z]+/g)).toEqual(DATE_TIME_EXPORTS)
    for (const c of cases) expect(DATE_TIME_EXPORTS, c.id).toContain(c.fn)
  })
  it('Node bundle prints exactly what the source helpers print', () => {
    const h = loadDateTimeHelpersInNode()
    for (const iso of fixture.instants.map((i: { iso: string }) => i.iso)) {
      expect(h.formatTimestampDatePHT(iso)).toBe(formatTimestampDatePHT(iso))
      expect(h.formatTimestampDatePHT(iso, { month: 'short' })).toBe(formatTimestampDatePHT(iso, { month: 'short' }))
      expect(h.formatPhtTimeIso(iso, false)).toBe(formatPhtTimeIso(iso, false))
      expect(h.formatPhtTimeIso(iso)).toBe(formatPhtTimeIso(iso))
    }
    expect(h.formatDatePHT('2024-02-29')).toBe(formatDatePHT('2024-02-29'))
  })
  it('the classic script is a self-contained bundle (no require / import left)', () => {
    const s = dateTimeClassicScript()
    expect(s).not.toMatch(/\brequire\(/)
    expect(s).not.toMatch(/^\s*import\s/m)
    expect(s).toContain('formatPhtTimeIso')
  })
  it('every real case yields a string and matches its anchor literal', () => {
    const run = goodRun()
    expect(run.ready).toBe(true)
    expect(run.results.length).toBe(cases.length)
    expect(compareDateTimeRun('node', cases, run, ZONE, reference())).toEqual([])
  })
})

describe('compareDateTimeRun negative controls', () => {
  it('fewer results → problem', () => {
    const run = goodRun()
    const short = { ...run, results: run.results.slice(1) }
    expect(compareDateTimeRun('x', cases, short, ZONE, reference()).join('\n')).toMatch(/completed \d+ of \d+/)
  })
  it('non-string result → problem', () => {
    const run = goodRun()
    const bad = { ...run, results: run.results.map((r: object, i: number) => (i === 0 ? { id: cases[0].id, error: 'non-string result (number)' } : r)) }
    expect(compareDateTimeRun('x', cases, bad, ZONE, reference()).join('\n')).toMatch(/threw non-string/)
    const bad2 = { ...run, results: run.results.map((r: object, i: number) => (i === 0 ? { id: cases[0].id, out: 5 } : r)) }
    expect(compareDateTimeRun('x', cases, bad2, ZONE, reference()).length).toBeGreaterThan(0)
  })
  it('helper-load failure (ready:false) → problem', () => {
    expect(compareDateTimeRun('x', cases, { ready: false }, ZONE, reference()).join('\n')).toMatch(/not loaded/)
    expect(compareDateTimeRun('x', cases, undefined, ZONE, reference()).join('\n')).toMatch(/not loaded/)
    expect(runDateTimeCasesInRealm([cases, '__nope']).ready).toBe(false)
  })
  it('wrong or missing reported zone → problem', () => {
    const run = goodRun()
    expect(compareDateTimeRun('x', cases, { ...run, zone: 'Asia/Tokyo' }, ZONE, reference()).join('\n')).toMatch(/context zone did not apply/)
    expect(compareDateTimeRun('x', cases, { ...run, zone: undefined }, ZONE, reference()).join('\n')).toMatch(/no time zone/)
    expect(compareDateTimeRun('x', cases, run, undefined as unknown as string, reference()).join('\n')).toMatch(/no expected time zone/)
  })
  it('a differing string (e.g. a U+202F vs space) → problem, compared exactly', () => {
    const run = goodRun()
    const SPACE = /[ \u202f\u00a0]/ // the plain space the helpers print, plus the two odd spaces Intl may use
    const k0 = run.results.findIndex((r: { out: string }) => SPACE.test(r.out))
    const swap = (out: string) => out.replace(SPACE, out.includes('\u202f') ? ' ' : '\u202f')
    const mut = { ...run, results: run.results.map((r: { id: string; out: string }, k: number) => (k === k0 ? { ...r, out: swap(r.out) } : r)) }
    expect(compareDateTimeRun('x', cases, mut, ZONE, reference()).join('\n')).toMatch(/got/)
  })
  it('no results array → problem, not a TypeError', () => {
    expect(compareDateTimeRun('x', cases, { ready: true, zone: ZONE }, ZONE, reference()).join('\n')).toMatch(/no results/)
  })
})

describe('runDateTimeParity', () => {
  const engine = (label: string, role: 'reference' | 'subject', zone: string, run: (cs: unknown[]) => Promise<unknown>) => ({ label, role, zone, cases, run })
  it('passes when subject equals reference; exact counts', async () => {
    const r = await runDateTimeParity({ engines: [engine('node', 'reference', ZONE, async () => goodRun()), engine('wk', 'subject', ZONE, async () => goodRun())] })
    expect(r.problems).toEqual([])
    expect(r.counts).toEqual([{ label: 'node', completed: cases.length, expected: cases.length }, { label: 'wk', completed: cases.length, expected: cases.length }])
  })
  it('subject differing from the reference → problem', async () => {
    const mutate = async () => { const run = goodRun(); return { ...run, results: run.results.map((r: { id: string; out: string }, k: number) => (k === 4 ? { ...r, out: r.out + '!' } : r)) } }
    const r = await runDateTimeParity({ engines: [engine('node', 'reference', ZONE, async () => goodRun()), engine('wk', 'subject', ZONE, mutate)] })
    expect(cases[4].expected).toBeUndefined() // not a frozen anchor: only the reference comparison can catch it
    expect(r.problems.join('\n')).toMatch(/wk .*\(reference engine\)/)
  })
  it('a thrown engine, an empty case set, no reference and a non-array engine list are problems/throws', async () => {
    const boom = async () => { throw new Error('launch failed') }
    const r = await runDateTimeParity({ engines: [engine('node', 'reference', ZONE, async () => goodRun()), engine('wk', 'subject', ZONE, boom)] })
    expect(r.problems.join('\n')).toMatch(/wk: launch failed/)
    const empty = await runDateTimeParity({ engines: [engine('node', 'reference', ZONE, async () => goodRun()), { ...engine('wk', 'subject', ZONE, async () => goodRun()), cases: [] }] })
    expect(empty.problems.join('\n')).toMatch(/empty case set/)
    await expect(runDateTimeParity({ engines: [engine('wk', 'subject', ZONE, async () => goodRun())] })).rejects.toThrow(/reference/)
    await expect(runDateTimeParity({ engines: [] })).rejects.toThrow(/no engines/)
  })
  it('a reference that is itself broken is reported (no vacuous pass against nothing)', async () => {
    const r = await runDateTimeParity({ engines: [engine('node', 'reference', ZONE, async () => ({ ready: false })), engine('wk', 'subject', ZONE, async () => goodRun())] })
    expect(r.problems.join('\n')).toMatch(/node: helper not loaded/)
  })
})
