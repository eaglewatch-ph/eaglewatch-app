// Unit tests for scripts/lib/storage-access-matchers.mjs — the matcher behind
// `npm run lint:storage`.
//
// 🚨 EVERY mechanism is pinned in BOTH directions: what the matcher must SEE,
// and immediately after, what it must still REFUSE to flag. A guard that reds
// on correct code gets its markers sprinkled everywhere until it is useless,
// which destroys it just as surely as a guard that never reds at all.
//
// The reason this file exists at all: the guard covered only localStorage /
// sessionStorage, while `indexedDB` and `caches` are denied on the SAME
// origins and are what the entire offline stack runs on. lib/offline/idb.ts
// had to be hardened by hand in #1172 because nothing would have caught it.

import { describe, it, expect } from 'vitest'
import {
  APIS,
  blank,
  tryRanges,
  optOutLines,
  scanSource,
  runSelfTest,
  FIXTURES,
} from '../lib/storage-access-matchers.mjs'

// The matcher is a .mjs with no types of its own; name the shape here so the
// assertions below are checked rather than silently `any`.
type Finding = { line: number; api: string; code: string }
type Scan = { perApi: Record<string, { total: number; unguarded: Finding[] }> }

const flagged = (src: string) => scanSource(src) as Scan
const unguardedOf = (src: string, key: string) => flagged(src).perApi[key].unguarded
const totalOf = (src: string, key: string) => flagged(src).perApi[key].total

