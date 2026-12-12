#!/usr/bin/env node
// scripts/check-guide-sites.mjs — `npm run lint:guide-sites`
//
// Guide text must not name a real client site. The staff guides and the scripts that seed and
// photograph their figures use the invented guide world (scripts/guides/guide-world.mjs); a real
// client's name in an example leaks its staffing into screenshots, PDFs and every clone. The
// denylist, the scanned surfaces, the opt-out (`real-site-ok: <reason>` in a real comment) and what
// the guard cannot see: scripts/lib/guide-sites-matchers.mjs. NO baseline — the tree sits at zero.
//
// ANTI-BLINDNESS, every run: (1) a SELF-TEST on planted fixtures (scripts/fixtures/guide-sites/):
// the result must equal FIXTURE_EXPECTED or the run exits 2; (2) a floor on the number of guide
// surface files scanned, so a changed path rule cannot pass over nothing.
//
// Usage:
//   node scripts/check-guide-sites.mjs               # self-test, then every tracked guide surface
//   node scripts/check-guide-sites.mjs <file...>     # self-test, then just those files
//   node scripts/check-guide-sites.mjs --list        # print the surface files it scans
//   (--fixture-dir=<dir> points the self-test elsewhere — the tests use it to prove exit 2)
// Exit 0 clean · 1 findings · 2 the guard is blind.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FIXTURE_DIR, REAL_SITE_DENYLIST, evaluateFixtures, findRealSites, isGuideSurface } from './lib/guide-sites-matchers.mjs'

// 46 surface files on 2026-10-19 (app/components guide routes, scripts/guides/**, one e2e fixture).
const MIN_SURFACE_FILES = 35

export function runSelfTest(fixtureDir) {
  let names = []
  try {
    names = readdirSync(fixtureDir)
  } catch {
    // an unreadable folder is reported by evaluateFixtures as missing files
  }
  const files = {}
  for (const n of names) files[n] = readFileSync(path.join(fixtureDir, n), 'utf8')
  return evaluateFixtures(files)
}

function main() {
  let fixtureDir = FIXTURE_DIR
  const flags = new Set()
  const explicit = []
  for (const a of process.argv.slice(2)) {
    if (a.startsWith('--fixture-dir=')) fixtureDir = a.slice('--fixture-dir='.length)
    else if (a.startsWith('--')) flags.add(a)
    else explicit.push(a)
  }

  const self = runSelfTest(fixtureDir)
  if (!self.ok) {
    console.error('✗ guide-sites guard: self-test failed — the matcher or its planted fixtures drifted (the guard is blind or wrong):\n')
    for (const p of self.problems) console.error(`  ${p}`)
    process.exit(2)
  }

  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean)
  const surface = tracked.filter(isGuideSurface)
  if (flags.has('--list')) {
    console.log(surface.join('\n'))
    return
  }
  if (!explicit.length && surface.length < MIN_SURFACE_FILES) {
    console.error(`✗ guide-sites guard: the scan is blind — only ${surface.length} guide surface file(s) found (floor ${MIN_SURFACE_FILES})`)
    process.exit(2)
  }

  const files = explicit.length ? explicit : surface
  const errors = []
  let marked = 0
  for (const f of files) {
    if (!existsSync(f)) continue
    const r = findRealSites(f, readFileSync(f, 'utf8'))
    marked += r.marked
    for (const x of r.findings) errors.push(`${f}:${x.line}:${x.col}  names the real client "${x.name}"`)
  }

  if (errors.length) {
    console.error(`\n✗ guide-sites guard: ${errors.length} finding(s)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error(
      '\n  Fix: name an invented site instead (scripts/guides/guide-world.mjs: Harborview Exchange, Lakeside Commerce Hub, Bayfront Logistics Park).\n' +
        '  Genuinely not a client reference: `real-site-ok: <reason>` in a real comment on the line or the line above (the reason is mandatory).\n',
    )
    process.exit(1)
  }

  console.log(
    `✓ guide-sites guard: no violations (${files.length} guide file(s) scanned, ${REAL_SITE_DENYLIST.length} denied name(s), ${marked} marked; ` +
      `self-test ${self.total}/${self.expectedTotal} planted findings)`,
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
