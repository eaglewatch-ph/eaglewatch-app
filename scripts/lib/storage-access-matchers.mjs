// scripts/lib/storage-access-matchers.mjs
//
// The matcher half of `npm run lint:storage`, split out so it is unit-testable
// (scripts/__tests__/storage-access-matchers.test.ts) the way every other guard
// in this repo is. The runner is scripts/check-storage-access.mjs.
//
// ── WHAT IT LOOKS FOR ────────────────────────────────────────────────────────
// Three browser storage APIs, all denied on the SAME origins — when the user,
// an MDM policy, or a privacy app sets "Cookies and site data → Blocked":
//
//   localStorage / sessionStorage   the original #1168 crash
//   indexedDB                       the whole offline queue runs on it
//   caches (CacheStorage)           the offline shells / form cache
//
// For every one of them the PROPERTY READ itself throws, so neither
// `typeof x === 'undefined'` nor `typeof window === 'undefined'` is a guard —
// a typeof on a global performs a Get, and the Get is what throws. Only
// try/catch survives. That is the single fact this whole file encodes.
//
// ── ANTI-BLINDNESS ───────────────────────────────────────────────────────────
// A matcher that stops matching reports a CLEAN run. Two defences, and BOTH are
// per-API — one global count would let 200-odd localStorage sites mask a
// `caches` scan that had gone blind, which is exactly the hole this change was
// opened to close:
//
//   1. A per-API floor on the call sites seen (FLOORS below).
//   2. A per-API fixture, exercised on every run by the runner, with one
//      guarded and one unguarded access — plus the opt-out marker in both
//      states, so a marker recogniser that silently matches everything (or
//      nothing) is caught too.

/** One entry per API family. `floor` is the anti-blindness minimum. */
export const APIS = [
  {
    key: 'webStorage',
    label: 'localStorage / sessionStorage',
    pattern: /\b(?:localStorage|sessionStorage)\b/g,
    // git grep speaks POSIX ERE — no \b, no (?:). `grep` is FILE DISCOVERY
    // only, deliberately loose; `pattern` above does the real matching, on
    // blanked source. A file this over-matches costs one wasted read.
    grep: 'localStorage|sessionStorage',
    // Measured 208 on main, 2026-09-18 (was 50 when the guard landed with a
    // floor of 30 — the floor was never raised as the tree grew).
    floor: 180,
    fix: 'route through lib/safe-storage.ts (readStorage / writeStorage / readStorageJson / writeStorageJson / removeStorage)',
  },
  {
    key: 'indexedDB',
    label: 'indexedDB',
    pattern: /\bindexedDB\b/g,
    grep: 'indexedDB',
    // Measured 3, all inside lib/offline/idb.ts. Small on purpose: idb.ts is
    // the ONLY sanctioned door to IndexedDB, and it is deliberately scanned
    // rather than exempted — #1172 hardened its hasIDB() by hand precisely
    // because nothing would have caught a regression there.
    floor: 3,
    fix: 'go through lib/offline/idb.ts (openOfflineDB / idbGet / idbPut / …), or wrap the access in try/catch',
  },
  {
    key: 'cacheStorage',
    label: 'caches (CacheStorage)',
    pattern: /\bcaches\b/g,
    grep: 'caches',
    // Measured 2, both in components/offline/OfflineSupervisorReports.tsx.
    // Every other `caches` in the tree is the English word in a comment, which
    // blank() removes before this pattern ever runs.
    floor: 2,
    fix: 'wrap the caches.* call in try/catch (see components/offline/OfflineSupervisorReports.tsx)',
  },
]

/** Blank out comments and string/template literals, preserving character offsets. */
export function blank(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (m) => m.replace(/[^\n]/g, ' '))
}

