// Unit tests for scripts/check-use-server-exports.mjs — the guard behind
// `npm run lint:use-server-exports`: a file whose FIRST statement is the 'use server' directive may export only
// async functions (Next.js refuses to build it otherwise; typecheck, lint and unit tests do not notice).
//
// Every rule is pinned in BOTH directions: what must be flagged, and what must stay allowed. The incident that
// motivated the guard is `export type { Foo } from './types'` in a 'use server' module.
//
// The file holds both rule families: the non-async export rules, and the type re-export rules (#1523, via
// findTypeReExports) — the latter pinned exactly as shipped on main, including "a VALUE re-export is safe".

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findUseServerViolations,
  findTypeReExports,
  USE_SERVER_FLOOR,
  scanTree,
  selfTest,
  listSourceFiles,
  floorErrors,
  run,
} from '../check-use-server-exports.mjs'

type Hit = { line: number; col: number; reason: string; code: string }
const hits = (src: string, file = 'x.ts') => findUseServerViolations(src, file) as Hit[]
const US = `'use server'\n`
const flagged = (body: string, n = 1) => expect(hits(US + body)).toHaveLength(n)
const clean = (body: string) => expect(hits(US + body)).toEqual([])

describe('allowed exports in a use-server file', () => {
  it('export async function', () => clean(`export async function f() {}`))
  it('export default async function', () => clean(`export default async function f() {}`))
  it('export default async function (anonymous)', () => clean(`export default async function () {}`))
  it('export const x = async () => …', () => clean(`export const x = async () => 1`))
  it('export const x = async function …', () => clean(`export const x = async function () {}`))
  it('an async arrow wrapped in parens / satisfies / as', () => {
    clean(`export const x = (async () => 1)`)
    clean(`export const x = (async () => 1) satisfies Fn`)
    clean(`export const x = (async () => 1) as Fn`)
  })
  it('every declarator async: export const a = async () => 1, b = async () => 2', () =>
    clean(`export const a = async () => 1, b = async () => 2`))
  it('export const x = withRateLimit(…) — the known async-returning wrapper', () =>
    clean(`export const x = withRateLimit(null, async (user) => 1)`))
  it('an alias of a local async function: export const b = a', () =>
    clean(`async function a() {}\nexport const b = a`))
  it('export type X = …', () => clean(`export type X = { a: string }`))
  it('export interface X', () => clean(`export interface X { a: string }`))
  it('declared (not exported) non-async things are fine', () => {
    clean(`const K = 1\nfunction helper() {}\nclass C {}\nexport async function f() { return K }`)
  })
  it('imports are fine', () => clean(`import { a } from './a'\nimport type { T } from './t'\nexport async function f() {}`))
  it('overload signatures of an exported async function', () =>
    clean(`export function f(a: string): Promise<void>\nexport function f(a: number): Promise<void>\nexport async function f(a: unknown): Promise<void> {}`))
  it('a local export { foo } of an async function declaration', () =>
    clean(`async function foo() {}\nexport { foo }`))
  it('a local export { foo as bar } of an async const', () =>
    clean(`const foo = async () => 1\nexport { foo as bar }`))
  it('export default <identifier of a local async function>', () =>
    clean(`async function foo() {}\nexport default foo`))
  it('a VALUE re-export with a from clause: export { a } from "./a" (Next allows it; pinned safe by #1523)', () =>
    clean(`export { a } from './a'`))
  it('value re-exports: export { default } from, export { a as b } from', () => {
    clean(`export { default } from './x'`)
    clean(`export { a as b, c } from './x'`)
  })
  it('double-quoted directive', () => expect(hits(`"use server"\nexport async function f() {}`)).toEqual([]))
  it('directive preceded by comments and followed by more code', () =>
    expect(hits(`// header\n/* x */\n'use server'\n\nexport async function f() {}`)).toEqual([]))
})

