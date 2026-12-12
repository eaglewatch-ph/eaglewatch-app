#!/usr/bin/env node
// scripts/check-storage-access.mjs  —  `npm run lint:storage`
//
// Blocks the crash class behind "Failed to read the 'localStorage' property
// from 'Window': Access is denied for this document."
//
// ── WHY THIS GUARD EXISTS ─────────────────────────────────────────────────────
// Chrome denies storage per ORIGIN when the user, an MDM policy, or a privacy
// app sets "Cookies and site data → Blocked" for the site. On such a device the
// PROPERTY READ throws — not getItem, the read of `window.localStorage` itself.
// A guard in the field hit this on the PWA install banner, which renders in the
// ROOT layout, where there is no nested error boundary: Next.js fell straight
// through to app/global-error.tsx and EVERY page of the app showed "Something
// went wrong". One dismissible banner made the app unusable for that guard.
//
// The two probes people reach for do NOT help, which is the whole reason a
// human reviewer cannot be the backstop here:
//
//   typeof localStorage === 'undefined'   → `typeof` on a global performs a
//                                            Get. The Get is what throws.
//   typeof window === 'undefined'         → true on the server, false on a
//                                            denied origin. Tells you nothing.
//
// Only try/catch — or lib/safe-storage.ts, which is try/catch with a name —
// actually survives.
//
// ── WHICH APIs ────────────────────────────────────────────────────────────────
// All three that are denied on the SAME origins: localStorage / sessionStorage,
// `indexedDB`, and `caches` (CacheStorage). The last two are what the entire
// offline stack runs on, and were outside this guard until now — lib/offline/idb.ts
// had to be hardened BY HAND in #1172 precisely because nothing would have
// caught it. The API list lives in scripts/lib/storage-access-matchers.mjs.
//
// ── WHAT IS ALLOWED ───────────────────────────────────────────────────────────
//   1. Anything in lib/safe-storage.ts (the sanctioned reads live there).
//   2. Any access lexically inside a `try { … }` block. The existing call sites
//      already do this and are correct; this guard does not churn them.
//   3. Tests (__tests__/, *.test.*, *.spec.*, e2e/) — jsdom hands out a real
//      Storage and the suite legitimately drives it directly.
//   4. An in-place `// storage-ok: <why>` on the access or the line above it.
//      The reason is mandatory, so the marker cannot become a silent mute.
//
// Everything else fails the run, with the file:line and the suggested helper.
//
// ── ANTI-BLINDNESS ────────────────────────────────────────────────────────────
// A scanner that silently stops matching reports a clean run, which is how a
// false green gets shipped. So this asserts on every run that (a) it still sees
// the tree — a floor on the call sites found, PER API, because one global count
// would let 200-odd localStorage sites mask a `caches` scan that had gone blind
// — and (b) its try-block and opt-out recognisers still work, against a fixture
// per API with one guarded, one unguarded and one excused access. Zero findings
// is only trustworthy after both pass.

import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { APIS, scanSource, runSelfTest } from './lib/storage-access-matchers.mjs'

const VERBOSE = process.argv.includes('--verbose')

const SEARCH_DIRS = ['app', 'components', 'lib', 'hooks', 'middleware.ts', 'instrumentation-client.ts']
const EXEMPT_FILE = /(^|\/)lib\/safe-storage\.ts$/
const TEST_FILE = /(^|\/)(__tests__|e2e|tests)\/|\.(test|spec)\.[tj]sx?$/

// ── anti-blindness 1: do the recognisers still recognise? ─────────────────────
{
  const { ok, failures } = runSelfTest()
  if (!ok) {
    console.error('check-storage-access: SELF-TEST FAILED — the matcher is broken,')
    console.error('so a clean run would prove nothing. Fix the scanner before trusting this guard.\n')
    for (const f of failures) console.error(`  • ${f}`)
    process.exit(2)
  }
}

// ── scan the tree ─────────────────────────────────────────────────────────────
const GREP = APIS.map((a) => a.grep).join('|')

let files
try {
  files = execFileSync(
    'git',
    ['grep', '-l', '-E', GREP, '--', ...SEARCH_DIRS],
    { encoding: 'utf8', maxBuffer: 1 << 28 },
  )
    .trim()
    .split('\n')
    .filter(Boolean)
} catch (err) {
  // git grep exits 1 on no matches — for THIS guard that means the scan went
  // blind, never that the tree is clean.
  console.error('check-storage-access: found no storage call sites at all. The scan is blind.')
  console.error(String(err?.message ?? err))
  process.exit(2)
}

const findings = []
const counts = Object.fromEntries(APIS.map((a) => [a.key, 0]))

for (const file of files) {
  if (EXEMPT_FILE.test(file)) continue
  const src = readFileSync(file, 'utf8')
  const { perApi } = scanSource(src)
  for (const api of APIS) counts[api.key] += perApi[api.key].total
  if (TEST_FILE.test(file)) continue
  for (const api of APIS) {
    for (const u of perApi[api.key].unguarded) findings.push({ file, ...u })
  }
}

// ── anti-blindness 2: per-API floors ──────────────────────────────────────────
const blind = APIS.filter((a) => counts[a.key] < a.floor)
if (blind.length) {
  console.error('check-storage-access: the scan is almost certainly blind.\n')
  for (const a of blind) {
    console.error(`  ${a.label}: only ${counts[a.key]} call site(s) seen (floor ${a.floor}).`)
  }
  console.error('\nFix the scan, or lower that API\'s floor in scripts/lib/storage-access-matchers.mjs')
  console.error('deliberately, in the same commit that removed the call sites.')
  process.exit(2)
}

const totalSites = APIS.reduce((n, a) => n + counts[a.key], 0)
if (VERBOSE) {
  console.log(`scanned ${files.length} files`)
  for (const a of APIS) console.log(`  ${a.label}: ${counts[a.key]} call sites (floor ${a.floor})`)
}

if (findings.length === 0) {
  const per = APIS.map((a) => `${a.label} ${counts[a.key]}`).join(', ')
  console.log(`✓ storage-access guard: ${totalSites} call sites, all guarded — ${per}`)
  process.exit(0)
}

const labelFor = Object.fromEntries(APIS.map((a) => [a.key, a.label]))
const fixFor = Object.fromEntries(APIS.map((a) => [a.key, a.fix]))

console.error(`\n✗ storage-access guard: ${findings.length} unguarded access(es)\n`)
for (const f of findings) {
  console.error(`  ${f.file}:${f.line}  [${labelFor[f.api]}]\n      ${f.code.slice(0, 120)}`)
}
console.error(`
Reading localStorage / sessionStorage / indexedDB / caches THROWS on an origin
where the browser has blocked site data, and the throw escapes to the nearest
error boundary — which, for anything in the root layout, is the full-page
global-error screen.

\`typeof <api> === 'undefined'\` is NOT a guard — that typeof throws too.

Fix, by API:
${[...new Set(findings.map((f) => f.api))].map((k) => `  • ${labelFor[k]}: ${fixFor[k]}`).join('\n')}

If an access is genuinely unreachable on a denied origin, say so in place:

    // storage-ok: <why this cannot run on an origin with site data blocked>
`)
process.exit(1)
