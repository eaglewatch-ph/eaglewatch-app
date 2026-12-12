// Unit tests for scripts/check-push-revalidate.mjs — the guard behind `npm run lint:push-revalidate`
// (docs/agent-guide/hard-rules.md#h21: on Next 16 a client handler that awaits a server action and then
// router.push()es shows PRE-ACTION data on Back unless the action revalidated).
//
// Each fixture is a real file in a temp repo, so import resolution (`@/…`, relative, 'use server' detection) is
// exercised too. Every flagged shape is paired with the shape that must stay clean.

import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DIR_FLOORS, floorErrors, isUseServerSource, listSourceFiles, run, scanTree, selfTest } from '../check-push-revalidate.mjs'

const dir = mkdtempSync(join(tmpdir(), 'push-revalidate-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function put(file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true })
  writeFileSync(join(dir, file), text)
}

put('lib/things/actions.ts', `'use server'
import { revalidatePath } from 'next/cache'
import { fanOut } from './fan-out'
import { lateBump } from './late'
export async function plain() { return 1 }
export async function always() { revalidatePath('/things') }
export async function tagged() { revalidateTag('things') }
export async function viaLocalHelper() { await bump() }
async function bump() { revalidatePath('/things') }
export async function viaImport() { await fanOut() }
export async function viaImportOptIn(opts: { revalidate?: boolean } = {}) { await lateBump({ revalidate: opts.revalidate }) }
export async function optIn(id: string, opts: { revalidate?: boolean } = {}) {
  if (opts.revalidate === true) revalidatePath('/things')
}
export async function guardedViaHelper(opts: { revalidate?: boolean } = {}) { if (opts.revalidate === true) await bump() }
export async function optInShort(opts: { revalidate?: boolean } = {}) { opts.revalidate && revalidatePath('/things') }
export async function defaultOn(opts: { revalidate?: boolean } = {}) {
  if (opts.revalidate !== false) revalidatePath('/things')
}
async function bumpDefaultOn(opts: { revalidate?: boolean } = {}) { if (opts.revalidate !== false) revalidatePath('/things') }
async function bumpOptIn(opts: { revalidate?: boolean } = {}) { if (opts.revalidate === true) revalidatePath('/things') }
export async function offViaHelper() { await bumpDefaultOn({ revalidate: false }) }
export async function onViaHelper() { await bumpOptIn({ revalidate: true }) }
export async function onViaTwoHelperCalls() { await bumpOptIn({ revalidate: false }); await bumpOptIn({ revalidate: true }) }
export async function forwardedViaHelper(revalidate: boolean) { await bumpOptIn({ revalidate }) }
export async function plainViaOptInHelper() { await bumpOptIn() }
export async function omittedViaOptInHelper(opts: { revalidate?: boolean } = {}) { await bumpOptIn() }
export async function literalArgViaOptInHelper(opts: { revalidate?: boolean } = {}) { await bumpOptIn({ other: 1 }) }
export async function forwardedIdentViaHelper(opts: { revalidate?: boolean } = {}) { await bumpOptIn(opts) }
export async function guardedFirstThenPlain(opts: { revalidate?: boolean } = {}) { if (opts.revalidate === true) await bump(); await bump() }
export async function plainThenGuarded(opts: { revalidate?: boolean } = {}) { await bump(); if (opts.revalidate === true) await bump() }
export async function forwardedSpreadViaHelper(opts: { revalidate?: boolean } = {}) { await bumpOptIn({ ...opts }) }
`)
put('lib/things/fan-out.ts', `import { revalidatePath } from 'next/cache'
export async function fanOut() { revalidatePath('/a') }
`)
put('lib/things/late.ts', `import { revalidatePath } from 'next/cache'
export async function lateBump(opts: { revalidate?: boolean } = {}) { if (opts.revalidate) revalidatePath('/a') }
`)
put('lib/things/not-a-server-module.ts', `export async function plain() { return 1 }\n`)

const client = (body: string, imports = `import { plain, always, tagged, viaLocalHelper, viaImport, viaImportOptIn, optIn, optInShort, defaultOn, guardedViaHelper, offViaHelper, onViaHelper, onViaTwoHelperCalls, forwardedViaHelper, plainViaOptInHelper, omittedViaOptInHelper, literalArgViaOptInHelper, forwardedIdentViaHelper, forwardedSpreadViaHelper, guardedFirstThenPlain, plainThenGuarded } from '@/lib/things/actions'`) =>
  `'use client'\nimport { useRouter } from 'next/navigation'\n${imports}\nexport function C() {\n  const router = useRouter()\n${body}\n}\n`

function sites(body: string, imports?: string, file = 'components/C.tsx') {
  put(file, client(body, imports))
  return (scanTree([file], dir) as { hits: Array<{ line: number; action: string; why: string }> }).hits
}

describe('flags an awaited action that cannot back the push', () => {
  it('an action that reaches no revalidate', () => {
    const h = sites(`  async function go() { await plain(); router.push('/x') }`)
    expect(h).toHaveLength(1)
    expect(h[0].action).toBe('plain')
    expect(h[0].why).toMatch(/reaches no revalidate/)
    expect(h[0].line).toBe(6)
  })
  it('router.replace counts as a push', () => {
    expect(sites(`  async function go() { await plain(); router.replace('/x') }`)).toHaveLength(1)
  })
  it('an alias of useRouter()', () => {
    put('components/Alias.tsx', client(`  async function go() { await plain(); nav.push('/x') }`).replace('const router = useRouter()', 'const nav = useRouter()'))
    expect((scanTree(['components/Alias.tsx'], dir) as { hits: unknown[] }).hits).toHaveLength(1)
  })
  it('an opt-in action called without { revalidate: true }', () => {
    const h = sites(`  async function go() { await optIn('1'); router.push('/x') }`)
    expect(h).toHaveLength(1)
    expect(h[0].why).toMatch(/only with \{ revalidate: true \}/)
  })
  it('a short-circuit opt-in, and { revalidate: false } on an opt-in', () => {
    expect(sites(`  async function go() { await optInShort(); router.push('/x') }`)).toHaveLength(1)
    expect(sites(`  async function go() { await optIn('1', { revalidate: false }); router.push('/x') }`)).toHaveLength(1)
  })
  it('a default-on action explicitly switched off', () => {
    const h = sites(`  async function go() { await defaultOn({ revalidate: false }); router.push('/x') }`)
    expect(h).toHaveLength(1)
    expect(h[0].why).toMatch(/revalidate: false/)
  })
  it('a default-on action switched off through a cast / satisfies / parenthesised options literal', () => {
    expect(sites(`  async function go() { await defaultOn({ revalidate: false } as Opts); router.push('/x') }`)).toHaveLength(1)
    expect(sites(`  async function go() { await defaultOn({ revalidate: false } satisfies Opts); router.push('/x') }`)).toHaveLength(1)
    expect(sites(`  async function go() { await defaultOn(({ revalidate: false })); router.push('/x') }`)).toHaveLength(1)
  })
  it('a push in a nested block after the await, and an await inside startTransition', () => {
    expect(sites(`  async function go() { await plain(); if (ok) { router.push('/x') } }`)).toHaveLength(1)
    expect(sites(`  function go() { start(async () => { const r = await plain(); if (r) router.push('/x') }) }`)).toHaveLength(1)
  })
  it('a same-module default-on helper called with { revalidate: false } (the helper guard sees the helper call, not the outer one)', () => {
    expect(sites(`  async function go() { await offViaHelper(); router.push('/x') }`)).toHaveLength(1)
  })
  it('a same-module opt-in helper called without the option', () => {
    expect(sites(`  async function go() { await plainViaOptInHelper(); router.push('/x') }`)).toHaveLength(1)
  })
  it('a same-module opt-in helper called WITHOUT options is not rescued by the outer action option', () => {
    expect(sites(`  async function go() { await omittedViaOptInHelper({ revalidate: true }); router.push('/x') }`)).toHaveLength(1)
    expect(sites(`  async function go() { await literalArgViaOptInHelper({ revalidate: true }); router.push('/x') }`)).toHaveLength(1)
  })
  it('a namespace import call', () => {
    expect(sites(`  async function go() { await acts.plain(); router.push('/x') }`, `import * as acts from '@/lib/things/actions'`)).toHaveLength(1)
  })
  it('a relative import', () => {
    put('lib/things/Rel.tsx', client(`  async function go() { await plain(); router.push('/x') }`, `import { plain } from './actions'`))
    expect((scanTree(['lib/things/Rel.tsx'], dir) as { hits: unknown[] }).hits).toHaveLength(1)
  })
})

describe('leaves an action that does back the push', () => {
  const clean = (body: string) => expect(sites(body)).toEqual([])
  it('a direct revalidatePath / revalidateTag', () => {
    clean(`  async function go() { await always(); router.push('/x') }`)
    clean(`  async function go() { await tagged(); router.push('/x') }`)
  })
  it('a same-module helper that revalidates', () => clean(`  async function go() { await viaLocalHelper(); router.push('/x') }`))
  it('an imported helper that revalidates (one hop)', () => clean(`  async function go() { await viaImport(); router.push('/x') }`))
  it('an opt-in action called with { revalidate: true }', () => clean(`  async function go() { await optIn('1', { revalidate: true }); router.push('/x') }`))
  it('a default-on action called plainly', () => clean(`  async function go() { await defaultOn(); router.push('/x') }`))
  it('an opt-in action called with a cast / satisfies { revalidate: true }', () => {
    clean(`  async function go() { await optIn('1', { revalidate: true } satisfies Opts); router.push('/x') }`)
    clean(`  async function go() { await optIn('1', { revalidate: true } as Opts); router.push('/x') }`)
  })
  it('a forwarded { revalidate: variable } is treated as possibly true', () => {
    clean(`  async function go() { await viaImportOptIn({ revalidate }); router.push('/x') }`)
  })
  it('a same-module opt-in helper called with { revalidate: true }, alone, after a false call, or forwarded', () => {
    clean(`  async function go() { await onViaHelper(); router.push('/x') }`)
    clean(`  async function go() { await onViaTwoHelperCalls(); router.push('/x') }`)
    clean(`  async function go() { await forwardedViaHelper(true); router.push('/x') }`)
  })
  it('a helper that is handed the outer options (identifier or spread) judges its guard against them', () => {
    clean(`  async function go() { await forwardedIdentViaHelper({ revalidate: true }); router.push('/x') }`)
    clean(`  async function go() { await forwardedSpreadViaHelper({ revalidate: true }); router.push('/x') }`)
    expect(sites(`  async function go() { await forwardedIdentViaHelper(); router.push('/x') }`)).toHaveLength(1)
  })
  it('an unconditional call to a helper also reached through a guarded call, in either statement order', () => {
    clean(`  async function go() { await guardedFirstThenPlain(); router.push('/x') }`)
    clean(`  async function go() { await plainThenGuarded(); router.push('/x') }`)
  })
  it('an opt-in guard on the call to a revalidating helper', () => {
    clean(`  async function go() { await guardedViaHelper({ revalidate: true }); router.push('/x') }`)
    expect(sites(`  async function go() { await guardedViaHelper(); router.push('/x') }`)).toHaveLength(1)
  })
})

// Parameter defaults (#1708): an OMITTED option argument resolves against the helper's parameter default, not "not passed".
put('lib/things/defaults.ts', `'use server'
import { revalidatePath } from 'next/cache'
import { bumpFar } from './defaults-far'
const DEFAULTS = { revalidate: false }
function bumpOff(opts = { revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/x') }
function bumpEmpty(opts = {}) { if (opts.revalidate !== false) revalidatePath('/x') }
function bumpOn(opts = { revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpOptInEmpty(opts = {}) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpDestr({ revalidate = false } = {}) { if (revalidate !== false) revalidatePath('/x') }
function bumpDestrOn({ revalidate = true } = {}) { if (revalidate === true) revalidatePath('/x') }
function bumpDestrObj({ revalidate } = { revalidate: false }) { if (revalidate !== false) revalidatePath('/x') }
function bumpUnknownDefaultOn(opts = DEFAULTS) { if (opts.revalidate !== false) revalidatePath('/x') }
function bumpUnknownOptIn(opts = DEFAULTS) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpSpreadDefault(opts = { ...DEFAULTS }) { if (opts.revalidate !== false) revalidatePath('/x') }
function bumpVarValue(opts = { revalidate: DEFAULTS.revalidate }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpPositional(revalidate = true) { if (revalidate) revalidatePath('/x') }
function bumpConflict(a = { revalidate: false }, b = { revalidate: true }) { if (a.revalidate !== false) revalidatePath('/x') }
function bumpTrailingSpread(opts = { revalidate: true, ...DEFAULTS }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpDestrTrailingSpread({ revalidate } = { revalidate: true, ...DEFAULTS }) { if (revalidate === true) revalidatePath('/x') }
function bumpLastFalse(opts = { revalidate: true, revalidate: false }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpLastTrue(opts = { revalidate: false, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpLeadingSpread(opts = { ...DEFAULTS, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function bumpAfterId(id: string, opts = { revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/x') }
export async function saveViaOff(opts: { revalidate?: boolean }) { await bumpOff() }
export async function saveViaOffTrue(opts: { revalidate?: boolean }) { await bumpOff({ revalidate: true }) }
export async function saveViaEmpty() { await bumpEmpty() }
export async function saveViaOn() { await bumpOn() }
export async function saveViaOnFalse() { await bumpOn({ revalidate: false }) }
export async function saveViaOptInEmpty() { await bumpOptInEmpty() }
export async function saveViaDestr() { await bumpDestr() }
export async function saveViaDestrNoKey() { await bumpDestr({}) }
export async function saveViaDestrTrue() { await bumpDestr({ revalidate: true }) }
export async function saveViaDestrOn() { await bumpDestrOn() }
export async function saveViaDestrObj() { await bumpDestrObj() }
export async function saveViaUnknownDefaultOn() { await bumpUnknownDefaultOn() }
export async function saveViaUnknownOptIn() { await bumpUnknownOptIn() }
export async function saveViaSpreadDefault() { await bumpSpreadDefault() }
export async function saveViaVarValue() { await bumpVarValue() }
export async function saveViaPositional() { await bumpPositional() }
export async function saveViaConflict() { await bumpConflict() }
export async function saveViaTrailingSpread() { await bumpTrailingSpread() }
export async function saveViaDestrTrailingSpread() { await bumpDestrTrailingSpread() }
export async function saveViaLastFalse() { await bumpLastFalse() }
export async function saveViaLastTrue() { await bumpLastTrue() }
export async function saveViaLeadingSpread() { await bumpLeadingSpread() }
export const wrappedOptIn = withUser(async (user, opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') })
export const cachedOptIn = cache(async (opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') })
export async function saveViaAfterId() { await bumpAfterId('1') }
export async function saveViaAfterIdTrue() { await bumpAfterId('1', { revalidate: true }) }
export async function saveViaFarOff() { await bumpFar() }
export async function saveViaFarOn() { await bumpFar({ revalidate: true }) }
export async function ownDefaultOff(opts = { revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/x') }
export async function ownDefaultOn(opts = { revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
export async function ownDestrOff({ revalidate = false } = {}) { if (revalidate !== false) revalidatePath('/x') }
`)
put('lib/things/defaults-far.ts', `import { revalidatePath } from 'next/cache'
export async function bumpFar(opts = { revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/far') }
`)
const DEFAULT_NAMES =
  'saveViaOff, saveViaOffTrue, saveViaEmpty, saveViaOn, saveViaOnFalse, saveViaOptInEmpty, saveViaDestr, saveViaDestrNoKey, saveViaDestrTrue, saveViaDestrOn, saveViaDestrObj, saveViaUnknownDefaultOn, saveViaUnknownOptIn, saveViaSpreadDefault, saveViaVarValue, saveViaPositional, saveViaConflict, saveViaAfterId, saveViaAfterIdTrue, saveViaFarOff, saveViaFarOn, ownDefaultOff, ownDefaultOn, ownDestrOff, saveViaTrailingSpread, saveViaDestrTrailingSpread, saveViaLastFalse, saveViaLastTrue, saveViaLeadingSpread, wrappedOptIn, cachedOptIn'
put('lib/things/callsite.ts', `'use server'
import { revalidatePath } from 'next/cache'
async function bumpOptIn(opts = {}) { if (opts.revalidate === true) revalidatePath('/x') }
async function bumpDefaultOn(opts = {}) { if (opts.revalidate !== false) revalidatePath('/x') }
export async function trailingSpreadOptIn(extra) { await bumpOptIn({ revalidate: true, ...extra }) }
export async function leadingSpreadOptIn(extra) { await bumpOptIn({ ...extra, revalidate: true }) }
export async function lastTrueOptIn() { await bumpOptIn({ revalidate: false, revalidate: true }) }
export async function lastFalseOptIn() { await bumpOptIn({ revalidate: true, revalidate: false }) }
export async function leadingSpreadOff(extra) { await bumpDefaultOn({ ...extra, revalidate: false }) }
export async function trailingSpreadOff(extra) { await bumpDefaultOn({ revalidate: false, ...extra }) }
export async function trailingComputedOff() { await bumpDefaultOn({ revalidate: false, [key]: 1 }) }
export async function defaultOnTrailingSpread(opts = { revalidate: false, ...overrides }) { if (opts.revalidate !== false) revalidatePath('/x') }
`)
const CALLSITE_NAMES = 'trailingSpreadOptIn, leadingSpreadOptIn, lastTrueOptIn, lastFalseOptIn, leadingSpreadOff, trailingSpreadOff, trailingComputedOff, defaultOnTrailingSpread'
const callsiteImport = `import { ${CALLSITE_NAMES} } from '@/lib/things/callsite'\nimport { optIn, defaultOn } from '@/lib/things/actions'`
const defaultsImport = `import { ${DEFAULT_NAMES} } from '@/lib/things/defaults'`

describe('parameter defaults of the helper are honoured for an omitted option (#1708)', () => {
  const flagged = (action: string, call = `${action}()`) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, defaultsImport)).toHaveLength(1)
  const clean = (action: string, call = `${action}()`) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, defaultsImport)).toEqual([])
  it('the issue example: bump() with opts = { revalidate: false } and a !== false guard never revalidates', () => {
    flagged('saveViaOff')
    clean('saveViaOffTrue')
  })
  it('opts = {} with a !== false guard is still default-on', () => clean('saveViaEmpty'))
  it('opts = {} with an opt-in guard still never fires', () => flagged('saveViaOptInEmpty'))
  it('opts = { revalidate: true } with an opt-in guard revalidates when omitted, and not when switched off', () => {
    clean('saveViaOn')
    flagged('saveViaOnFalse')
  })
  it('a destructured default, with the default on the element or on the parameter', () => {
    flagged('saveViaDestr')
    flagged('saveViaDestrNoKey') // an object without the key leaves the element default in force
    clean('saveViaDestrTrue')
    clean('saveViaDestrOn')
    flagged('saveViaDestrObj')
  })
  it('an unmodellable default (a variable, a spread, a variable value) keeps the old reading: omitted = not passed', () => {
    clean('saveViaUnknownDefaultOn') // default-on guard passes: not a NEW green, the pre-existing blind spot
    flagged('saveViaUnknownOptIn') // opt-in guard fails: never newly credited
    clean('saveViaSpreadDefault')
    flagged('saveViaVarValue')
  })
  it('a positional revalidate = true is read; parameters whose defaults disagree stay "not passed"', () => {
    clean('saveViaPositional')
    clean('saveViaConflict')
  })
  it('the default of a later parameter applies when the call stops short of it', () => {
    flagged('saveViaAfterId')
    clean('saveViaAfterIdTrue')
  })
  it('the same across files (the cross-file hop)', () => {
    flagged('saveViaFarOff')
    clean('saveViaFarOn')
  })
  it('an exported action called from the client with its own default', () => {
    flagged('ownDefaultOff')
    clean('ownDefaultOff', 'ownDefaultOff({ revalidate: true })')
    clean('ownDefaultOn')
    flagged('ownDefaultOn', 'ownDefaultOn({ revalidate: false })')
    flagged('ownDestrOff')
  })
})