describe('flagged exports in a use-server file', () => {
  it('the incident shape: export type { Foo } from "./types"', () => {
    const h = hits(US + `export type { Foo } from './types'`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(2)
    expect(h[0].reason).toMatch(/re-export/)
  })
  it('export { type Foo } from "./x"', () => flagged(`export { type Foo } from './x'`))
  it('export { type A, type B } from "./x": one hit per statement', () => flagged(`export { type A, type B } from './x'`))
  it('export { type A, b } from "./x": the type specifier is flagged, the value b is not (one hit)', () => flagged(`export { type A, b } from './x'`))
  it('export type * from / export type * as ns from', () => {
    flagged(`export type * from './x'`)
    flagged(`export type * as ns from './x'`)
  })
  it('export * from "./x"', () => flagged(`export * from './x'`))
  it('export * as ns from "./x"', () => flagged(`export * as ns from './x'`))
  it('a local type-only export: export type { T }', () => flagged(`type T = 1\nexport type { T }`))
  it('a local export { type T }', () => flagged(`type T = 1\nexport { type T }`))
  it('a local export { foo } of a NON-async function', () => flagged(`function foo() {}\nexport { foo }`))
  it('a local export { foo } of a const that is not a function', () => flagged(`const foo = 1\nexport { foo }`))
  it('a local export { foo } of an import (not declared in this file)', () =>
    flagged(`import { foo } from './x'\nexport { foo }`))
  it('a mixed export { a, b }: only the non-async name is the problem, flagged once', () =>
    flagged(`async function a() {}\nfunction b() {}\nexport { a, b }`))
  it('non-async export function', () => flagged(`export function f() {}`))
  it('export default function (non-async)', () => flagged(`export default function f() {}`))
  it('export const x = 1', () => flagged(`export const x = 1`))
  it('export let x = async () => 1 is fine but export let n = 0 is not', () => flagged(`export let n = 0`))
  it('export var v', () => flagged(`export var v = 'a'`))
  it('export const x = () => 1 (non-async arrow)', () => flagged(`export const x = () => 1`))
  it('export const x = function () {} (non-async function expression)', () => flagged(`export const x = function () {}`))
  it('export const x = someCall()', () => flagged(`export const x = make()`))
  it('one non-async declarator among async ones: export const a = async () => 1, b = 2', () =>
    flagged(`export const a = async () => 1, b = 2`))
  it('a call of an unknown wrapper: export const x = someWrapper(async () => 1)', () =>
    flagged(`export const x = someWrapper(async () => 1)`))
  it('an alias of a non-async function or of an import', () => {
    flagged(`function a() {}\nexport const b = a`)
    flagged(`import { a } from './a'\nexport const b = a`)
  })
  it('a destructuring export: export const { a } = obj', () => flagged(`export const { a } = obj`))
  it('export class', () => flagged(`export class C {}`))
  it('export enum', () => flagged(`export enum E { A }`))
  it('export const enum', () => flagged(`export const enum E { A }`))
  it('export namespace', () => flagged(`export namespace N { export const a = 1 }`))
  it('export default <non-async expression>', () => flagged(`export default { a: 1 }`))
  it('export default <non-async arrow>', () => flagged(`export default () => 1`))
  it('export default <identifier of a non-async function>', () => flagged(`function foo() {}\nexport default foo`))
  it('export default class', () => flagged(`export default class {}`))
  it('export = x', () => flagged(`const x = 1\nexport = x`))
  it('reports every violation, in source order, with 1-based line and a one-line reason', () => {
    const h = hits(US + `export const a = 1\nexport async function ok() {}\nexport class C {}\nexport type { T } from './t'`)
    expect(h.map((x) => x.line)).toEqual([2, 4, 5])
    for (const x of h) {
      expect(x.reason).not.toContain('\n')
      expect(x.reason.length).toBeGreaterThan(5)
      expect(x.code.length).toBeGreaterThan(0)
    }
  })
})

describe('scope: only files whose directive prologue holds use-server', () => {
  const body = `export type { Foo } from './types'\nexport const x = 1\nexport class C {}\nexport function f() {}`
  it('the same exports without the directive pass', () => expect(hits(body)).toEqual([]))
  it("a 'use client' file passes", () => expect(hits(`'use client'\n${body}`)).toEqual([]))
  it("'use server' that is not the first statement is out of scope", () =>
    expect(hits(`import x from './x'\n'use server'\n${body}`)).toEqual([]))
  it("'use server' as a later directive after another statement is out of scope", () =>
    expect(hits(`const a = 1\n'use server'\n${body}`)).toEqual([]))
  it("an inline function-level 'use server' is out of scope", () =>
    expect(hits(`export function Page() {\n  async function act() {\n    'use server'\n  }\n  return act\n}\nexport const x = 1`)).toEqual([]))
  it("'use server' after another directive ('use strict') is still in scope", () =>
    expect(hits(`'use strict'\n'use server'\nexport const value = 1`)).toHaveLength(1))
  it("'use server' first, then another directive: the exports after the prologue are still checked", () =>
    expect(hits(`'use server'\n'use strict'\nexport const value = 1\nexport async function ok() {}`)).toHaveLength(1))
  it("a string statement that merely contains the words is not the directive", () =>
    expect(hits(`'use server please'\n${body}`)).toEqual([]))
  it('a template literal is not the directive', () => expect(hits('`use server`\n' + body)).toEqual([]))
  it('works on .tsx and .js files too', () => {
    expect(hits(US + `export const x = 1`, 'a.tsx')).toHaveLength(1)
    expect(hits(US + `export const x = 1`, 'a.js')).toHaveLength(1)
    expect(hits(US + `export const x = 1`, 'a.mjs')).toHaveLength(1)
  })
})

describe('file discovery and scanning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'use-server-exports-'))
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app/bad.ts'), `'use server'\nexport type { A } from './a'\n`)
  writeFileSync(join(dir, 'app/good.ts'), `'use server'\nexport async function f() {}\n`)
  writeFileSync(join(dir, 'app/plain.ts'), `export const x = 1\n`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('scanTree reports the offending file with its line and counts the use-server files', () => {
    const r = scanTree(['app/bad.ts', 'app/good.ts', 'app/plain.ts'], dir) as {
      scanned: number
      useServerFiles: number
      hits: { file: string; line: number }[]
    }
    expect(r.scanned).toBe(3)
    expect(r.useServerFiles).toBe(2)
    expect(r.hits.map((h) => `${h.file}:${h.line}`)).toEqual(['app/bad.ts:2'])
  })
  it('scanTree names a tracked-but-missing file instead of throwing', () => {
    const r = scanTree(['app/gone.ts', 'app/good.ts'], dir) as { missing: string[]; hits: unknown[] }
    expect(r.missing).toEqual(['app/gone.ts'])
    expect(r.hits).toEqual([])
  })
  it('run() exits 1 on a violation, naming file:line and the reason', () => {
    const r = run(['app/bad.ts'], { explicit: true, cwd: dir }) as { code: number; out: string[]; err: string[] }
    expect(r.code).toBe(1)
    expect(r.err.join('\n')).toMatch(/app\/bad\.ts:2/)
    expect(r.err.join('\n')).toMatch(/re-export/)
  })
  it('run() exits 0 on a clean file', () => {
    const r = run(['app/good.ts', 'app/plain.ts'], { explicit: true, cwd: dir }) as { code: number; out: string[] }
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).toMatch(/use-server-exports guard/)
  })
  it('test files are not scanned', () => {
    expect((listSourceFiles() as string[]).some((f) => /__tests__\/|\.test\./.test(f))).toBe(false)
  })
})

