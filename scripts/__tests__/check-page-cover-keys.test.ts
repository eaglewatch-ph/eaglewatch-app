// Unit tests for scripts/check-page-cover-keys.mjs — the syntax-aware guard behind
// `npm run lint:page-cover-keys` (a window-capture key listener must stand down under
// the account-mismatch cover by calling isPageCovered() from lib/auth/page-cover).
//
// Pinned in BOTH directions: what must be flagged, and what must be left alone.
// A guard that reds on a document-level listener gets opted out until it is useless;
// a guard that misses `const w = window; w.addEventListener(...)` is a guard in name only.

import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findPageCoverKeys,
  scanTree,
  selfTest,
  listSourceFiles,
  floorErrors,
  run,
  DIR_FLOORS,
} from '../check-page-cover-keys.mjs'

type Hit = { line: number; col: number; kind: string; code: string }
const hits = (src: string, file = 'components/x.tsx') => findPageCoverKeys(src, file) as Hit[]

const IMPORT = `import { isPageCovered } from '@/lib/auth/page-cover'\n`
const GUARDED = `(e: KeyboardEvent) => { if (isPageCovered()) return; if (e.key === 'Escape') close() }`

describe('flags a window-capture key listener that never asks isPageCovered()', () => {
  it('window + true', () => {
    const h = hits(`window.addEventListener('keydown', (e) => { close() }, true)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('no-guard')
  })
  it('window + { capture: true }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { capture: true })`)).toHaveLength(1))
  it('window + { capture: true, passive: true }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { passive: true, capture: true })`)).toHaveLength(1))
  it('globalThis', () =>
    expect(hits(`globalThis.addEventListener('keydown', (e) => { close() }, true)`)).toHaveLength(1))
  it('self', () => expect(hits(`self.addEventListener('keydown', (e) => { close() }, true)`)).toHaveLength(1))
  it('a cast window', () =>
    expect(hits(`;(window as any).addEventListener('keydown', (e) => { close() }, true)`)).toHaveLength(1))
  it("window['addEventListener']", () =>
    expect(hits(`window['addEventListener']('keydown', (e) => { close() }, true)`)).toHaveLength(1))
  it('document.defaultView', () =>
    expect(hits(`document.defaultView?.addEventListener('keydown', (e) => { close() }, true)`)).toHaveLength(1))
  it('an alias: const w = window', () => {
    const h = hits(`const w = window\nw.addEventListener('keydown', (e) => { close() }, true)`)
    expect(h).toHaveLength(1)
    expect(h[0].line).toBe(2)
  })
  it('keyup', () => expect(hits(`window.addEventListener('keyup', (e) => { close() }, true)`)).toHaveLength(1))
  it('keypress', () => expect(hits(`window.addEventListener('keypress', (e) => { close() }, true)`)).toHaveLength(1))
  it('a non-literal capture option is unresolvable, so flagged', () => {
    const h = hits(`window.addEventListener('keydown', (e) => { close() }, opts)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('no-guard')
  })
  it('a non-literal capture value inside the options object', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { capture })`)).toHaveLength(1))
  it('an options object with a spread', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { ...base })`)).toHaveLength(1))
  it('a non-literal capture value: { capture: flag }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { capture: flag })`)).toHaveLength(1))
  it("a computed string-literal key: { ['capture']: true }", () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { ['capture']: true })`)).toHaveLength(1))
  it('a computed template-literal key: { [`capture`]: true }', () =>
    expect(hits('window.addEventListener(\'keydown\', (e) => { close() }, { [`capture`]: true })')).toHaveLength(1))
  it('an unresolvable computed key: { [key]: true }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { [key]: true })`)).toHaveLength(1))
  it('a spread of a variable: { ...opts }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { ...opts })`)).toHaveLength(1))
  it('a spread after other options: { passive: true, ...rest }', () =>
    expect(hits(`window.addEventListener('keydown', (e) => { close() }, { passive: true, ...rest })`)).toHaveLength(1))
  it('each computed/spread capture form is clean once the listener calls the imported isPageCovered()', () => {
    for (const opt of ["{ ['capture']: true }", '{ [key]: true }', '{ ...opts }', '{ passive: true, ...rest }']) {
      expect(hits(IMPORT + `window.addEventListener('keydown', ${GUARDED}, ${opt})`), opt).toEqual([])
    }
  })
  it('a non-literal event type is unresolvable, so flagged', () =>
    expect(hits(`window.addEventListener(type, (e) => { close() }, true)`)).toHaveLength(1))
  it('a template event type with a substitution', () =>
    expect(hits('window.addEventListener(`key${kind}`, (e) => { close() }, true)')).toHaveLength(1))
  it('a listener that cannot be resolved to a body: a prop', () => {
    const h = hits(`export function f({ onKey }: any) { window.addEventListener('keydown', onKey, true) }`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('a listener that cannot be resolved: a member expression', () => {
    const h = hits(`window.addEventListener('keydown', this.onKey, true)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('a lone spread call: window.addEventListener(...args)', () => {
    const h = hits(`const a = ['keydown', (e) => close(), true] as const\nwindow.addEventListener(...a)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('a listener bound to a parameter, even when a module const of the same name exists', () => {
    const h = hits(
      IMPORT + `const onKey = ${GUARDED}\nexport function f(onKey: any) { window.addEventListener('keydown', onKey, true) }`,
    )
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('a handler whose isPageCovered() call is only in a nested callback does not stand the handler down', () =>
    expect(
      hits(IMPORT + `window.addEventListener('keydown', (e) => { setTimeout(() => { if (isPageCovered()) return }) }, true)`),
    ).toHaveLength(1))
  it('a handler that references isPageCovered without calling it', () =>
    expect(hits(IMPORT + `window.addEventListener('keydown', (e) => { const f = isPageCovered; close() }, true)`)).toHaveLength(1))
  it('reports every site, in source order', () => {
    const h = hits(
      `window.addEventListener('keydown', (e) => {}, true)\nwindow.addEventListener('keyup', (e) => {}, true)`,
    )
    expect(h.map((x) => x.line)).toEqual([1, 2])
  })
  it('reports 1-based line and column and the code line', () => {
    const h = hits(`const a = 1\n  window.addEventListener('keydown', (e) => {}, true)`)
    expect(h[0].line).toBe(2)
    expect(h[0].col).toBe(3)
    expect(h[0].code).toContain("addEventListener('keydown'")
  })
})

describe('R2-F1: the bare global call and the .call/.apply/.bind spellings are not skipped', () => {
  it('a bare global addEventListener(...) with an unguarded inline handler', () => {
    const h = hits(`addEventListener('keydown', (e) => { close() }, true)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('no-guard')
  })
  it('a bare global call is clean once the handler calls the imported isPageCovered()', () =>
    expect(hits(IMPORT + `addEventListener('keydown', ${GUARDED}, true)`)).toEqual([]))
  it('a bare global call in the bubble phase, or for another event, is left alone', () => {
    expect(hits(`addEventListener('keydown', (e) => { close() })`)).toEqual([])
    expect(hits(`addEventListener('click', (e) => { close() }, true)`)).toEqual([])
  })
  it('a bare call to a locally declared addEventListener is not the global one', () => {
    expect(hits(`function addEventListener(a: string, b: unknown, c: boolean) {}\naddEventListener('keydown', (e) => { close() }, true)`)).toEqual([])
    expect(hits(`export function f(addEventListener: any) { addEventListener('keydown', (e) => { close() }, true) }`)).toEqual([])
  })
  it('window.addEventListener.call(window, ...) is reported as unresolved-listener', () => {
    const h = hits(`window.addEventListener.call(window, 'keydown', (e) => { close() }, true)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('window.addEventListener.apply(window, args) is reported as unresolved-listener', () => {
    const h = hits(`const args: any = ['keydown', (e: Event) => close(), true]\nwindow.addEventListener.apply(window, args)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('window.addEventListener.bind(window) is reported as unresolved-listener', () => {
    const h = hits(`const add = window.addEventListener.bind(window)`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('unresolved-listener')
  })
  it('the bracket and bare spellings of .call are reported too', () => {
    expect(hits(`window['addEventListener'].call(window, 'keydown', fn, true)`)).toHaveLength(1)
    expect(hits(`addEventListener.call(window, 'keydown', fn, true)`)).toHaveLength(1)
  })
  it('.call on a document receiver or a shadowed window is left alone', () => {
    expect(hits(`document.addEventListener.call(document, 'keydown', fn, true)`)).toEqual([])
    expect(hits(`export function f(window: any) { window.addEventListener.call(window, 'keydown', fn, true) }`)).toEqual([])
  })
  it('an opt-out comment covers the .call form', () => {
    expect(hits(`// page-cover-ok: self-test decoy\nwindow.addEventListener.call(window, 'keydown', fn, true)`)).toEqual([])
    expect(hits(`// page-cover-ok\nwindow.addEventListener.call(window, 'keydown', fn, true)`).map((h) => h.kind)).toEqual(['bad-opt-out'])
  })
})

describe('leaves a guarded or out-of-scope listener alone', () => {
  it('an inline arrow that calls the imported isPageCovered()', () =>
    expect(hits(IMPORT + `window.addEventListener('keydown', ${GUARDED}, true)`)).toEqual([]))
  it('a function expression listener', () =>
    expect(
      hits(IMPORT + `window.addEventListener('keydown', function (e) { if (isPageCovered()) return }, true)`),
    ).toEqual([]))
  it('a const arrow handler, resolved by name', () =>
    expect(
      hits(IMPORT + `export function f() { const onKey = ${GUARDED}\n window.addEventListener('keydown', onKey, true) }`),
    ).toEqual([]))
  it('a function declaration handler, resolved by name', () =>
    expect(
      hits(
        IMPORT +
          `export function f() { window.addEventListener('keydown', onKey, true)\n function onKey(e: KeyboardEvent) { if (isPageCovered()) return } }`,
      ),
    ).toEqual([]))
  it('a handler wrapped in useCallback', () =>
    expect(
      hits(IMPORT + `const onKey = useCallback(${GUARDED}, [])\nwindow.addEventListener('keydown', onKey, true)`),
    ).toEqual([]))
  it('an alias of the handler', () =>
    expect(hits(IMPORT + `const onKey = ${GUARDED}\nconst h = onKey\nwindow.addEventListener('keydown', h, true)`)).toEqual([]))
  it('an aliased import: import { isPageCovered as covered }', () =>
    expect(
      hits(
        `import { isPageCovered as covered } from '@/lib/auth/page-cover'\nwindow.addEventListener('keydown', (e) => { if (covered()) return }, true)`,
      ),
    ).toEqual([]))
  it('a namespace import call', () =>
    expect(
      hits(
        `import * as cover from '@/lib/auth/page-cover'\nwindow.addEventListener('keydown', (e) => { if (cover.isPageCovered()) return }, true)`,
      ),
    ).toEqual([]))
  it('a relative import of lib/auth/page-cover', () =>
    expect(
      hits(
        `import { isPageCovered } from '../lib/auth/page-cover'\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)`,
        'components/x.tsx',
      ),
    ).toEqual([]))
  it('an alias of window with a guarded handler', () =>
    expect(hits(IMPORT + `const w = window\nw.addEventListener('keydown', ${GUARDED}, true)`)).toEqual([]))
  it('document capture is not flagged (the cover runs first)', () =>
    expect(hits(`document.addEventListener('keydown', (e) => { close() }, true)`)).toEqual([]))
  it('document.body capture is not flagged', () =>
    expect(hits(`document.body.addEventListener('keydown', (e) => { close() }, true)`)).toEqual([]))
  it('an element capture is not flagged', () =>
    expect(hits(`node.addEventListener('keydown', (e) => { close() }, { capture: true })`)).toEqual([]))
  it('a window listener that is not capture: absent, false, {}, { capture: false }, { passive: true }', () => {
    for (const opt of ['', ', false', ', {}', ', { capture: false }', ', { passive: true }']) {
      expect(hits(`window.addEventListener('keydown', (e) => { close() }${opt})`), opt).toEqual([])
    }
  })
  it("a computed key that is not capture: { ['capture']: false }, { ['passive']: true }", () => {
    for (const opt of ["{ ['capture']: false }", "{ ['passive']: true }"]) {
      expect(hits(`window.addEventListener('keydown', (e) => { close() }, ${opt})`), opt).toEqual([])
    }
  })
  it('an unrelated event type', () => {
    expect(hits(`window.addEventListener('resize', (e) => { close() }, true)`)).toEqual([])
    expect(hits(`window.addEventListener('click', (e) => { close() }, true)`)).toEqual([])
  })
  it('removeEventListener is never flagged', () => {
    expect(hits(`window.removeEventListener('keydown', onKey, true)`)).toEqual([])
    expect(hits(`window.removeEventListener(type, onKey, { capture: true })`)).toEqual([])
  })
  it('a shadowed window is not the global object', () =>
    expect(hits(`export function f(window: Foo) { window.addEventListener('keydown', (e) => {}, true) }`)).toEqual([]))
  it('an alias that is not the global object', () =>
    expect(hits(`const w = makeThing()\nw.addEventListener('keydown', (e) => {}, true)`)).toEqual([]))
  it('text in a comment or string is not a call', () =>
    expect(hits(`// window.addEventListener('keydown', f, true)\nconst s = "window.addEventListener('keydown', f, true)"`)).toEqual([]))
})

describe('isPageCovered must be the real import', () => {
  it('a locally defined isPageCovered does not count', () => {
    const h = hits(
      `function isPageCovered() { return false }\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)`,
    )
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('no-guard')
  })
  it('an isPageCovered imported from some other module does not count', () =>
    expect(
      hits(
        `import { isPageCovered } from '@/lib/other'\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)`,
      ),
    ).toHaveLength(1))
  it('another export of page-cover does not count', () =>
    expect(
      hits(
        `import { PAGE_COVER_ATTR } from '@/lib/auth/page-cover'\nwindow.addEventListener('keydown', (e) => { if (PAGE_COVER_ATTR) return }, true)`,
      ),
    ).toHaveLength(1))
  it('a relative path that is not lib/auth/page-cover does not count', () =>
    expect(
      hits(
        `import { isPageCovered } from './page-cover'\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)`,
        'components/x.tsx',
      ),
    ).toHaveLength(1))
  it('a relative path that resolves to lib/auth/page-cover from another directory does count', () =>
    expect(
      hits(
        `import { isPageCovered } from '../page-cover'\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)`,
        'lib/auth/sub/x.ts',
      ),
    ).toEqual([]))
})

describe('the opt-out comment', () => {
  const CALL = `window.addEventListener('keydown', (e) => { close() }, true)`
  it('a reasoned marker on the line above clears the site', () =>
    expect(hits(`// page-cover-ok: this is the cover itself\n${CALL}`)).toEqual([]))
  it('a reasoned marker above the enclosing statement clears the site', () =>
    expect(hits(`// page-cover-ok: the cover\nconst off = (() => {\n  return 1 })(), x = ${CALL}`)).toEqual([]))
  it('the marker also clears an unresolvable type or listener', () => {
    expect(hits(`// page-cover-ok: reason\nwindow.addEventListener(type, onKey, opts)`)).toEqual([])
  })
  it('a bare marker without a reason is itself a finding', () => {
    const h = hits(`// page-cover-ok\n${CALL}`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('bad-opt-out')
  })
  it('a bare marker with a colon but no reason is a finding', () => {
    const h = hits(`// page-cover-ok:   \n${CALL}`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('bad-opt-out')
  })
  it('a marker two lines above does not count', () =>
    expect(hits(`// page-cover-ok: far away\nconst a = 1\n${CALL}`)).toHaveLength(1))
  it('a marker inside a string or trailing code is not a marker', () =>
    expect(hits(`const s = 1 // page-cover-ok: trailing\n${CALL}`)).toHaveLength(1))
})

describe('a tracked file that is missing on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-cover-keys-'))
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app/bad.tsx'), `window.addEventListener('keydown', (e) => {}, true)`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('scanTree skips it, still scans the rest, and names it', () => {
    const r = scanTree(['app/gone.tsx', 'app/bad.tsx'], dir) as { hits: unknown[]; missing: string[]; scanned: number }
    expect(r.missing).toEqual(['app/gone.tsx'])
    expect(r.hits).toHaveLength(1)
    expect(r.scanned).toBe(1)
  })
  it('run() reports it in one line instead of an ENOENT stack, and does not fail the run', () => {
    const r = run(['app/__deleted_but_tracked__.tsx'], { explicit: true }) as { code: number; out: string[] }
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).toMatch(/skipped 1 tracked file\(s\) missing on disk: app\/__deleted_but_tracked__\.tsx/)
  })
})

describe('the anti-blindness self-test', () => {
  it('passes: exact expected hits, none for the decoys', () => {
    expect(selfTest()).toBeNull()
  })
})

describe('census floors are per directory', () => {
  const all = listSourceFiles() as string[]
  it('every directory is above its floor today', () => expect(floorErrors(all)).toEqual([]))
  it('a listing that lost components/ is flagged even with app/ and lib/ intact', () => {
    const errs = floorErrors(all.filter((f) => !f.startsWith('components/'))) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^components\/: only 0 file\(s\) scanned \(floor \d+\)/)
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
    const r = run(['components/ui/lazy-dialog.tsx'], { explicit: true }) as { code: number }
    expect(r.code).toBe(0)
  })
})

describe('the real tree', () => {
  const tree = scanTree() as { scanned: number; hits: Array<{ file: string }> }
  const MUST_PASS = [
    'components/ui/lazy-dialog.tsx',
    'app/dashboard/admin/reports/post-inspections/compliance/AmendDialog.tsx',
    'app/dashboard/admin/reports/post-inspections/compliance/CellBulkBar.tsx',
    'components/auth/SessionExpiryGuard.tsx',
  ]
  it('is clean', () => expect(tree.hits).toEqual([]))
  it('scans the whole tree (census floor)', () => expect(tree.scanned).toBeGreaterThanOrEqual(500))
  it('actually scans the files that register window-capture key listeners (a rename cannot pass vacuously)', () => {
    const listed = listSourceFiles() as string[]
    for (const f of MUST_PASS) expect(listed, f).toContain(f)
  })
  it('does see the window-capture listeners in those files (the guard is not blind to them)', () => {
    // Strip the guard: without isPageCovered the lazy dialog's capture listener must be flagged.
    const src = readFileSync('components/ui/lazy-dialog.tsx', 'utf8').replace(/isPageCovered\(\)/g, 'false')
    expect(findPageCoverKeys(src, 'components/ui/lazy-dialog.tsx').length).toBeGreaterThanOrEqual(1)
  })
})

describe('the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-cover-keys-cli-'))
  mkdirSync(join(dir, 'components'))
  writeFileSync(join(dir, 'components/bad.tsx'), `window.addEventListener('keydown', (e) => {}, true)\n`)
  writeFileSync(
    join(dir, 'components/good.tsx'),
    `import { isPageCovered } from '@/lib/auth/page-cover'\nwindow.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)\n`,
  )
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [join(process.cwd(), 'scripts/check-page-cover-keys.mjs'), ...args], {
      cwd: dir,
      encoding: 'utf8',
    })

  it('exits 1 and names the site on a findings fixture', () => {
    const r = cli('components/bad.tsx')
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/components\/bad\.tsx:1:1/)
    expect(r.stderr).toMatch(/isPageCovered/)
  })
  it('exits 0 on a clean fixture', () => expect(cli('components/good.tsx').status).toBe(0))
  it('exits 0 on the real tree', () => {
    const r = spawnSync(process.execPath, ['scripts/check-page-cover-keys.mjs'], { cwd: process.cwd(), encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/page-cover-keys guard: \d+ files scanned/)
  })
})