describe('object defaults with spreads and repeated keys (#1708 review R1-B1)', () => {
  const flagged = (action: string, call = `${action}()`) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, defaultsImport)).toHaveLength(1)
  const clean = (action: string, call = `${action}()`) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, defaultsImport)).toEqual([])
  it('a spread AFTER { revalidate: true } can override it, so the opt-in guard is not credited', () => {
    flagged('saveViaTrailingSpread')
    flagged('saveViaDestrTrailingSpread')
  })
  it('the same key twice: the last one wins', () => {
    flagged('saveViaLastFalse')
    clean('saveViaLastTrue')
  })
  it('a spread BEFORE the literal: the literal overrides it', () => clean('saveViaLeadingSpread'))
})

describe('the revalidate option at a call site: last wins, a trailing spread is unknown (#1708 review)', () => {
  const flagged = (call: string) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, callsiteImport)).toHaveLength(1)
  const clean = (call: string) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, callsiteImport)).toEqual([])
  it('{ revalidate: true, ...extra } can be overridden by the spread: an opt-in helper is not credited', () => {
    flagged('trailingSpreadOptIn({})')
    flagged("optIn('1', { revalidate: true, ...extra })") // a client call straight into the action
  })
  it('{ ...extra, revalidate: true } is true: the literal overrides the spread', () => {
    clean('leadingSpreadOptIn({})')
    clean("optIn('1', { ...extra, revalidate: true })")
  })
  it('the same key twice: the last one wins', () => {
    clean('lastTrueOptIn()')
    flagged('lastFalseOptIn()')
  })
  it('a default-on helper: { ...extra, revalidate: false } is off, and so is { revalidate: false, ...extra } (never credited)', () => {
    flagged('leadingSpreadOff({})')
    flagged('trailingSpreadOff({})')
    flagged('trailingComputedOff()')
  })
  it('a client call into a default-on action with { revalidate: false, ...extra } / [key] still reads as off (the conservative direction for this guard)', () => {
    flagged("defaultOn({ revalidate: false, ...extra })")
    flagged("defaultOn({ revalidate: false, [key]: 1 })")
    clean("defaultOn({ ...extra, revalidate: true })")
  })
  it('a default-on helper with a default of { revalidate: false, ...overrides } is off when omitted', () => flagged('defaultOnTrailingSpread()'))
})

