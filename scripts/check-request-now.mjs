#!/usr/bin/env node
// scripts/check-request-now.mjs — `npm run lint:request-now`
//
// (1) PAGES. Blocks a server `page.tsx` / `layout.tsx` under app/ from reading
// the clock for itself — a zero-arg `Date.now()`, `new Date()` or `todayPHT()`. Use
// `getRequestNow()` / `getRequestTodayPHT()` (lib/datetime/request-now.ts):
// React cache()'d, so the layout, the page and every streamed Suspense
// section of ONE render share ONE instant. Separate reads can straddle PHT
// midnight and show two "todays" in one screen — the dashboard layout's
// TodayProvider on one day, the page under it on the next. The rule, the
// masking and what this guard cannot see are in
// scripts/lib/request-now-matchers.mjs.
//
// (2) RENDER-PATH MODULES. A page that reads its day through the helper can
// still disagree with the loader / server component it calls if THAT calls
// `todayPHT()` itself. So every non-test module in the server render graph
// (BFS over imports from every server app/**/{page,layout,loading,template,
// default,not-found}.tsx, stopping at 'use client' files; 'use server' files are
// followed, because a server component can await their exports in the render) may
// not call a zero-arg `todayPHT()` either — `Date.now()` / `new Date()` there
// are NOT flagged (TTLs, durations and write timestamps stay live). Use
// getRequestTodayPHT(), or a required `today` parameter if the module is also
// client-reachable (it can't import the server-only helper).
//
// NO BASELINE. The plan called for a per-file ratchet over the single-read
// pages, but all 172 files (247 reads) moved onto the helper in the PR that
// added this guard (and the ~100 render-path modules in the PR that widened
// it), so — like lint:clock-render and lint:utc-today — the repo sits at zero. Opt out in place with `// request-now-ok: <reason>`, only for a
// read that is not a displayed or compared time.
//
// FLOOR. A matcher or file filter that goes blind prints a clean run (the
// guard family's failure mode — skill eaglewatch-static-guards). The scan
// asserts it saw at least MIN_TARGETS route files, that the render-graph walk
// reached at least MIN_GRAPH files (MIN_GRAPH_LIB of them outside app/ — the
// loaders the rule exists for), and that both matchers still flag a known
// positive, so "0 findings" cannot mean "looked at nothing".
//
// Usage:
//   node scripts/check-request-now.mjs            # scan page/layout files + the render graph
//   node scripts/check-request-now.mjs <file...>  # scan specific files with the PAGE rule
//                                                 # (positive controls; no graph walk)
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  computeRenderGraph,
  findRenderGraphViolations,
  findRequestNowReads,
  isRequestNowTarget,
} from './lib/request-now-matchers.mjs'

const MIN_TARGETS = 300 // 375 server+client page/layout files on 2026-10-01
const MIN_GRAPH = 1200 // 1583 render-graph files on 2026-10-02
const MIN_GRAPH_LIB = 600 // 899 of them outside app/ (lib/, components/) on 2026-10-02
const POSITIVE_CONTROL = `export default function Page() {\n  return <p>{todayPHT()}</p>\n}\n`
const GRAPH_POSITIVE_CONTROL = {
  'app/x/page.tsx': `import { load } from '@/lib/x/load'\nexport default async function Page() { return load() }\n`,
  'lib/x/load.ts': `export async function load() {\n  return todayPHT()\n}\n`,
}

const FIX =
  '  Fix: getRequestNow() / getRequestTodayPHT() from lib/datetime/request-now.ts\n' +
  '  (`new Date()` → `new Date(getRequestNow())`). A lib/ loader the page calls takes the\n' +
  '  value as a parameter rather than reading the clock itself.\n' +
  '  A render-path module (loader / server component a page reaches) uses\n' +
  '  getRequestTodayPHT(), or — if a client file can also reach it — takes a required\n' +
  '  `today: string` parameter from its caller.\n' +
  '  Not a displayed or compared time (e.g. measuring a duration):\n' +
  '  `// request-now-ok: <reason>` on the line, or the comment line directly above.\n'

function trackedTargets() {
  return execSync('git ls-files app', { encoding: 'utf8' }).split('\n').filter(Boolean).filter(isRequestNowTarget)
}

function trackedSourceFiles() {
  const files = new Map()
  for (const f of execSync('git ls-files', { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n').filter((x) => /\.tsx?$/.test(x))) {
    try {
      files.set(f, readFileSync(f, 'utf8'))
    } catch {
      // deleted in the working tree but still indexed — skip
    }
  }
  return files
}

function main() {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : trackedTargets()
  const errors = []

  if (!explicit.length) {
    if (files.length < MIN_TARGETS) {
      errors.push(`scanned only ${files.length} page/layout file(s), expected ≥ ${MIN_TARGETS} — has the file filter gone blind?`)
    }
    if (findRequestNowReads(POSITIVE_CONTROL).length !== 1) {
      errors.push('the matcher no longer flags its positive control (`todayPHT()` in a server page) — it has gone blind')
    }
  }

  let graphSize = null
  if (!explicit.length) {
    const sources = trackedSourceFiles()
    const graph = computeRenderGraph(sources)
    graphSize = graph.size
    const graphLib = [...graph].filter((f) => !f.startsWith('app/')).length
    if (graph.size < MIN_GRAPH || graphLib < MIN_GRAPH_LIB) {
      errors.push(
        `render graph reached only ${graph.size} file(s) (${graphLib} outside app/), expected ≥ ${MIN_GRAPH} (≥ ${MIN_GRAPH_LIB}) — has the import walk gone blind?`,
      )
    }
    if (findRenderGraphViolations(GRAPH_POSITIVE_CONTROL).length !== 1) {
      errors.push('the render-graph matcher no longer flags its positive control (page → loader → `todayPHT()`) — it has gone blind')
    }
    for (const v of findRenderGraphViolations(sources)) errors.push(`${v.file}:${v.line}  [${v.call}, render-path module]\n    ${v.text}`)
  }

  for (const f of files) {
    let text
    try {
      text = readFileSync(f, 'utf8')
    } catch {
      continue
    }
    for (const v of findRequestNowReads(text)) errors.push(`${f}:${v.line}  [${v.call}]\n    ${v.text}`)
  }

  if (errors.length) {
    console.error(`\n✗ request-now guard: ${errors.length} finding(s)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }
  const graphNote = graphSize == null ? '' : ` + ${graphSize}-file render graph`
  console.log(`✓ request-now guard: no clock reads outside getRequestNow() (${files.length} page/layout file(s)${graphNote} scanned)`)
}

main()