/** Character ranges covered by the body of a `try { … }` block. */
export function tryRanges(code) {
  const ranges = []
  const re = /\btry\s*\{/g
  let m
  while ((m = re.exec(code))) {
    const open = code.indexOf('{', m.index)
    let depth = 0
    let i = open
    for (; i < code.length; i++) {
      if (code[i] === '{') depth++
      else if (code[i] === '}') {
        depth--
        if (depth === 0) break
      }
    }
    ranges.push([open, i])
  }
  return ranges
}

/**
 * 1-based line numbers carrying an in-place opt-out: `// storage-ok: <why>`.
 * A reason is MANDATORY — a bare `// storage-ok` is not an opt-out, so the
 * marker cannot become a silent mute. Read from the RAW source, since blank()
 * deletes the comment it lives in. Covers the marked line and the one after it,
 * so it can sit above the access or at the end of it.
 */
export function optOutLines(src) {
  const out = new Set()
  const lines = src.split('\n')
  lines.forEach((line, i) => {
    if (/\/\/\s*storage-ok:\s*\S/.test(line) || /\/\*\s*storage-ok:\s*\S/.test(line)) {
      out.add(i + 1)
      out.add(i + 2)
    }
  })
  return out
}

/**
 * Scan one file's source.
 * → { perApi: { <key>: { total, unguarded: [{ line, code, api }] } } }
 *
 * `total` counts every real (non-comment, non-string) reference the API has in
 * this file — it feeds the anti-blindness floors, so it deliberately counts
 * guarded sites too. `unguarded` is the violations.
 */
export function scanSource(src) {
  const code = blank(src)
  const ranges = tryRanges(code)
  const optOuts = optOutLines(src)
  const lines = src.split('\n')
  const perApi = {}

  for (const api of APIS) {
    const re = new RegExp(api.pattern.source, 'g')
    const unguarded = []
    let total = 0
    let m
    while ((m = re.exec(code))) {
      total++
      if (ranges.some(([a, b]) => m.index > a && m.index < b)) continue
      const line = src.slice(0, m.index).split('\n').length
      if (optOuts.has(line)) continue
      unguarded.push({ line, api: api.key, code: (lines[line - 1] ?? '').trim() })
    }
    perApi[api.key] = { total, unguarded }
  }
  return { perApi }
}

// ── the self-test fixtures the runner executes on every run ──────────────────
//
// One per API, each with a guarded access, an unguarded access, and a
// marker-exempted access. `expect` is what a working matcher must report.
// Identical output across two fixtures proves nothing without a control, so
// each fixture carries all three states at once.

export const FIXTURES = [
  {
    key: 'webStorage',
    src: `
function guarded() {
  try { return localStorage.getItem('k') } catch { return null }
}
function bare() {
  return sessionStorage.getItem('k')
}
function excused() {
  // storage-ok: fixture — proves the marker is read
  return localStorage.length
}
`,
    expect: { total: 3, unguarded: 1, mentions: /sessionStorage/ },
  },
  {
    key: 'indexedDB',
    src: `
function guarded() {
  try { return indexedDB.open('db') } catch { return null }
}
function bare() {
  return indexedDB.databases()
}
function excused() {
  // storage-ok: fixture — proves the marker is read
  return indexedDB.deleteDatabase('db')
}
`,
    expect: { total: 3, unguarded: 1, mentions: /indexedDB\.databases/ },
  },
  {
    key: 'cacheStorage',
    src: `
async function guarded() {
  try { return await caches.open('c') } catch { return null }
}
async function bare() {
  return await caches.match('/x')
}
async function excused() {
  // storage-ok: fixture — proves the marker is read
  return await caches.keys()
}
`,
    expect: { total: 3, unguarded: 1, mentions: /caches\.match/ },
  },
]

/**
 * Run every fixture. → { ok, failures: [string] }
 *
 * Checks three things per API, because each can break independently:
 *   (a) the pattern still matches at all          (total)
 *   (b) the try-recogniser still excuses a guard  (unguarded === 1, not 2/3)
 *   (c) the opt-out marker still excuses, and a marker with NO REASON does not
 *       (otherwise the marker becomes a way to mute the guard by accident)
 */
export function runSelfTest() {
  const failures = []
  for (const f of FIXTURES) {
    const r = scanSource(f.src).perApi[f.key]
    if (!r) { failures.push(`${f.key}: no result — the API is not in APIS`); continue }
    if (r.total !== f.expect.total) {
      failures.push(`${f.key}: saw ${r.total} call sites in the fixture, expected ${f.expect.total} — the pattern stopped matching`)
    }
    if (r.unguarded.length !== f.expect.unguarded) {
      failures.push(`${f.key}: reported ${r.unguarded.length} unguarded, expected ${f.expect.unguarded} — the try-block or opt-out recogniser is broken`)
    } else if (!f.expect.mentions.test(r.unguarded[0].code)) {
      failures.push(`${f.key}: flagged the wrong line (${r.unguarded[0].code})`)
    }
    // The marker must be inert without a reason. Same fixture, colon stripped.
    const noReason = scanSource(f.src.replace(/storage-ok:/g, 'storage-ok'))
    if (noReason.perApi[f.key].unguarded.length !== f.expect.unguarded + 1) {
      failures.push(`${f.key}: a reasonless "storage-ok" still silenced the guard — the marker can be used to mute it by accident`)
    }
  }
  return { ok: failures.length === 0, failures }
}