describe('anti-blindness', () => {
  it('the self-test passes', () => expect(selfTest()).toBeNull())
  it('every directory is above its floor today, and a lost directory is flagged', () => {
    const all = listSourceFiles() as string[]
    expect(floorErrors(all, 999)).toEqual([])
    const errs = floorErrors(all.filter((f) => !f.startsWith('components/')), 999) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^components\/: only 0 file\(s\) scanned \(floor \d+\)/)
  })
  it('a listing with too few use-server files is flagged as blind', () => {
    const errs = floorErrors(listSourceFiles() as string[], 0) as string[]
    expect(errs.some((e) => /use server/.test(e))).toBe(true)
  })
  it('run() on the real tracked tree finds no violation', () => {
    const r = run(listSourceFiles() as string[]) as { code: number; err: string[] }
    expect(r.err.join('\n')).toBe('')
    expect(r.code).toBe(0)
  })
})

// ── the type re-export view (findTypeReExports), as shipped on main in #1523 ──────────────────────────────
type Res = { useServer: boolean; hits: { line: number; kind: string; code: string }[] }
const scan = (src: string, file = 'x.ts') => findTypeReExports(src, file) as Res
const SRV = `'use server'\n`

describe('flags a type re-export in a use-server module', () => {
  it('export type { X }', () => expect(scan(`${SRV}export type { A }`).hits).toHaveLength(1))
  it('export type { X } from', () => expect(scan(`${SRV}export type { A } from './a'`).hits).toHaveLength(1))
  it('export type * from', () => expect(scan(`${SRV}export type * from './a'`).hits).toHaveLength(1))
  it('export type * as ns from', () => expect(scan(`${SRV}export type * as ns from './a'`).hits).toHaveLength(1))
  it('export { type X }', () => {
    const r = scan(`${SRV}export { type A, b } from './a'`)
    expect(r.hits).toHaveLength(1)
    expect(r.hits[0].kind).toBe('type-specifier')
  })
  it('a double-quoted directive and a leading comment', () =>
    expect(scan(`// header\n"use server"\nexport type { A }`).hits).toHaveLength(1))
  it('a .tsx file', () => expect(scan(`${SRV}export type { A }`, 'x.tsx').hits).toHaveLength(1))
  it('reports the line of the statement', () => expect(scan(`${SRV}\nexport type { A }`).hits[0].line).toBe(3))
})