// ---------------------------------------------------------------------------
describe('the three APIs are all covered', () => {
  it('covers localStorage/sessionStorage, indexedDB and caches', () => {
    expect(APIS.map((a: { key: string }) => a.key).sort()).toEqual(
      ['cacheStorage', 'indexedDB', 'webStorage'],
    )
  })

  it('every API carries a floor and a POSIX-safe grep pattern', () => {
    for (const a of APIS as Array<{ key: string; floor: number; grep: string }>) {
      expect(a.floor, `${a.key} floor`).toBeGreaterThan(0)
      // git grep speaks POSIX ERE: \b and (?: are fatal there.
      expect(a.grep, `${a.key} grep`).not.toMatch(/\\b|\(\?:/)
    }
  })

  it('every API has a self-test fixture (a new API without one is unproven)', () => {
    const fixtureKeys = FIXTURES.map((f: { key: string }) => f.key).sort()
    expect(fixtureKeys).toEqual(APIS.map((a: { key: string }) => a.key).sort())
  })

  it('the shipped self-test passes', () => {
    expect(runSelfTest()).toEqual({ ok: true, failures: [] })
  })
})

// ---------------------------------------------------------------------------
describe('indexedDB — the API #1172 had to harden by hand', () => {
  it('SEES a bare indexedDB read', () => {
    const src = `function f() { return indexedDB.open('db') }`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(1)
  })

  it('SEES the exact shape idb.ts shipped with — a typeof that is not a guard', () => {
    // This is the whole point. `typeof` on a global performs a Get, and the
    // Get is what throws on a denied origin.
    const src = `function hasIDB() { return typeof indexedDB !== 'undefined' && indexedDB !== null }`
    expect(unguardedOf(src, 'indexedDB').length).toBeGreaterThan(0)
  })

  it('REFUSES to flag the hardened version (try/catch)', () => {
    const src = `function hasIDB() {
  try { return typeof indexedDB !== 'undefined' && indexedDB !== null } catch { return false }
}`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(0)
    expect(totalOf(src, 'indexedDB')).toBe(2) // still SEEN, just excused
  })

  it('REFUSES to flag the word in a comment or a string', () => {
    const src = `// indexedDB is denied on the same origins\nconst s = 'indexedDB'`
    expect(totalOf(src, 'indexedDB')).toBe(0)
  })
})

// ---------------------------------------------------------------------------
describe('caches (CacheStorage)', () => {
  it('SEES a bare caches call', () => {
    const src = `async function f() { return await caches.open('c') }`
    expect(unguardedOf(src, 'cacheStorage')).toHaveLength(1)
  })

  it('SEES a typeof probe, which is not a guard here either', () => {
    const src = `function f() { if (typeof caches === 'undefined') return; return caches.keys() }`
    expect(unguardedOf(src, 'cacheStorage').length).toBeGreaterThan(0)
  })

  it('REFUSES to flag a try-wrapped call (the real call site in the tree)', () => {
    const src = `async function read() {
  try {
    if (typeof caches === 'undefined') return
    const cache = await caches.open('offline-form-shells')
    return cache.keys()
  } catch { /* no badges */ }
}`
    expect(unguardedOf(src, 'cacheStorage')).toHaveLength(0)
    expect(totalOf(src, 'cacheStorage')).toBe(2)
  })

  it('REFUSES to flag the English word "caches", which is all over the tree', () => {
    // 14 of the 16 `caches` in app/ + lib/ are this. If comment-blanking ever
    // breaks, this guard turns into noise and gets switched off.
    const src = `// Next.js 15 caches GET fetch responses by default\n// the service worker caches /_next/static/*\nconst x = 1`
    expect(totalOf(src, 'cacheStorage')).toBe(0)
  })

  it('REFUSES to flag an identifier that merely ENDS in caches', () => {
    const src = `const perRequestCaches = {}; return perRequestCaches`
    expect(totalOf(src, 'cacheStorage')).toBe(0)
  })
})

// ---------------------------------------------------------------------------
describe('the opt-out marker cannot become a silent mute', () => {
  const access = `function f() { return indexedDB.databases() }`

  it('SEES the access with no marker', () => {
    expect(unguardedOf(access, 'indexedDB')).toHaveLength(1)
  })

  it('excuses it with a marker carrying a reason, on the line above', () => {
    const src = `// storage-ok: runs only in the service worker\n${access}`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(0)
  })

  it('excuses it with a trailing marker on the same line', () => {
    const src = `function f() { return indexedDB.databases() } // storage-ok: SW only`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(0)
  })

  it('REFUSES a marker with no reason (a bare storage-ok must not silence)', () => {
    const src = `// storage-ok\n${access}`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(1)
  })

  it('REFUSES a marker with an empty reason', () => {
    const src = `// storage-ok:   \n${access}`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(1)
  })

  it('does NOT excuse an access two lines below the marker', () => {
    const src = `// storage-ok: only covers the next line\nconst filler = 1\n${access}`
    expect(unguardedOf(src, 'indexedDB')).toHaveLength(1)
  })

  it('optOutLines marks exactly the marker line and the one after', () => {
    expect([...optOutLines('// storage-ok: why\nx')]).toEqual([1, 2])
  })
})

// ---------------------------------------------------------------------------
describe('the pre-existing webStorage behaviour is unchanged', () => {
  it('still sees a bare sessionStorage read and excuses a try-wrapped one', () => {
    const src = `
function guarded() { try { return localStorage.getItem('k') } catch { return null } }
function bare() { return sessionStorage.getItem('k') }
`
    const r = unguardedOf(src, 'webStorage')
    expect(r).toHaveLength(1)
    expect(r[0].code).toMatch(/sessionStorage/)
  })

  it('still refuses to flag typeof window checks or unrelated identifiers', () => {
    const src = `const ok = typeof window !== 'undefined'; const myLocalStorageHelper = 1`
    expect(totalOf(src, 'webStorage')).toBe(0)
  })
})

// ---------------------------------------------------------------------------
describe('per-API accounting (one count must not mask another going blind)', () => {
  it('reports each API separately in one file', () => {
    const src = `
function a() { return localStorage.getItem('k') }
function b() { return indexedDB.open('db') }
async function c() { return caches.open('x') }
`
    const { perApi } = flagged(src)
    expect(perApi.webStorage.unguarded).toHaveLength(1)
    expect(perApi.indexedDB.unguarded).toHaveLength(1)
    expect(perApi.cacheStorage.unguarded).toHaveLength(1)
  })

  it('tags each finding with the API that produced it', () => {
    const src = `function b() { return indexedDB.open('db') }`
    expect(unguardedOf(src, 'indexedDB')[0].api).toBe('indexedDB')
  })
})

// ---------------------------------------------------------------------------
describe('the blanking and try-range primitives', () => {
  it('blank() preserves character offsets', () => {
    const src = `const a = 'localStorage' // localStorage\nconst b = 1`
    expect(blank(src)).toHaveLength(src.length)
    expect(blank(src).split('\n')).toHaveLength(2)
  })

  it('tryRanges() handles a nested block inside the try', () => {
    const code = `try { if (x) { y() } } catch {}`
    const ranges = tryRanges(code)
    expect(ranges).toHaveLength(1)
    // must span to the try's OWN closing brace, not the inner one
    expect(code[ranges[0][1]]).toBe('}')
    expect(ranges[0][1]).toBeGreaterThan(code.indexOf('y()'))
  })

  it('an access AFTER the try block is not excused by it', () => {
    const src = `try { localStorage.getItem('a') } catch {}\nsessionStorage.getItem('b')`
    const r = unguardedOf(src, 'webStorage')
    expect(r).toHaveLength(1)
    expect(r[0].code).toMatch(/sessionStorage/)
  })
})
