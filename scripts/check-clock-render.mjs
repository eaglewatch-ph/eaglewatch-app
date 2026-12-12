#!/usr/bin/env node
// scripts/check-clock-render.mjs — `npm run lint:clock-render`
//
// Blocks a NEW client-side clock read that can produce React hydration error
// #418 (Sentry EWIAPP-28) or seed a real record off a guard's possibly-skewed
// phone clock instead of the server's. PR #1236 fixed ~45 existing sites with
// one pattern — the server computes today/nowMs ONCE and passes it down as a
// plain prop; a shared helper takes `now` as a REQUIRED argument — and this
// guard stops the next one of either shape:
//
//   R1 — a useState/useMemo/useRef/useReducer INITIALIZER in a 'use client'
//        file whose argument (direct, or inside a lazy `() => …`) reads the
//        clock: `Date.now()`, zero-arg `new Date()`, `todayPHT()`, or
//        zero-arg `phtNowLocal()`.
//   R2 — a parameter default (including a destructured prop default) that
//        reads the clock, in a module reachable — directly or transitively —
//        from a 'use client' file. A server-only module (a sweep, a cron, a
//        Server Component page) is NOT in scope — ~30 such defaults exist
//        today and are fine; see lib/dashboard/anomalies/rules/*.ts for the
//        shape the guard correctly leaves alone.
//   R2b — the same clock fallback spelled in the BODY (`opts.now ??
//        Date.now()`, `x || new Date()`, `??=`/`||=`) in a client-reachable
//        module.
//   R3 — a clock-seeded local (`const today = new Date().toISOString()…`)
//        passed to a hook seed in a 'use client' file: useState/useRef's
//        argument (typed or not), useReducer's initial arg / init function,
//        a useMemo factory body.
//
// All four rules and the import-graph reachability computation live in
// scripts/lib/clock-render-matchers.mjs — read its header before trusting a
// green run; every guard in this family is silent by construction when a
// matcher goes blind (a matcher that matches nothing prints the same clean
// run as one that inspected everything).
//
// NO BASELINE — unlike naive-day-bounds, this guard must sit at zero. Every
// known hit at the time this guard was written was either fixed (four
// guard-request forms threaded a server `today` via
// lib/datetime/today-context.tsx; DARForm reused its existing `nowMs` prop
// instead of a fresh Date.now() ref) or opted out in place with a reason
// (three click-opened Dialogs and the kiosk exam timer, which never render
// during SSR/first hydration — confirmed by reading each one's parent, not
// assumed).
//
// Opt-out: `// clock-render-ok: <reason>` on the violating line or the
// comment line directly above it. The reason is REQUIRED.
//
// Usage:
//   node scripts/check-clock-render.mjs                # scan tracked app/ components/ lib/
//   node scripts/check-clock-render.mjs <file...>       # scan specific files (still full-repo graph)
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  analyzeClockRenderInit,
  analyzeClockRenderDefaults,
  computeClientReachableSet,
  findR2bViolations,
  findR3Violations,
} from './lib/clock-render-matchers.mjs'

const FIX =
  '  R1 fix: thread a server-computed value down as a prop (see\n' +
  '  lib/datetime/today-context.tsx and DARForm.tsx\'s `nowMs` prop for two worked\n' +
  '  examples), or move the clock read into an effect / event handler (post-mount\n' +
  '  reads are fine — only a RENDER-time read is the problem).\n' +
  '  R2 / R2b fix: make the parameter required and pass the value from the call\n' +
  '  site (a server todayPHT()/Date.now(), or useToday() / a nowMs prop on the\n' +
  '  client); a fallback for a column the DB always fills is dead code — drop it.\n' +
  '  R3 fix: seed the hook from useToday() / a server prop, not a clock local.\n' +
  '  Genuine false positive (e.g. a component that only ever mounts after a\n' +
  '  click, never during SSR/first hydration — confirm the PARENT, don\'t assume):\n' +
  '  `// clock-render-ok: <reason>` on the line, or the comment line directly above.\n'

/** Directories, not globs — see the same note in check-timezone-hydration.mjs:
 *  a git pathspec `lib/**\/*.ts` skips every file directly in lib/. */
function trackedFiles(dirs) {
  const out = execSync(`git ls-files ${dirs.join(' ')}`, { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.tsx?$/.test(f))
}

function isTestFile(f) {
  return f.includes('__tests__') || /\.(test|spec)\.[tj]sx?$/.test(f)
}

function readSafe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function main() {
  const argv = process.argv.slice(2)
  const explicit = argv.filter((a) => !a.startsWith('--'))

  // The import graph needs the WHOLE repo (a client file can reach
  // lib/datetime/pht.ts through any number of intermediate hops in any
  // directory) — but violations are only ever REPORTED for app/, components/,
  // lib/, excluding tests, matching every sibling guard's scope.
  const allTracked = trackedFiles(['.']).filter((f) => !f.startsWith('node_modules/'))
  const files = new Map()
  for (const f of allTracked) {
    const text = readSafe(f)
    if (text != null) files.set(f, text)
  }

  const reachable = computeClientReachableSet(files)

  const scopeFiles = trackedFiles(['app', 'components', 'lib']).filter((f) => !isTestFile(f))
  const scanSet = explicit.length ? explicit.filter((f) => scopeFiles.includes(f)) : scopeFiles

  const errors = []
  let r1Count = 0
  let r2Count = 0
  let r2bCount = 0
  let r3Count = 0

  for (const f of scanSet) {
    const text = files.get(f) ?? readSafe(f)
    if (text == null) continue

    for (const v of analyzeClockRenderInit(text)) {
      r1Count++
      errors.push(
        `${f}:${v.line}  [R1 ${v.kind} ${v.hook} ← ${v.clockForm}]\n    ${v.text}`,
      )
    }

    if (reachable.has(f)) {
      for (const v of analyzeClockRenderDefaults(text)) {
        r2Count++
        errors.push(`${f}:${v.line}  [R2 default ← ${v.clockForm}]\n    ${v.text}`)
      }
      for (const v of findR2bViolations(text)) {
        r2bCount++
        errors.push(`${f}:${v.line}  [R2b fallback ${v.op} ${v.clockForm}]\n    ${v.text}`)
      }
    }

    for (const v of findR3Violations(text)) {
      r3Count++
      errors.push(
        `${f}:${v.line}  [R3 clock-seeded \`${v.name}\` → ${v.hook} at line ${v.hookLine}]\n    ${v.text}`,
      )
    }
  }

  if (errors.length) {
    console.error(`\n✗ clock-render guard: ${errors.length} finding(s) (${r1Count} R1, ${r2Count} R2, ${r2bCount} R2b, ${r3Count} R3)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }

  console.log(
    explicit.length
      ? `✓ clock-render guard: no findings in ${scanSet.length} file(s)`
      : `✓ clock-render guard: no violations (${scopeFiles.length} file(s) scanned, ${reachable.size} client-reachable)`,
  )
}

main()
