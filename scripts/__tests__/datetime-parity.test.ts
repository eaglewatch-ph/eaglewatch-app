// Negative controls for the WebKit/Chromium parity script (spec §4): each broken input must
// produce a problem (→ exit 1), never a vacuous pass. Engines are faked in Node.
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { selectCases, runCasesInRealm, runParity, compareRun, canaryAnnotation } from '../lib/datetime-parity.mjs'
import { helperClassicScript, GLOBAL_NAME } from '../lib/load-pht-datetime.mjs'

const fixture = JSON.parse(readFileSync(new URL('../../lib/datetime/__tests__/pht-datetime.fixtures.json', import.meta.url), 'utf8'))
const G = globalThis as Record<string, any>
// Every global a test installs is removed again, so no fake helper leaks into another test file.
const installed = new Set<string>()
const cleanupInstalled = () => { for (const name of installed) delete G[name]; installed.clear() }
afterEach(cleanupInstalled)
const loadInto = (name: string) => { installed.add(name); new Function(helperClassicScript().replace(JSON.stringify(GLOBAL_NAME), JSON.stringify(name)))() }
/** Load the real helper under `name`, then wrap formatPhtDateTime (the transpiled text is never patched). */
const loadWrapped = (name: string, wrap: (orig: (...a: any[]) => string) => (...a: any[]) => string) => {
  loadInto(name)
  G[name] = { ...G[name], formatPhtDateTime: wrap(G[name].formatPhtDateTime) }
}
const REALM_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const nodeEngine = (name: string, cases = fixture.cases, zone: string | null = REALM_ZONE) => ({ label: `fake ${name}`, cases, zone, run: async (cs: unknown[]) => runCasesInRealm([cs, name]) })

describe('selectCases', () => {
  it('accepts the real fixture', () => expect(selectCases(fixture).length).toBe(fixture.cases.length))
  it('rejects an empty matrix, duplicate ids, unknown presets and a preset with no case', () => {
    expect(() => selectCases({ ...fixture, cases: [] })).toThrow(/empty/)
    expect(() => selectCases({ ...fixture, cases: [fixture.cases[0], fixture.cases[0]] })).toThrow(/duplicate/)
    expect(() => selectCases({ ...fixture, cases: [{ ...fixture.cases[0], preset: 'nope' }] })).toThrow(/unknown preset/)
    expect(() => selectCases({ ...fixture, cases: fixture.cases.filter((c: { preset: string }) => c.preset !== 'long') })).toThrow(/no case for preset long/)
  })
})

describe('runParity', () => {
  it('passes with a correct engine and reports exact completed counts', async () => {
    loadInto('__ok')
    const r = await runParity({ fixture, engines: [nodeEngine('__ok')] })
    expect(r.problems).toEqual([])
    expect(r.counts).toEqual([{ label: 'fake __ok', completed: fixture.cases.length, expected: fixture.cases.length }])
  })
  it('missing export → problem', async () => {
    const r = await runParity({ fixture, engines: [nodeEngine('__missing')] })
    expect(r.problems.join('\n')).toMatch(/helper not loaded/)
  })
  it('a throwing case → problem', async () => {
    loadWrapped('__throws', (orig) => (v, p, o) => { if (p === 'short') throw new Error('boom'); return orig(v, p, o) })
    const r = await runParity({ fixture, engines: [nodeEngine('__throws')] })
    expect(r.problems.join('\n')).toMatch(/short\|.*boom/)
  })
  it('a wrong string → problem naming the case', async () => {
    loadWrapped('__wrong', (orig) => (v, p, o) => (p === 'long' ? orig(v, p, o).replace(' at ', ', ') : orig(v, p, o)))
    const r = await runParity({ fixture, engines: [nodeEngine('__wrong')] })
    expect(r.problems.join('\n')).toMatch(/^fake __wrong long\|/m)
  })
  it('fewer results than cases → problem', async () => {
    loadInto('__short')
    const engine = { label: 'fake short', cases: fixture.cases, zone: REALM_ZONE, run: async (cs: unknown[]) => { const r = runCasesInRealm([cs, '__short']); return { ...r, results: r.results!.slice(1) } } }
    const r = await runParity({ fixture, engines: [engine] })
    expect(r.problems.join('\n')).toMatch(/completed \d+ of \d+/)
  })
  it('the realm reports its own resolved time zone', () => {
    loadInto('__zone')
    expect(runCasesInRealm([fixture.cases, '__zone']).zone).toBe(REALM_ZONE)
  })
  it('a realm whose zone is not the context zone → problem (the LA run must really run in LA)', async () => {
    loadInto('__wrongzone')
    const r = await runParity({ fixture, engines: [nodeEngine('__wrongzone', fixture.cases, 'America/Los_Angeles')] })
    expect(r.problems.join('\n')).toContain(`realm time zone ${REALM_ZONE} ≠ expected America/Los_Angeles`)
  })
  it('a run that reports no zone → problem', async () => {
    loadInto('__nozone')
    const engine = { ...nodeEngine('__nozone'), run: async (cs: unknown[]) => { const { zone: _z, ...rest } = runCasesInRealm([cs, '__nozone']) as Record<string, unknown>; return rest } }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems.join('\n')).toMatch(/reported no time zone/)
  })
  it('an engine that declares no expected zone → problem (the check cannot be skipped by omission)', async () => {
    loadInto('__nodecl')
    const r = await runParity({ fixture, engines: [nodeEngine('__nodecl', fixture.cases, null) as never] })
    expect(r.problems.join('\n')).toMatch(/declares no expected time zone/)
  })
})