describe('defaults are not read through a wrapper call (#1737)', () => {
  const flagged = (call: string) => expect(sites(`  async function go() { await ${call}; router.push('/x') }`, defaultsImport)).toHaveLength(1)
  it('withUser(async (user, opts = { revalidate: true }) => …) called as save({ foo: 1 }) stays flagged: the wrapper injects user', () => {
    flagged('wrappedOptIn({ foo: 1 })')
    flagged('wrappedOptIn()')
  })
  it('a same-arity cache(fn) wrapper is conservative too', () => flagged('cachedOptIn()'))
})

describe('leaves shapes that are not "push after the awaited action"', () => {
  const clean = (body: string) => expect(sites(body)).toEqual([])
  it('a push before the await', () => clean(`  async function go() { router.push('/x'); await plain() }`))
  it('a push in a sibling branch', () => {
    clean(`  async function go() { if (a) { await plain() } else { router.push('/x') } }`)
    clean(`  async function go() { switch (k) { case 1: await plain(); break; case 2: router.push('/x') } }`)
  })
  it('a push in a catch clause', () => clean(`  async function go() { try { await plain() } catch { router.push('/x') } }`))
  it('a push in another function than the await', () => {
    clean(`  async function go() { await plain() }\n  function other() { router.push('/x') }`)
  })
  it('a push in a nested callback (known blind spot)', () => clean(`  async function go() { await plain(); setTimeout(() => router.push('/x')) }`))
  it('an array .push() and a non-router receiver', () => clean(`  async function go() { await plain(); out.push(1); history.push('/x') }`))
  it('an await of a function that is not from a use-server module', () => {
    clean(`  async function go() { await plain(); router.push('/x') }`.replace('plain', 'other'))
    expect(sites(`  async function go() { await plain(); router.push('/x') }`, `import { plain } from '@/lib/things/not-a-server-module'`)).toEqual([])
  })
  it('a package import', () => {
    expect(sites(`  async function go() { await plain(); router.push('/x') }`, `import { plain } from 'some-pkg'`)).toEqual([])
  })
  it('a ternary that picks the revalidating call on the push path', () => {
    clean(`  async function go() { const r = back ? await optIn('1', { revalidate: true }) : await optIn('1'); if (back) router.push('/x') }`)
  })
  it('an unresolvable action name is never flagged on a guess', () => {
    expect(sites(`  async function go() { await ghost(); router.push('/x') }`, `import { ghost } from '@/lib/things/actions'`)).toEqual([])
  })
})

