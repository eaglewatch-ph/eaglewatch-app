import { describe, expect, it } from 'vitest'
import { analyzeModule } from './action-calls'

const SRC = `'use server'
import { revalidatePath } from 'next/cache'
import { submitMovement } from '@/lib/movements/submit'

function bump(p: string) { revalidatePath (p) }
const viaArrow = async () => { bump('/x') }

export async function direct(
  id: string,
  opts: { a?: boolean } = {},
): Promise<void> {
// a column-0 comment inside the body must not end it
  if (id) {
    revalidatePath('/a')
  }
}

export async function commentOnly() {
  // revalidatePath('/not-a-call')
  return 1
}

export async function viaLocalHelper() { await viaArrow() }

export async function nested() {
  const inner = async () => { revalidatePath('/n') }
  await inner()
}

export const arrowAction = async () => { return 2 }

export async function flagged(fd: FormData) {
  await submitMovement(fd, { audience: 'admin', revalidate: false })
}

export async function unflagged(fd: FormData) {
  await submitMovement(fd, { audience: 'admin' })
}
`

describe('analyzeModule', () => {
  const m = analyzeModule(SRC)
  it('lists every exported action, function and const-arrow alike', () => {
    expect(m.actions).toEqual(['direct', 'commentOnly', 'viaLocalHelper', 'nested', 'arrowAction', 'flagged', 'unflagged'])
  })
  it('sees a call after a column-0 comment, in a multiline-signature function', () => {
    expect(m.reaches('direct', 'revalidatePath')).toBe(true)
  })
  it('ignores comments that merely mention the call', () => {
    expect(m.reaches('commentOnly', 'revalidatePath')).toBe(false)
  })
  it('follows local helpers transitively and spaced call syntax', () => {
    expect(m.reaches('viaLocalHelper', 'revalidatePath')).toBe(true)
  })
  it('sees calls inside nested closures', () => {
    expect(m.reaches('nested', 'revalidatePath')).toBe(true)
  })
  it('reports the revalidate:false option on external calls', () => {
    expect(m.callsTo('flagged', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([true])
    expect(m.callsTo('unflagged', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([false])
  })
  it('reads the revalidate option through a cast / satisfies / parenthesised options literal', () => {
    const c = analyzeModule(`'use server'
export async function a(fd: FormData) { await submitMovement(fd, { revalidate: false } as Opts) }
export async function b(fd: FormData) { await submitMovement(fd, { revalidate: false } satisfies Opts) }
export async function c(fd: FormData) { await submitMovement(fd, ({ revalidate: false })) }
export async function d(fd: FormData) { await submitMovement(fd, { revalidate: true } as Opts) }
export async function e(fd: FormData) { await submitMovement(fd, { audience: 'x' } as Opts) }
`)
    const flags = (n: string) => c.callsTo(n, 'submitMovement').map((x) => x.revalidateFalse)
    expect(['a', 'b', 'c', 'd', 'e'].map(flags)).toEqual([[true], [true], [true], [false], [false]])
  })
  it('throws on a missing action instead of passing vacuously', () => {
    expect(() => m.reaches('nope', 'revalidatePath')).toThrow(/no exported action "nope"/)
  })
})

describe('analyzeModule: wrapped actions and export lists', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'

export const wrapped = withRateLimit('k', async (fd: FormData) => {
  revalidatePath('/w')
})
export const deep = outer(inner(async () => { revalidatePath('/d') }))
export const wrappedClean = withRateLimit('k', async () => { return 1 })
export const notAFunction = createThing(config)

function hidden() { revalidatePath('/h') }
function plain() { return 1 }
export { hidden as renamed, plain }
`)
  it('lists wrapped consts and export-list names (by exported name), not non-function consts', () => {
    expect(m.actions).toEqual(['wrapped', 'deep', 'wrappedClean', 'renamed', 'plain'])
  })
  it('sees revalidatePath inside a wrapped action and through nested wrappers', () => {
    expect(m.reaches('wrapped', 'revalidatePath')).toBe(true)
    expect(m.reaches('deep', 'revalidatePath')).toBe(true)
    expect(m.reaches('wrappedClean', 'revalidatePath')).toBe(false)
  })
  it('analyses an export-list rename from the local body, under the exported name', () => {
    expect(m.reaches('renamed', 'revalidatePath')).toBe(true)
    expect(m.reaches('plain', 'revalidatePath')).toBe(false)
    expect(() => m.reaches('hidden', 'revalidatePath')).toThrow(/no exported action "hidden"/)
  })
})

describe('analyzeModule: functions passed by reference', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'

function localHelper(p: string) { revalidatePath(p) }
function inertHelper(p: string) { return p }

export async function viaForEach(ps: string[]) { ps.forEach(revalidatePath) }
export async function viaMap(xs: string[]) { return xs.map(localHelper) }
export async function viaThen() { return Promise.resolve('/x').then(localHelper) }
export async function inertMap(xs: string[]) { return xs.map(inertHelper) }
export async function onlyNames() {
  const o = { revalidatePath: 1 }
  return o.revalidatePath
}
export async function shorthand() { return { revalidatePath } }
`)
  it('counts a bare identifier passed as an argument as a reach', () => {
    expect(m.reaches('viaForEach', 'revalidatePath')).toBe(true)
    expect(m.callsTo('viaForEach', 'revalidatePath').map((c) => c.byReference)).toEqual([true])
  })
  it('follows a same-module helper passed by reference', () => {
    expect(m.reaches('viaMap', 'revalidatePath')).toBe(true)
    expect(m.reaches('viaThen', 'revalidatePath')).toBe(true)
    expect(m.reaches('inertMap', 'revalidatePath')).toBe(false)
  })
  it('does not count property names or property-access names as references', () => {
    expect(m.reaches('onlyNames', 'revalidatePath')).toBe(false)
  })
  it('counts a shorthand property value as a reference', () => {
    expect(m.reaches('shorthand', 'revalidatePath')).toBe(true)
  })
})

describe('analyzeModule: property-access callees', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'

function update() { revalidatePath('/x') }

export async function dbOnly(db: any) { await db.from('t').update() }
export async function localCall() { update() }
export async function namespaced(cache: any) { cache.revalidatePath('/y') }
`)
  it('does not descend into a local helper that merely shares a property-callee name', () => {
    expect(m.reaches('dbOnly', 'revalidatePath')).toBe(false)
  })
  it('still follows a bare-identifier call to that helper', () => {
    expect(m.reaches('localCall', 'revalidatePath')).toBe(true)
  })
  it('still matches the target through a property access', () => {
    expect(m.reaches('namespaced', 'revalidatePath')).toBe(true)
    expect(m.callsTo('namespaced', 'revalidatePath').map((c) => c.viaProperty)).toEqual([true])
  })
})

describe('analyzeModule: wrapper called with a local function identifier', () => {
  const impl = `async function _impl() { revalidatePath('/i') }\n`
  const clean = `async function _clean() { return 1 }\n`
  const exp = `export const a = withRateLimit(null, _impl)\nexport const c = withRateLimit(null, _clean)\n`
  const head = `'use server'\nimport { revalidatePath } from 'next/cache'\n`
  const implFirst = analyzeModule(head + impl + clean + exp)
  const implLast = analyzeModule(head + exp + impl + clean)
  for (const [label, m] of [['impl declared before the export', implFirst], ['impl declared after the export', implLast]] as const) {
    it(`lists and analyses the wrapped export (${label})`, () => {
      expect(m.actions).toEqual(['a', 'c'])
      expect(m.reaches('a', 'revalidatePath')).toBe(true)
      expect(m.reaches('c', 'revalidatePath')).toBe(false)
    })
  }
  it('resolves an identifier inside a nested wrapper and a const-arrow impl', () => {
    const m = analyzeModule(`${head}export const n = outer(inner(_arrow))\nconst _arrow = async () => { revalidatePath('/n') }\n`)
    expect(m.reaches('n', 'revalidatePath')).toBe(true)
  })
  it('does not invent an action from an identifier that is not a local function', () => {
    const m = analyzeModule(`${head}import { thing } from './x'\nexport const t = wrap(null, thing)\nexport const cfg = wrap(config)\nconst config = { a: 1 }\n`)
    expect(m.actions).toEqual([])
  })
})

describe('analyzeModule: alias exports', () => {
  const head = `'use server'\nimport { revalidatePath } from 'next/cache'\n`
  const body = `export async function revise() { revalidatePath('/r') }\nexport async function inert() { return 1 }\n`
  const aliasAfter = analyzeModule(head + body + `export const resubmit = revise\nexport const inertAlias = inert\n`)
  const aliasBefore = analyzeModule(head + `export const resubmit = revise\nexport const inertAlias = inert\n` + body)
  for (const [label, m] of [['alias after the original', aliasAfter], ['alias before the original', aliasBefore]] as const) {
    it(`lists the alias as an action and carries the original's reach (${label})`, () => {
      expect(m.actions).toContain('resubmit')
      expect(m.actions).toContain('inertAlias')
      expect(m.reaches('resubmit', 'revalidatePath')).toBe(true)
      expect(m.reaches('inertAlias', 'revalidatePath')).toBe(false)
    })
  }
  it('follows an alias of an alias and survives an alias cycle', () => {
    const m = analyzeModule(`${head}${body}export const one = revise\nexport const two = one\nexport const loopA = loopB\nexport const loopB = loopA\n`)
    expect(m.reaches('two', 'revalidatePath')).toBe(true)
    expect(m.actions).not.toContain('loopA')
  })
  it('does not alias a non-function local', () => {
    const m = analyzeModule(`${head}const n = 5\nexport const x = n\n`)
    expect(m.actions).toEqual([])
  })
})