describe('runParity — branches that must report, never throw or pass vacuously', () => {
  it('an engine whose run rejects → a problem naming the engine, and the other engines still run', async () => {
    loadInto('__rej_ok')
    const rejecting = { label: 'fake rejecting', cases: fixture.cases, zone: REALM_ZONE, run: async () => { throw new Error('browser crashed') } }
    const r = await runParity({ fixture, engines: [rejecting as never, nodeEngine('__rej_ok')] })
    expect(r.problems).toEqual(['fake rejecting: browser crashed'])
    expect(r.counts.map((c: { label: string }) => c.label)).toEqual(['fake __rej_ok'])
  })
  it('an engine with an empty case set → a problem (never a silent 0/0 pass)', async () => {
    loadInto('__empty')
    const r = await runParity({ fixture, engines: [nodeEngine('__empty', [])] })
    expect(r.problems).toEqual(['fake __empty: empty case set'])
    expect(r.counts).toEqual([])
  })
  it('no engines at all → throws', async () => {
    await expect(runParity({ fixture, engines: [] })).rejects.toThrow(/no engines/)
  })
  it('helper presets that differ from the fixture presets → problem', async () => {
    loadInto('__keys')
    const engine = { ...nodeEngine('__keys'), run: async (cs: unknown[]) => { const r = runCasesInRealm([cs, '__keys']) as { presetKeys: string[] }; return { ...r, presetKeys: r.presetKeys.slice(1) } } }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems.join('\n')).toMatch(/helper presets \[.*\] ≠ fixture presets/)
  })
  it('a non-string result value → problem naming the case', async () => {
    loadWrapped('__nonstring', (orig) => (v, p, o) => (p === 'short' ? (42 as never) : orig(v, p, o)))
    const r = await runParity({ fixture, engines: [nodeEngine('__nonstring')] })
    expect(r.problems.join('\n')).toMatch(/^fake __nonstring short\|.*threw non-string result \(number\)/m)
  })
  it('ready:false with page errors → one problem that carries the page errors', async () => {
    const engine = { label: 'fake page', cases: fixture.cases, zone: REALM_ZONE, run: async () => ({ ready: false, pageErrors: ['ReferenceError: x', 'TypeError: y'] }) }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems).toHaveLength(1)
    expect(r.problems[0]).toMatch(/fake page: helper not loaded/)
    expect(r.problems[0]).toContain('page errors: ReferenceError: x | TypeError: y')
  })
  it('ready:false without page errors → helper-not-loaded problem, no page-error suffix', async () => {
    const engine = { label: 'fake bare', cases: fixture.cases, zone: REALM_ZONE, run: async () => ({ ready: false }) }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems).toHaveLength(1)
    expect(r.problems[0]).not.toContain('page errors')
  })
  it('ready:true but no results → "returned no results" problem instead of a TypeError', async () => {
    const engine = { label: 'fake noresults', cases: fixture.cases, zone: REALM_ZONE, run: async () => ({ ready: true, zone: REALM_ZONE, presetKeys: fixture.presets }) }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems).toEqual(['fake noresults: engine returned no results'])
    expect(r.counts).toEqual([{ label: 'fake noresults', completed: 0, expected: fixture.cases.length }])
  })
  it('ready:true but no preset list → problem instead of a TypeError', async () => {
    loadInto('__nopresets')
    const engine = { ...nodeEngine('__nopresets'), run: async (cs: unknown[]) => { const { presetKeys: _p, ...rest } = runCasesInRealm([cs, '__nopresets']) as Record<string, unknown>; return rest } }
    const r = await runParity({ fixture, engines: [engine as never] })
    expect(r.problems).toEqual(['fake __nopresets: engine returned no preset list'])
  })
  it('compareRun itself does not throw on a run without results', () => {
    expect(() => compareRun('x', fixture.cases, { ready: true, zone: REALM_ZONE, presetKeys: fixture.presets }, fixture.presets, REALM_ZONE)).not.toThrow()
  })
})

describe('canaryAnnotation (the CI ::warning for a canary that cannot prove the split)', () => {
  it('WebKit without " at " → the NOTICE annotation', () => {
    expect(canaryAnnotation({ legacy: 'Jan 1, 2026, 9:00 AM' })).toBe(
      '::warning title=WebKit date+time canary::WebKit no longer inserts " at " ("Jan 1, 2026, 9:00 AM") — this parity job can no longer catch a restored combined date+time call',
    )
  })
  it('WebKit still joining with " at " → no annotation', () => {
    expect(canaryAnnotation({ legacy: 'Jan 1, 2026 at 9:00 AM' })).toBeNull()
  })
  it('a canary that could not run → a same-titled annotation carrying the reason, on one line', () => {
    const note = canaryAnnotation({ error: new Error('no webkit run to canary\nsecond line') })
    expect(note).toBe(
      '::warning title=WebKit date+time canary::canary could not run (no webkit run to canary second line) — this parity job cannot prove it still catches a restored combined date+time call',
    )
    expect(note).not.toMatch(/\n/)
  })
  it('a non-Error rejection still yields an annotation', () => {
    expect(canaryAnnotation({ error: 'boom' })).toContain('canary could not run (boom)')
  })
})

describe('test hygiene', () => {
  it('the shared cleanup removes a fake helper this test installs itself', () => {
    loadInto('__hygiene')
    expect(G.__hygiene?.formatPhtDateTime).toBeTypeOf('function')
    cleanupInstalled()
    expect('__hygiene' in G).toBe(false)
    expect(installed.size).toBe(0)
  })
})