describe('the opt-out comment', () => {
  const body = (comment: string) => `  async function go() {\n    await plain()\n    ${comment}\n    router.push('/x')\n  }`
  it('a reason on the line above silences the site', () => {
    expect(sites(body('// push-revalidate-ok: the list is never revisited'))).toEqual([])
  })
  it('a bare marker (no reason) does not, and says why', () => {
    const h = sites(body('// push-revalidate-ok:'))
    expect(h).toHaveLength(1)
    expect(h[0].why).toMatch(/needs a reason/)
  })
  it('a different comment does not', () => expect(sites(body('// TODO revalidate'))).toHaveLength(1))
  it('a marker two lines up does not', () => {
    expect(sites(`  async function go() {\n    // push-revalidate-ok: stale marker\n    await plain()\n    const a = 1\n    router.push('/x')\n  }`)).toHaveLength(1)
  })
  it('a marker above the enclosing statement covers a push inside it', () => {
    expect(sites(`  async function go() {\n    await plain()\n    // push-revalidate-ok: reason\n    if (ok) router.push('/x')\n  }`)).toEqual([])
  })
})

describe('use-server detection', () => {
  it('reads only the directive prologue', () => {
    expect(isUseServerSource(`'use server'\nexport const a = 1`)).toBe(true)
    expect(isUseServerSource(`// 'use server'\nexport const a = 1`)).toBe(false)
    expect(isUseServerSource(`export const a = "use server"`)).toBe(false)
    expect(isUseServerSource(`'use client'\n'use server'`)).toBe(true)
  })
})