describe('leaves alone what is safe', () => {
  it('a plain type declaration', () => expect(scan(`${SRV}export type Foo = { a: 1 }`).hits).toHaveLength(0))
  it('an exported interface', () => expect(scan(`${SRV}export interface Foo { a: 1 }`).hits).toHaveLength(0))
  it('an exported async function', () => expect(scan(`${SRV}export async function act() {}`).hits).toHaveLength(0))
  it('a value re-export (not a type)', () => expect(scan(`${SRV}export { a } from './a'`).hits).toHaveLength(0))
  it('a type import', () => expect(scan(`${SRV}import type { A } from './a'`).hits).toHaveLength(0))
  it('a re-export in a use-client file', () => expect(scan(`'use client'\nexport type { A }`).hits).toHaveLength(0))
  it('a re-export in a file with no directive', () => {
    const r = scan(`export type { A } from './a'`)
    expect(r.useServer).toBe(false)
    expect(r.hits).toHaveLength(0)
  })
  it('a directive that is not first (after an import) is not a directive', () =>
    expect(scan(`import 'x'\n'use server'\nexport type { A }`).hits).toHaveLength(0))
  it('the text inside a comment or a string', () =>
    expect(scan(`${SRV}// export type { A }\nconst s = "export type { A }"`).hits).toHaveLength(0))
})

describe('the guard itself', () => {
  it('self-test passes', () => expect(selfTest()).toBeNull())
  it('scanning the tracked tree is clean and not blind', () => {
    const { useServerFiles, hits } = scanTree(listSourceFiles())
    expect(useServerFiles).toBeGreaterThanOrEqual(USE_SERVER_FLOOR)
    expect(hits).toEqual([])
  })
  it('explicit files skip the census floor', () => expect(run([], { explicit: true }).code).toBe(0))
  it('a listing that finds too few use-server files is exit 2 (blind)', () => expect(run([]).code).toBe(2))
})
