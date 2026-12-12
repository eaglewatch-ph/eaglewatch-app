// Unit tests for scripts/check-native-confirm.mjs — the syntax-aware guard behind
// `npm run lint:native-confirm` (F6: no native browser confirm() in app code;
// use components/ConfirmActionDialog).
//
// Every mechanism is pinned in BOTH directions: what the guard must flag, and
// what it must still leave alone. A guard that reds on a component's own local
// `function confirm()` gets sprinkled with opt-outs until it is useless; a
// guard that cannot see `window['confirm']` is a guard in name only.

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findNativeConfirms,
  scanTree,
  selfTest,
  listSourceFiles,
  floorErrors,
  run,
  DIR_FLOORS,
} from '../check-native-confirm.mjs'

type Hit = { line: number; col: number; kind: string; code: string }
const hits = (src: string, file = 'x.tsx') => findNativeConfirms(src, file) as Hit[]

describe('flags native confirm in every spelling', () => {
  it('a bare confirm(...) with no lexical binding', () => {
    const h = hits(`export function f() { if (!confirm('x')) return }`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('bare')
  })
  it('window.confirm(...)', () => expect(hits(`window.confirm('x')`)).toHaveLength(1))
  it('globalThis.confirm(...)', () => expect(hits(`globalThis.confirm('x')`)).toHaveLength(1))
  it('self.confirm(...)', () => expect(hits(`self.confirm('x')`)).toHaveLength(1))
  it("window['confirm'](...)", () => expect(hits(`window['confirm']('x')`)).toHaveLength(1))
  it('window.confirm with a newline before the paren', () =>
    expect(hits(`window.confirm\n  ('x')`)).toHaveLength(1))
  it('window.confirm with a space before the paren', () =>
    expect(hits(`window.confirm ('x')`)).toHaveLength(1))
  it('an aliased reference that is never called: const c = window.confirm', () => {
    const h = hits(`const c = window.confirm\nc('x')`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(1)
  })
  it('an element-access reference that is never called', () =>
    expect(hits(`const c = globalThis['confirm']`)).toHaveLength(1))
  it('a cast window: (window as any).confirm(...)', () =>
    expect(hits(`;(window as any).confirm('x')`)).toHaveLength(1))
  it('an optional call: confirm?.(...)', () => expect(hits(`confirm?.('x')`)).toHaveLength(1))
  it('a destructured const { confirm } = window — flagged at the destructuring, once', () => {
    const h = hits(`const { confirm } = window\nconfirm('x')`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(1)
    expect(h[0].kind).toBe('destructured')
  })
  it('a renamed destructure: const { confirm: ask } = window', () => {
    const h = hits(`const { confirm: ask } = globalThis\nask('x')`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('destructured')
  })
  it('a destructure from self', () =>
    expect(hits(`const { confirm } = self`)).toHaveLength(1))
  it('works in a plain .ts file (no JSX parsing)', () =>
    expect(hits(`export const ok = () => confirm('x')`, 'lib/x.ts')).toHaveLength(1))
})

describe('flags an unresolved confirm used as a VALUE, not only a call', () => {
  const one = (src: string, kind = 'value') => {
    const h = hits(src)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe(kind)
    return h[0]
  }
  it('an alias: const ask = confirm', () => expect(one(`const ask = confirm`).col).toBe(13))
  it('passed as an argument: setTimeout(confirm)', () => one(`setTimeout(confirm, 10)`))
  it('the comma-operator call: (0, confirm)(...)', () => one(`;(0, confirm)('x')`))
  it('an object shorthand { confirm } with no local binding', () => one(`const o = { confirm }`))
  it('a property value: { ask: confirm }', () => one(`const o = { ask: confirm }`))
  it('a JSX expression: onClick={confirm}', () => one(`const a = <b onClick={confirm} />`))
  it('a conditional branch', () => one(`const f = ok ? confirm : null`))
  it('a parenthesised callee is still reported as a call, once', () => one(`;(confirm)('x')`, 'bare'))
})

describe('does not flag a confirm that is a name, a key, a type, or a local', () => {
  const clean = (src: string) => expect(hits(src)).toEqual([])
  it('declaring names: const / function / parameter / class', () => {
    clean(`const confirm = 1`)
    clean(`function confirm() {}`)
    clean(`const f = (confirm: boolean) => confirm`)
    clean(`class confirm {}`)
  })
  it('a destructured binding name and its key', () => {
    clean(`const { confirm } = useDialog()`)
    clean(`const { confirm: ask } = useDialog()`)
  })
  it('a property name: x.confirm / x?.confirm', () => {
    clean(`const a = x.confirm`)
    clean(`const a = x?.confirm`)
  })
  it('an object key, shorthand method or class member named confirm', () => {
    clean(`const o = { confirm: 1 }`)
    clean(`const o = { confirm() {} }`)
    clean(`class A { confirm = 1; static confirm = 2 }`)
  })
  it('a shorthand { confirm } where confirm is a local binding', () =>
    clean(`const confirm = () => true\nconst o = { confirm }`))
  it('a resolved value use: a parameter passed along', () =>
    clean(`function run(confirm: () => void) { setTimeout(confirm) }`))
  it('type positions: typeof type, member signature, interface, type literal', () => {
    clean(`type T = typeof confirm`)
    clean(`interface I { confirm(): void; confirm2: () => void }`)
    clean(`let t: { confirm: () => void }`)
  })
  it('import / export specifiers of a local', () => {
    clean(`import { confirm } from './d'\nexport { confirm }`)
    clean(`import { confirm as ask } from './d'`)
    clean(`const x = 1\nexport { x as confirm }`)
  })
  it('a JSX attribute name', () => clean(`const a = <Dialog confirm="Delete" />`))
  it('a label', () => clean(`confirm: for (;;) { break confirm }`))
})

describe('leaves text that is not a call alone', () => {
  it('a line comment', () => expect(hits(`// confirm('x')\nconst a = 1`)).toEqual([]))
  it('a JSDoc comment', () => expect(hits(`/**\n * confirm()\n */\nconst a = 1`)).toEqual([]))
  it('a string literal', () => expect(hits(`const s = 'confirm('`)).toEqual([]))
  it('a template literal that nests an expression', () =>
    expect(hits('const s = `${\'a\'} confirm(`')).toEqual([]))
  it('JSX text', () => expect(hits(`export const A = () => <p>confirm(</p>`)).toEqual([]))
})

describe('lexical resolution: a local binding is not the browser dialog', () => {
  it('a local function confirm() called inside its own component', () => {
    expect(
      hits(`
export function Modal() {
  function confirm() { return 1 }
  return <button onClick={() => confirm()}>ok</button>
}`),
    ).toEqual([])
  })
  it('an async local function confirm(note)', () =>
    expect(hits(`function C() {\n  async function confirm(n: string) {}\n  void confirm('a')\n}`)).toEqual([]))
  it('a SIBLING component in the same file calling bare confirm() IS flagged', () => {
    const h = hits(`
function Local() {
  function confirm() {}
  return <b onClick={confirm} onBlur={() => confirm()} />
}
function Sibling() {
  return <button onClick={() => { if (confirm('Sure?')) go() }}>x</button>
}`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(7)
  })
  it('a parameter named confirm called inside its function', () =>
    expect(hits(`function run(confirm: (m: string) => boolean) { return confirm('x') }`)).toEqual([]))
  it('an arrow-function parameter', () =>
    expect(hits(`const run = (confirm: () => void) => confirm()`)).toEqual([]))
  it('a destructured parameter', () =>
    expect(hits(`function run({ confirm }: { confirm: () => void }) { confirm() }`)).toEqual([]))
  it('a variable binding: const confirm = ...', () =>
    expect(hits(`const confirm = () => true\nconfirm()`)).toEqual([]))
  it('a destructured variable binding from something other than window', () =>
    expect(hits(`const { confirm } = useDialog()\nconfirm('x')`)).toEqual([]))
  it('an import binding (named, default, namespace alias)', () => {
    expect(hits(`import { confirm } from './dialog'\nconfirm('x')`)).toEqual([])
    expect(hits(`import confirm from './dialog'\nconfirm('x')`)).toEqual([])
    expect(hits(`import { ask as confirm } from './dialog'\nconfirm('x')`)).toEqual([])
  })
  it('a catch-clause binding and a for-of binding', () => {
    expect(hits(`try {} catch (confirm) { confirm() }`)).toEqual([])
    expect(hits(`for (const confirm of fns) { confirm() }`)).toEqual([])
  })
  it('a class declaration named confirm', () =>
    expect(hits(`class confirm {}\nnew confirm()\nconfirm()`)).toEqual([])) // lexically bound
  it('a hoisted var in a nested block of the same function', () =>
    expect(hits(`function f() { if (x) { var confirm = g }\n confirm() }`)).toEqual([]))
  it('a binding declared in a NESTED function does not cover the outer scope', () => {
    const h = hits(`
function outer() {
  function inner() { const confirm = () => 1; return confirm() }
  return confirm('x')
}`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(4)
  })
  it('a block-scoped binding does not leak out of its block', () => {
    const h = hits(`{ const confirm = () => 1; confirm() }\nconfirm('x')`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(2)
  })
  it('a binding in a sibling function does not cover this one', () => {
    const h = hits(`function a(confirm: () => void) { confirm() }\nfunction b() { confirm('x') }`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(2)
  })
})

describe('unrelated names', () => {
  it('onConfirm()', () => expect(hits(`onConfirm()`)).toEqual([]))
  it('x.confirm()', () => expect(hits(`x.confirm()`)).toEqual([]))
  it('dialog.confirm()', () => expect(hits(`dialog.confirm('x')`)).toEqual([]))
  it('this.confirm()', () => expect(hits(`class A { m() { this.confirm() } }`)).toEqual([]))
  it('window.confirmed / window.onConfirm', () => {
    expect(hits(`window.confirmed()`)).toEqual([])
    expect(hits(`window.onConfirm()`)).toEqual([])
  })
  it('an object key or method named confirm', () => {
    expect(hits(`const o = { confirm: 1, confirm2() {} }`)).toEqual([])
    expect(hits(`const o = { confirm() {} }`)).toEqual([])
  })
  it('a JSX attribute named confirm', () =>
    expect(hits(`const a = <Dialog confirm="Delete" />`)).toEqual([]))
})

describe('flags confirm reached through an alias of the global object', () => {
  const one = (src: string, kind = 'member') => {
    const h = hits(src)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe(kind)
    return h[0]
  }
  it('const w = window; w.confirm()', () => expect(one(`const w = window\nw.confirm('x')`).line).toBe(2))
  it("const g = globalThis; g['confirm']()", () => one(`const g = globalThis\ng['confirm']('x')`))
  it('an alias of self, let and var too', () => {
    one(`let s = self\ns.confirm('x')`)
    one(`var s = self\ns.confirm('x')`)
  })
  it('a cast alias: const w = window as any', () => one(`const w = window as any\nw.confirm('x')`))
  it('an alias of an alias', () => one(`const a = window\nconst b = a\nb.confirm('x')`))
  it('an alias declared in an outer scope, used inside a function', () =>
    one(`const w = window\nfunction f() { return w.confirm('x') }`))
  it('an alias used as a value (not called): const c = w.confirm', () => one(`const w = window\nconst c = w.confirm`))
  it('a destructure from the alias: const { confirm } = w', () =>
    one(`const w = window\nconst { confirm } = w\nconfirm('x')`, 'destructured'))
  it('document.defaultView.confirm()', () => one(`document.defaultView.confirm('x')`))
  it('document.defaultView?.confirm() and window.document.defaultView', () => {
    one(`document.defaultView?.confirm('x')`)
    one(`window.document.defaultView.confirm('x')`)
  })
  it("document['defaultView']['confirm']()", () => one(`document['defaultView']['confirm']('x')`))
  it('an alias of document.defaultView: const w = document.defaultView', () =>
    one(`const w = document.defaultView\nw!.confirm('x')`))
})

describe('an alias that is not the global object is left alone', () => {
  const clean = (src: string) => expect(hits(src)).toEqual([])
  it('a variable bound to something else', () => clean(`const w = useDialog()\nw.confirm('x')`))
  it('a parameter that shadows the alias', () =>
    clean(`const w = window\nfunction f(w: { confirm(): void }) { w.confirm() }`))
  it('a block-local rebinding that shadows the alias', () =>
    clean(`const w = window\nfunction f() { const w = dialog; w.confirm() }`))
  it('an alias used only for something else', () => clean(`const w = window\nw.alert('x')`))
  it('document.defaultView.alert / document.body.confirm', () => {
    clean(`document.defaultView.alert('x')`)
    clean(`document.body.confirm('x')`)
  })
  it('mutually-recursive initialisers do not hang the scanner', () => clean(`const a = b\nconst b = a\na.confirm('x')`))
})

describe('flags confirm used as a value inside a class heritage clause', () => {
  it('class A extends mixin(confirm) {}', () => {
    const h = hits(`class A extends mixin(confirm) {}`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('value')
  })
  it('class A extends confirm {}', () => expect(hits(`class A extends confirm {}`)).toHaveLength(1))
  it('a class expression: const A = class extends mixin(confirm) {}', () =>
    expect(hits(`const A = class extends mixin(confirm) {}`)).toHaveLength(1))
  it('a bound confirm in the heritage is fine', () =>
    expect(hits(`const confirm = base\nclass A extends mixin(confirm) {}`)).toEqual([]))
  it('implements / interface extends are type positions and stay clean', () => {
    expect(hits(`class A implements confirm {}`)).toEqual([])
    expect(hits(`interface I extends confirm {}`)).toEqual([])
  })
})

describe('a tracked file that is missing on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-confirm-'))
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app/ok.tsx'), `export const a = () => confirm('x')`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('scanTree skips it, still scans the rest, and names it', () => {
    const r = scanTree(['app/gone.tsx', 'app/ok.tsx'], dir) as { hits: unknown[]; missing: string[] }
    expect(r.missing).toEqual(['app/gone.tsx'])
    expect(r.hits).toHaveLength(1)
  })
  it('run() reports it in one line instead of an ENOENT stack, and does not fail the run', () => {
    const r = run(['app/__deleted_but_tracked__.tsx'], { explicit: true }) as { code: number; out: string[]; err: string[] }
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).toMatch(/skipped 1 tracked file\(s\) missing on disk: app\/__deleted_but_tracked__\.tsx/)
    expect(r.out.every((l) => !l.includes('\n'))).toBe(true)
  })
})

describe('the anti-blindness self-test', () => {
  it('passes, and covers the alias and defaultView spellings', () => {
    expect(selfTest()).toBeNull()
  })
})

describe('reporting', () => {
  it('reports 1-based line and column matching the fixture', () => {
    const h = hits(`const a = 1\n\n  if (confirm('x')) a++`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(3)
    expect(h[0].col).toBe(7)
    expect(h[0].code).toContain("confirm('x')")
  })
  it('reports every site, in source order', () => {
    const h = hits(`confirm('a')\nwindow.confirm('b')\nconfirm('c')`)
    expect(h.map((x) => x.line)).toEqual([1, 2, 3])
  })
})

describe('census floors are per directory', () => {
  const all = listSourceFiles() as string[]

  it('every directory is above its floor today', () => {
    expect(floorErrors(all)).toEqual([])
  })
  it('a listing that lost components/ is flagged, even with app/ and lib/ intact', () => {
    const errs = floorErrors(all.filter((f) => !f.startsWith('components/'))) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^components\/: only 0 file\(s\) scanned \(floor \d+\)/)
  })
  it('a listing that lost app/ is flagged, and a single total would not have caught it', () => {
    const noApp = all.filter((f) => !f.startsWith('app/'))
    expect(noApp.length).toBeGreaterThan(500)
    expect((floorErrors(noApp) as string[])[0]).toMatch(/^app\//)
  })
  it('hooks/ has a floor of at least 1 so losing it fails too', () => {
    expect(DIR_FLOORS.hooks).toBeGreaterThanOrEqual(1)
    expect(floorErrors(all.filter((f) => !f.startsWith('hooks/')))).toHaveLength(1)
  })
  it('run() exits 2 with a clear message when a floor is missed', () => {
    const r = run(all.filter((f) => !f.startsWith('components/'))) as { code: number; err: string[] }
    expect(r.code).toBe(2)
    expect(r.err.join('\n')).toMatch(/almost certainly blind[\s\S]*components\//)
  })
  it('run() skips the floors when files are passed explicitly', () => {
    const r = run(['components/ConfirmActionDialog.tsx'], { explicit: true }) as { code: number }
    expect(r.code).toBe(0)
  })
})

describe('the real tree', () => {
  const LOCAL_DEFINITIONS = [
    'PromoteGuardModal.tsx',
    'GeocodingClient.tsx',
    'AllStreamsDashboard.tsx',
    'CellBulkBar.tsx',
    'DetachmentBubblePicker.tsx',
    'FixDqDialog.tsx', // also defines a local confirm(); same rule
  ]
  const tree = scanTree() as { scanned: number; hits: Array<{ file: string }> }

  it('scans the whole tree (census floor)', () => {
    expect(tree.scanned).toBeGreaterThanOrEqual(500)
  })
  it('actually scans every local-definition file (a rename cannot pass vacuously)', () => {
    const listed = listSourceFiles() as string[]
    for (const name of LOCAL_DEFINITIONS) {
      expect(listed.filter((f) => f.endsWith('/' + name)), name).toHaveLength(1)
    }
  })
  it('never flags the files that define their own local confirm()', () => {
    const flagged = tree.hits.map((h) => h.file)
    for (const name of LOCAL_DEFINITIONS) {
      expect(flagged.filter((f) => f.endsWith('/' + name))).toEqual([])
    }
  })
})