describe('reporting and the run() contract', () => {
  it('reports 1-based file, line and column of the push', () => {
    put('components/Bad.tsx', client(`  async function go() { await plain(); router.push('/x') }`))
    const s = scanTree(['components/Bad.tsx'], dir) as { hits: Array<{ file: string; line: number; col: number }> }
    expect(s.hits[0]).toMatchObject({ file: 'components/Bad.tsx', line: 6, col: 40 })
  })
  it('a missing tracked file is skipped, named in one line, and does not fail the run', () => {
    const r = run(['app/__deleted_but_tracked__.tsx'], { explicit: true }) as { code: number; out: string[] }
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).toMatch(/skipped 1 tracked file\(s\) missing on disk/)
  })
  // A real scan of every tracked source file: ~2 s on a quiet Mac, but 12-21 s on
  // a loaded CI runner (2026-11-10: two consecutive 15 s timeouts on unchanged
  // code). A timeout only fires on a hang, so give it heavy-slots' 60 s.
  it('the tracked tree is clean (the h21 rule holds today)', () => {
    const r = run(listSourceFiles() as string[]) as { code: number; err: string[] }
    expect(r.err.join('\n')).toBe('')
    expect(r.code).toBe(0)
  }, 60_000)
})

describe('anti-blindness', () => {
  it('the self-test fixture passes (flagged, opted-in, opted-out and unreachable cases)', () => {
    expect(selfTest()).toBeNull()
  })
  const all = listSourceFiles() as string[]
  it('every directory is above its floor today', () => expect(floorErrors(all)).toEqual([]))
  it('a listing that lost components/ is flagged', () => {
    const errs = floorErrors(all.filter((f) => !f.startsWith('components/'))) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^components\/: only 0 file\(s\) scanned/)
  })
  it('every floor is positive', () => {
    for (const f of Object.values(DIR_FLOORS) as number[]) expect(f).toBeGreaterThan(0)
  })
})
