#!/usr/bin/env node
// scripts/check-legacy-paths.mjs — `npm run lint:legacy-paths`
//
// The Augmentation queue moved from /dashboard/admin/daily-reports to
// /dashboard/admin/clients/idof/augmentation, and Post Proposals from
// /dashboard/admin/clients/post-proposals to
// /dashboard/admin/clients/idof/post-proposals. next.config.ts keeps
// permanent redirects ONLY for already-sent emails and bookmarks — code must
// never point at the old paths again. A stale revalidatePath() / redirect() /
// fetch() to an old path fails SILENTLY (stale page, no error, no 404), which
// is why this is a static guard and not just "the redirect will save us."
//
// On 2026-10-05 the three SA inspection LIST pages (McDonald's, Planet Sports,
// Planet Sports detachments) moved from
// /dashboard/reports/securityassistant/{mcdonalds,planet-sports}/inspection[/det]
// to /dashboard/reports/securityassistant/soundoff/inspection/*. Only the list
// addresses are guarded: the detail and new pages under those addresses
// (…/inspection/new, …/inspection/[id], …/inspection/det/new, …/det/[id]) did
// NOT move, so a "/" after the address is intentionally allowed.
//
// On 2026-10-06 the legacy SA sound-off list + form
// (/dashboard/reports/sa-soundoff and /new) were deleted outright; next.config.ts
// redirects both to the Sound-off tab. The whole folder is guarded.
//
// Grep-grade by design, like its sibling guards: pure text analysis, no AST.
//
// SCANNED: every tracked .js/.jsx/.ts/.tsx/.mjs/.mts under app/ components/
// lib/ scripts/ e2e/ __tests__/, plus the repo-root files that can hold a
// route string but sit outside those directories — middleware.ts,
// instrumentation.ts, instrumentation-client.ts, sentry.edge.config.ts,
// sentry.server.config.ts — included only when they exist, so a file added
// later is picked up automatically rather than racing a list edit.
//
// NOT SCANNED / ALLOWED: next.config.ts (the redirect source of truth — it is
// SUPPOSED to name both old paths) and this guard's own script file.
//
// Opt out in place with `legacy-path-ok: <why>` — the reason is mandatory; a
// bare `legacy-path-ok:` with nothing after the colon does NOT silence the
// guard (see the fixture and the test file for both cases).
//
// ANTI-BLINDNESS: (a) a floor on the number of files scanned, well below the
// real tracked count, so a `git ls-files` typo or an accidentally-narrowed
// ROOTS list reports "scanned too few files" instead of a false-clean run;
// (b) a planted fixture (scripts/__fixtures__/legacy-paths/planted.ts) with
// one violation per pattern plus a decoy that must NOT match
// (/dashboard/supervisors-portal/daily-reports — a different route that
// merely shares a suffix) — if the matcher stops matching, this fails before
// the real scan ever runs.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PATTERNS = [
  /\/dashboard\/admin\/daily-reports(?![\w-])/,
  /\/dashboard\/admin\/clients\/post-proposals(?![\w-])/,
  // SA inspection LIST urls: the address must END at a quote, backtick, ?, #,
  // whitespace, ) or end of line. A following "/" is a detail/new page — fine.
  /\/dashboard\/reports\/securityassistant\/(?:mcdonalds|planet-sports)\/inspection(?:\/det)?(?=["'`?#\s)]|$)/,
  // The legacy SA sound-off list + form (retired 2026-10-06); the whole folder
  // is gone, so /new is guarded too. (?![\w-]) keeps a longer segment clear.
  /\/dashboard\/reports\/sa-soundoff(?![\w-])/,
]
const ROOTS = ['app', 'components', 'lib', 'scripts', 'e2e', '__tests__']
// Root-level config files that can embed a route string but live outside
// ROOTS above (git ls-files on a directory won't surface them). Included
// only when present.
const ROOT_FILES = [
  'middleware.ts',
  'instrumentation.ts',
  'instrumentation-client.ts',
  'sentry.edge.config.ts',
  'sentry.server.config.ts',
]
const ALLOW_FILES = new Set([
  'next.config.ts', // the redirect source of truth — supposed to name both old paths
  'scripts/check-legacy-paths.mjs',
])
const FIXTURE = 'scripts/__fixtures__/legacy-paths/planted.ts'
// ~80% of the real tracked count at authoring time (5,163 under ROOTS + 5
// existing ROOT_FILES = 5,168). A floor well below normal so ordinary file
// churn never trips it, but a scan gone blind (empty ROOTS, a ls-files typo,
// a narrowed extension regex) does. Report the real count on every run so a
// future rebase can tell how much headroom is left.
const MIN_FILES = 4100

export function findings(file, text) {
  const out = []
  text.split('\n').forEach((line, i) => {
    if (!PATTERNS.some((re) => re.test(line))) return
    const ok = line.match(/legacy-path-ok:\s*(\S.*)$/)
    if (ok && ok[1].trim()) return
    out.push({ file, line: i + 1, text: line.trim() })
  })
  return out
}

/** Every tracked file this guard scans, ROOTS directories + existing ROOT_FILES. */
function trackedFiles() {
  const fromRoots = execFileSync('git', ['ls-files', ...ROOTS], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.(m?[jt]sx?)$/.test(f))
  const rootFiles = ROOT_FILES.filter((f) => fs.existsSync(f))
  return [...fromRoots, ...rootFiles].filter((f) => !ALLOW_FILES.has(f) && f !== FIXTURE)
}

function main() {
  const files = trackedFiles()
  if (files.length < MIN_FILES) {
    console.error(`legacy-paths: scanned only ${files.length} files (< ${MIN_FILES}) — guard went blind`)
    process.exit(1)
  }

  const planted = findings(FIXTURE, fs.readFileSync(FIXTURE, 'utf8'))
  if (planted.length !== 6) {
    console.error(`legacy-paths: planted fixture reported ${planted.length}/6 — matcher is blind`)
    process.exit(1)
  }

  const all = files.flatMap((f) => findings(f, fs.readFileSync(f, 'utf8')))
  if (all.length) {
    for (const f of all) console.error(`${f.file}:${f.line}  ${f.text}`)
    console.error(
      `\nlegacy-paths: ${all.length} reference(s) to a moved route. Use ` +
        '/dashboard/admin/clients/idof/augmentation, /dashboard/admin/clients/idof/post-proposals, ' +
        'or /dashboard/reports/securityassistant/soundoff/inspection/* for the SA inspection lists, ' +
        'or /dashboard/reports/securityassistant/soundoff[/new] for the retired /dashboard/reports/sa-soundoff, ' +
        'or mark `legacy-path-ok: <why>`.',
    )
    process.exit(1)
  }

  console.log(`✓ legacy-paths: ${files.length} files, 0 references to moved routes`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