describe('analyzeModule: revalidate option key spelling', () => {
  const m = analyzeModule(`'use server'
import { submitMovement } from '@/lib/movements/submit'

export async function quoted(fd: FormData) { await submitMovement(fd, { 'revalidate': false }) }
export async function bare(fd: FormData) { await submitMovement(fd, { revalidate: false }) }
export async function computed(fd: FormData) { await submitMovement(fd, { ['revalidate']: false }) }
export async function otherKey(fd: FormData) { await submitMovement(fd, { 'not-revalidate': false }) }
export async function truthy(fd: FormData) { await submitMovement(fd, { 'revalidate': true }) }
`)
  it('reads a quoted key like a bare one', () => {
    expect(m.callsTo('quoted', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([true])
    expect(m.callsTo('bare', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([true])
  })
  it('does not read a different key or a true value as revalidate:false (computed keys are not modelled)', () => {
    expect(m.callsTo('otherKey', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([false])
    expect(m.callsTo('truthy', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([false])
    expect(m.callsTo('computed', 'submitMovement').map((c) => c.revalidateFalse)).toEqual([false])
  })
})

describe('analyzeModule: parse failures are loud', () => {
  it('throws with the file name and the first parser message on a garbled module', () => {
    expect(() => analyzeModule(`'use server'\nexport async function broken( {\n`, 'app/x/actions.ts')).toThrow(/app\/x\/actions\.ts: failed to parse: /)
  })
  it('defaults the file name in the message', () => {
    expect(() => analyzeModule(`export const = ;`)).toThrow(/module\.ts: failed to parse/)
  })
  it('accepts a clean module', () => {
    expect(() => analyzeModule(`'use server'\nexport async function ok() { return 1 }\n`)).not.toThrow()
  })
})

describe("analyzeModule: a 'use client' component module", () => {
  const m = analyzeModule(`'use client'
import { patchDetachmentFields } from './actions'

export function Editor() {
  const save = async () => {
    try { await patchDetachmentFields('id', {}, { revalidate: false }) } catch { /* ignored */ }
  }
  return <button onClick={save} />
}
export function Other() {
  const save = async () => { await patchDetachmentFields('id', {}) }
  return <button onClick={save} />
}
`, 'app/x/Editor.tsx')
  it('collects a call nested inside a handler closure of an exported component, per component', () => {
    expect(m.actions).toEqual(['Editor', 'Other'])
    expect(m.callsTo('Editor', 'patchDetachmentFields').map((c) => c.revalidateFalse)).toEqual([true])
    expect(m.callsTo('Other', 'patchDetachmentFields').map((c) => c.revalidateFalse)).toEqual([false])
  })
})

describe('analyzeModule: parameter defaults of a same-module helper (#1708)', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'
const DEFAULTS = { revalidate: false }
function off(opts = { revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/x') }
function on(opts = { revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function empty(opts = {}) { if (opts.revalidate !== false) revalidatePath('/x') }
function destructured({ revalidate = false } = {}) { if (revalidate !== false) revalidatePath('/x') }
function unknown(opts = DEFAULTS) { if (opts.revalidate === true) revalidatePath('/x') }
export async function viaOff() { await off() }
export async function viaOn() { await on() }
export async function viaEmpty() { await empty() }
export async function viaDestructured() { await destructured() }
export async function viaUnknown() { await unknown() }
export async function viaOffTrue() { await off({ revalidate: true }) }
`)
  const reaches = (a: string) => m.reaches(a, 'revalidatePath')
  it('reads an inline object default, and a destructured element default', () => {
    expect(reaches('viaOff')).toBe(false)
    expect(reaches('viaDestructured')).toBe(false)
    expect(reaches('viaOn')).toBe(true)
  })
  it('keeps = {} as "not passed", an unreadable default as "not passed", and an explicit option winning over the default', () => {
    expect(reaches('viaEmpty')).toBe(true)
    expect(reaches('viaUnknown')).toBe(false)
    expect(reaches('viaOffTrue')).toBe(true)
  })
})

describe('analyzeModule: object defaults with spreads and repeated keys (#1708 review R1-B1)', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'
const base = { revalidate: false }
function trailingSpread(opts = { revalidate: true, ...overrides }) { if (opts.revalidate === true) revalidatePath('/x') }
function trailingSpreadDefaultOn(opts = { revalidate: false, ...overrides }) { if (opts.revalidate !== false) revalidatePath('/x') }
function falseTrailingComputed(opts = { revalidate: false, [key]: 1 }) { if (opts.revalidate !== false) revalidatePath('/x') }
function falseTrailingMethod(opts = { revalidate: false, revalidate() {} }) { if (opts.revalidate !== false) revalidatePath('/x') }
function falseTwoSpreads(opts = { revalidate: false, ...a, ...b }) { if (opts.revalidate !== false) revalidatePath('/x') }
function trueTrailingSpreadDefaultOn(opts = { revalidate: true, ...overrides }) { if (opts.revalidate !== false) revalidatePath('/x') }
function trailingComputed(opts = { revalidate: true, [key]: 1 }) { if (opts.revalidate === true) revalidatePath('/x') }
function trailingMethod(opts = { revalidate: true, revalidate() {} }) { if (opts.revalidate === true) revalidatePath('/x') }
function destructuredTrailingSpread({ revalidate } = { revalidate: true, ...overrides }) { if (revalidate === true) revalidatePath('/x') }
function destructuredElementTrailingSpread({ revalidate = false } = { revalidate: true, ...overrides }) { if (revalidate === true) revalidatePath('/x') }
function lastWinsFalse(opts = { revalidate: true, revalidate: false }) { if (opts.revalidate === true) revalidatePath('/x') }
function lastWinsTrue(opts = { revalidate: false, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function lastUnreadable(opts = { revalidate: true, revalidate: flag }) { if (opts.revalidate === true) revalidatePath('/x') }
function lastReadableAfterUnreadable(opts = { revalidate: flag, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function spreadBetween(opts = { revalidate: false, ...overrides, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function leadingSpread(opts = { ...base, revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
function leadingSpreadOff(opts = { ...base, revalidate: false }) { if (opts.revalidate !== false) revalidatePath('/x') }
function destructuredLeadingSpread({ revalidate } = { ...base, revalidate: true }) { if (revalidate === true) revalidatePath('/x') }
export async function ownFalseSpread(opts = { revalidate: false, ...overrides }) {}
export async function ownTrueSpread(opts = { revalidate: true, ...overrides }) {}
export async function viaTrailingSpread() { await trailingSpread() }
export async function viaTrailingSpreadDefaultOn() { await trailingSpreadDefaultOn() }
export async function viaFalseTrailingComputed() { await falseTrailingComputed() }
export async function viaFalseTrailingMethod() { await falseTrailingMethod() }
export async function viaFalseTwoSpreads() { await falseTwoSpreads() }
export async function viaTrueTrailingSpreadDefaultOn() { await trueTrailingSpreadDefaultOn() }
export async function viaTrailingComputed() { await trailingComputed() }
export async function viaTrailingMethod() { await trailingMethod() }
export async function viaDestructuredTrailingSpread() { await destructuredTrailingSpread() }
export async function viaDestructuredElementTrailingSpread() { await destructuredElementTrailingSpread() }
export async function viaLastWinsFalse() { await lastWinsFalse() }
export async function viaLastWinsTrue() { await lastWinsTrue() }
export async function viaLastUnreadable() { await lastUnreadable() }
export async function viaLastReadableAfterUnreadable() { await lastReadableAfterUnreadable() }
export async function viaSpreadBetween() { await spreadBetween() }
export async function viaLeadingSpread() { await leadingSpread() }
export async function viaLeadingSpreadOff() { await leadingSpreadOff() }
export async function viaDestructuredLeadingSpread() { await destructuredLeadingSpread() }
`)
  const reaches = (a: string) => m.reaches(a, 'revalidatePath')
  it('a spread AFTER the revalidate literal can override it: unreadable, so an opt-in guard is not credited', () => {
    expect(reaches('viaTrailingSpread')).toBe(false)
    expect(reaches('viaDestructuredTrailingSpread')).toBe(false)
    expect(reaches('viaDestructuredElementTrailingSpread')).toBe(false)
    expect(m.omittedRevalidate('ownTrueSpread', 0)).toBeNull()
  })
  it('a spread / computed key / method after { revalidate: false } is treated as false: a default-on guard is never credited', () => {
    expect(reaches('viaTrailingSpreadDefaultOn')).toBe(false)
    expect(reaches('viaFalseTrailingComputed')).toBe(false)
    expect(reaches('viaFalseTrailingMethod')).toBe(false)
    expect(reaches('viaFalseTwoSpreads')).toBe(false)
    expect(m.omittedRevalidate('ownFalseSpread', 0)).toBe('false')
  })
  it('a spread after { revalidate: true } is unknown, so a default-on guard keeps the pre-#1708 reading', () => {
    expect(m.omittedRevalidate('ownTrueSpread', 0)).toBeNull()
    expect(reaches('viaTrueTrailingSpreadDefaultOn')).toBe(true)
  })
  it('a computed key or a method named revalidate after the literal is unreadable too', () => {
    expect(reaches('viaTrailingComputed')).toBe(false)
    expect(reaches('viaTrailingMethod')).toBe(false)
  })
  it('the same key twice: the LAST one wins when readable, else unknown', () => {
    expect(reaches('viaLastWinsFalse')).toBe(false)
    expect(reaches('viaLastWinsTrue')).toBe(true)
    expect(reaches('viaLastUnreadable')).toBe(false)
    expect(reaches('viaLastReadableAfterUnreadable')).toBe(true)
  })
  it('a spread between two literals does not hide the trailing literal', () => {
    expect(reaches('viaSpreadBetween')).toBe(true)
  })
  it('a spread BEFORE the literal: the trailing literal overrides it', () => {
    expect(reaches('viaLeadingSpread')).toBe(true)
    expect(reaches('viaDestructuredLeadingSpread')).toBe(true)
    expect(reaches('viaLeadingSpreadOff')).toBe(false)
  })
})

describe('analyzeModule: defaults are not read through a wrapper call (#1737)', () => {
  const m = analyzeModule(`'use server'
import { revalidatePath } from 'next/cache'
export const save = withUser(async (user, opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') })
export const saveOff = withUser(async (user, opts = { revalidate: false }) => { if (opts.revalidate !== false) revalidatePath('/x') })
export const cached = cache(async (opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') })
export const nested = outer(inner(null, async (opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') }))
async function _impl(opts = { revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
export const viaIdent = withUser(null, _impl)
export const aliasOfWrapped = save
export const plainArrow = async (opts = { revalidate: true }) => { if (opts.revalidate === true) revalidatePath('/x') }
export const aliasOfPlain = plainArrow
export async function plainDecl(opts = { revalidate: true }) { if (opts.revalidate === true) revalidatePath('/x') }
export async function callsWrapped() { await save({ foo: 1 }) }
export async function callsCached() { await cached() }
export async function callsPlain() { await plainArrow() }
export async function callsImpl() { await _impl() }
`)
  it('a wrapper-resolved body reads as "not passed" whatever its parameter defaults say', () => {
    expect(m.omittedRevalidate('save', 1)).toBeNull() // the wrapper injects `user`: opts is { foo: 1 }, not omitted
    expect(m.omittedRevalidate('save', 0)).toBeNull()
    expect(m.omittedRevalidate('saveOff', 1)).toBeNull()
    expect(m.omittedRevalidate('nested', 0)).toBeNull()
    expect(m.omittedRevalidate('viaIdent', 0)).toBeNull()
    expect(m.omittedRevalidate('aliasOfWrapped', 1)).toBeNull()
  })
  it('the withUser example stays "no revalidate" for an opt-in guard, and a same-arity cache(fn) wrapper is conservative too', () => {
    expect(m.reaches('callsWrapped', 'revalidatePath')).toBe(false)
    expect(m.reaches('callsCached', 'revalidatePath')).toBe(false)
  })
  it('plain function declarations, arrow initialisers and bare aliases keep their defaults', () => {
    expect(m.omittedRevalidate('plainDecl', 0)).toBe('true')
    expect(m.omittedRevalidate('plainArrow', 0)).toBe('true')
    expect(m.omittedRevalidate('aliasOfPlain', 0)).toBe('true')
    expect(m.reaches('callsPlain', 'revalidatePath')).toBe(true)
    expect(m.reaches('callsImpl', 'revalidatePath')).toBe(true) // the local function itself is plain
  })
})

describe('analyzeModule: the revalidate option at a call site follows the same last-wins rule (#1708 review)', () => {
  const m = analyzeModule(`'use server'
export async function trailingSpread() { await bump({ revalidate: true, ...x }) }
export async function trailingSpreadFalse() { await bump({ revalidate: false, ...x }) }
export async function falseTrailingComputed() { await bump({ revalidate: false, [k]: 1 }) }
export async function falseTrailingMethod() { await bump({ revalidate: false, revalidate() {} }) }
export async function falseTrueSpread() { await bump({ revalidate: false, revalidate: true, ...x }) }
export async function falseTwoSpreads() { await bump({ revalidate: false, ...a, ...b }) }
export async function leadingSpread() { await bump({ ...x, revalidate: false }) }
export async function leadingSpreadTrue() { await bump({ ...x, revalidate: true }) }
export async function trailingComputed() { await bump({ revalidate: true, [k]: 1 }) }
export async function lastTrue() { await bump({ revalidate: false, revalidate: true }) }
export async function lastFalse() { await bump({ revalidate: true, revalidate: false }) }
export async function lastVariable() { await bump({ revalidate: false, revalidate: flag }) }
export async function variableThenFalse() { await bump({ revalidate: flag, revalidate: false }) }
export async function shorthandThenSpread() { await bump({ revalidate, ...x }) }
export async function spreadOnly() { await bump({ ...x }) }
export async function plainOnly() { await bump({ other: 1 }) }
export async function cleanFalse() { await bump({ revalidate: false }) }
export async function cleanFalseThenOther() { await bump({ revalidate: false, other: 1 }) }
export async function spreadsThenRepeatFalse() { await bump({ revalidate: false, ...x, revalidate: false }) }
`)
  const arg = (a: string) => m.callsTo(a, 'bump').map((c) => c.revalidateArg)
  it('a spread AFTER { revalidate: true } can override it: forwarded, never true', () => {
    expect(arg('trailingSpread')).toEqual(['forwarded'])
    expect(arg('trailingComputed')).toEqual(['forwarded'])
    expect(arg('shorthandThenSpread')).toEqual(['forwarded'])
  })
  it('a spread / computed key / method AFTER { revalidate: false } stays false, so a default-on guard is never credited', () => {
    expect(arg('trailingSpreadFalse')).toEqual(['false'])
    expect(arg('falseTrailingComputed')).toEqual(['false'])
    expect(arg('falseTrailingMethod')).toEqual(['false'])
    expect(arg('falseTwoSpreads')).toEqual(['false'])
    expect(arg('falseTrueSpread')).toEqual(['false']) // an earlier false is never turned into a pass by an unreadable tail
    // ...but revalidateFalse is PROOF of "does not revalidate" for the single-render guards, so an unreadable tail voids it
    for (const n of ['trailingSpreadFalse', 'falseTrailingComputed', 'falseTrailingMethod', 'falseTwoSpreads', 'falseTrueSpread']) {
      expect(m.callsTo(n, 'bump').map((c) => c.revalidateFalse)).toEqual([false])
    }
  })
  it('a spread BEFORE the literal: the literal wins', () => {
    expect(arg('leadingSpread')).toEqual(['false'])
    expect(arg('leadingSpreadTrue')).toEqual(['true'])
    expect(m.callsTo('leadingSpread', 'bump').map((c) => c.revalidateFalse)).toEqual([true])
  })
  it('revalidateFalse is true only for a CLEAN false: no spread, computed key or method after the last revalidate literal', () => {
    const f = (n: string) => m.callsTo(n, 'bump').map((c) => c.revalidateFalse)
    expect(f('cleanFalse')).toEqual([true])
    expect(f('cleanFalseThenOther')).toEqual([true])
    expect(f('leadingSpread')).toEqual([true])
    expect(f('lastFalse')).toEqual([true])
    expect(f('spreadsThenRepeatFalse')).toEqual([true]) // the later literal overrides the spread again
    expect(f('trailingSpreadFalse')).toEqual([false])
    expect(f('falseTrailingComputed')).toEqual([false])
    expect(f('falseTrailingMethod')).toEqual([false])
    expect(f('trailingSpread')).toEqual([false])
    expect(arg('spreadsThenRepeatFalse')).toEqual(['false'])
  })
  it('the same key twice: the last one wins', () => {
    expect(arg('lastTrue')).toEqual(['true'])
    expect(arg('lastFalse')).toEqual(['false'])
    expect(arg('lastVariable')).toEqual(['other'])
    expect(arg('variableThenFalse')).toEqual(['false'])
  })
  it('keeps the readings of a bare spread and of an object without the key', () => {
    expect(arg('spreadOnly')).toEqual(['forwarded'])
    expect(arg('plainOnly')).toEqual([null])
  })
})
