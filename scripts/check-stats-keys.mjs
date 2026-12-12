#!/usr/bin/env node
// scripts/check-stats-keys.mjs  —  npm run lint:stats-keys
//
// The tiered statistics load asks uir_stats(p) for a NAMED SUBSET of its top-level keys
// (design D3/D4, migration 20260909110000). The key->section map in lib/uir-stats/keys.ts
// is therefore the contract between the SQL and the page, and it is one TypeScript cannot
// hold up: the store hands a section's cards the merged object typed as a complete result,
// so a card reading a key its section forgot to list gets `undefined` from an object the
// type system says is fully populated. Nothing fails to compile; the card renders empty.
//
// Four assertions, over three files that have no other reason to agree:
//
//   1. SQL <-> TS. The migration's own `v_known` list must equal UIR_RESULT_KEYS.
//      (The other half -- "UIR_RESULT_KEYS lists every key of UirStatsResult" -- is a
//      compile-time assertion inside keys.ts, because only TypeScript knows that type.)
//   2. Reachability. Every key must appear in at least one list something actually asks
//      for. A key nothing requests is a grouped pass that will never be looked at.
//   3. Section coverage. For every <TieredSection id="x"> on the dashboard: the keys the
//      section's own JSX reads, plus the keys every component rendered inside it reads,
//      must all be listed for that section.
//   4. Compare coverage. Anything read off the `previous` window must be in
//      UIR_COMPARE_KEYS, or the compare call will not have fetched it.
//
// Exit 1 on any violation. Matchers live in scripts/lib/stats-keys-matchers.mjs and are
// unit-tested, including the fixtures that must come back RED, in
// scripts/__tests__/stats-keys-matchers.test.ts.
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  sqlKnownKeys, tsStringList, tsRecordOfLists, importMap, tieredSectionBlocks, jsxTags,
  componentKeyReads, identKeyReads, namedKeyReads, scrubComments, missing,
} from './lib/stats-keys-matchers.mjs'

const PAGES = [{
  label: 'UIR Statistics',
  keysFile: 'lib/uir-stats/keys.ts',
  typeName: 'UirStatsResult',
  dashboard: 'app/dashboard/reports/securityassistant/uir/stats/UirStatsDashboard.tsx',
  componentDirs: ['components/uir-stats', 'components/stats'],
  resultKeys: 'UIR_RESULT_KEYS',
  sectionMap: 'UIR_KEYS_BY_SECTION',
  cardMap: 'UIR_KEYS_BY_CARD',
  compareKeys: 'UIR_COMPARE_KEYS',
  // Lists that make a key reachable without belonging to a rendered section.
  otherLists: ['UIR_SHELL_KEYS', 'UIR_INSIGHT_KEYS', 'UIR_SUMMARY_KEYS', 'UIR_COMPARE_KEYS'],
  // The identifier the always-mounted parts of the page read the shell through.
  shellIdent: 'shellResult',
  shellList: 'UIR_SHELL_KEYS',
  // The helpers that take the PREVIOUS window as their second argument. The dashboard
  // hands `previous` to them whole, so scanning the page alone leaves the compare arm
  // vacuous -- which it was, until a control on ci-stats came back green.
  compareReaders: ['lib/uir-stats/summary.ts', 'lib/uir-stats/insights.ts', 'lib/uir-stats/deltas.ts'],
  // Every migration that defines the RPC; the LAST one that carries a v_known list wins.
  rpc: 'uir_stats',
}, {
  label: 'Critical Incident Statistics',
  keysFile: 'lib/ci-stats/keys.ts',
  typeName: 'CiStatsResult',
  dashboard: 'app/dashboard/reports/securityassistant/critical-incident/stats/CiStatsDashboard.tsx',
  // ci-stats has its own cards, shares the generic ones in components/stats, and reuses
  // half a dozen from components/uir-stats (Section, KpiTile, SummaryCard, ChartCard,
  // StatusStack, TypeMatrix, RiskByPeriod). The last two are typed off UirStatsResult and
  // are handed a hand-built slice, so their keys are read from the dashboard's own
  // `r.<key>` reads instead -- which is exactly what the section arm below does.
  componentDirs: ['components/ci-stats', 'components/stats', 'components/uir-stats'],
  resultKeys: 'CI_RESULT_KEYS',
  sectionMap: 'CI_KEYS_BY_SECTION',
  cardMap: 'CI_KEYS_BY_CARD',
  compareKeys: 'CI_COMPARE_KEYS',
  otherLists: ['CI_SHELL_KEYS', 'CI_INSIGHT_KEYS', 'CI_SUMMARY_KEYS', 'CI_COMPARE_KEYS'],
  shellIdent: 'shellResult',
  shellList: 'CI_SHELL_KEYS',
  compareReaders: ['lib/ci-stats/summary.ts', 'lib/ci-stats/insights.ts', 'lib/ci-stats/deltas.ts'],
  rpc: 'ci_stats',
}]

const problems = []
let filesRead = 0
const read = (p) => { filesRead++; return readFileSync(p, 'utf8') }

function latestKnownKeys(rpc) {
  const dir = 'supabase/migrations'
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  let found = null, from = null
  for (const f of files) {
    const src = read(join(dir, f))
    if (!src.includes(`function public.${rpc}(`)) continue
    const keys = sqlKnownKeys(src)
    if (keys) { found = keys; from = f }
  }
  return { keys: found, from }
}

for (const page of PAGES) {
  const keysSrc = read(page.keysFile)
  const declared = tsStringList(keysSrc, page.resultKeys)
  if (!declared) { problems.push(`${page.keysFile}: could not read ${page.resultKeys} — the matcher is blind, not the file clean`); continue }

  // 1. SQL <-> TS.
  const { keys: sqlKeys, from } = latestKnownKeys(page.rpc)
  if (!sqlKeys) {
    problems.push(`no migration defines public.${page.rpc}(p) with a v_known key list — ${page.resultKeys} has nothing to agree with`)
  } else {
    for (const k of missing(sqlKeys, declared)) problems.push(`${page.rpc} builds '${k}' (${from}) but ${page.resultKeys} does not list it`)
    for (const k of missing(declared, sqlKeys)) problems.push(`${page.resultKeys} lists '${k}' but ${page.rpc} (${from}) never builds it`)
  }

  const sections = tsRecordOfLists(keysSrc, page.sectionMap)
  const cards = tsRecordOfLists(keysSrc, page.cardMap)
  if (!sections || !cards) { problems.push(`${page.keysFile}: could not read ${page.sectionMap} / ${page.cardMap}`); continue }
  const compare = tsStringList(keysSrc, page.compareKeys) ?? []

  // 2. Reachability.
  const reachable = new Set()
  for (const list of page.otherLists) for (const k of tsStringList(keysSrc, list) ?? []) reachable.add(k)
  for (const ks of Object.values(sections)) for (const k of ks) reachable.add(k)
  for (const ks of Object.values(cards)) for (const k of ks) reachable.add(k)
  // PANEL_BASE_KEYS is a module-local const, not exported; read it the same way.
  for (const name of ['PANEL_BASE_KEYS', 'CI_PANEL_BASE_KEYS']) {
    for (const k of tsStringList(keysSrc, name) ?? []) reachable.add(k)
  }
  for (const k of declared) {
    if (!reachable.has(k)) problems.push(`'${k}' is built by ${page.rpc} but nothing asks for it — map it to a section or drop it from the SQL`)
  }
  for (const [id, ks] of Object.entries(sections)) {
    for (const k of missing(ks, declared)) problems.push(`${page.sectionMap}.${id} names '${k}', which ${page.rpc} does not build`)
  }
  for (const [id, ks] of Object.entries(cards)) {
    for (const k of missing(ks, declared)) problems.push(`${page.cardMap}.${id} names '${k}', which ${page.rpc} does not build`)
  }

  // 3 + 4. What the dashboard and its cards actually read.
  const dash = read(page.dashboard)
  const imports = importMap(dash)
  const componentSrc = new Map()
  for (const dir of page.componentDirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.tsx') || f.endsWith('.test.tsx')) continue
      componentSrc.set(`${dir}/${f}`, read(join(dir, f)))
    }
  }
  const keyReadsFor = new Map()
  for (const [path, src] of componentSrc) keyReadsFor.set(path, componentKeyReads(src, declared, page.typeName))

  // ANTI-BLINDNESS. Every guard here matches text, and the failure mode of a text matcher
  // is a clean run over a file it could not read. A component that takes a whole
  // `result: ${page.typeName}` prop necessarily dereferences it; if the matcher extracts
  // NOTHING from one, it has gone blind on that file and the coverage arm below is
  // vacuous for every section that renders it. That is a failure, not a pass.
  for (const [path, src] of componentSrc) {
    if (!new RegExp(`result\\??:\\s*${page.typeName}\\b`).test(scrubComments(src))) continue
    if ((keyReadsFor.get(path) ?? []).length === 0) {
      problems.push(`${path} takes a whole ${page.typeName} but no key read could be extracted from it — the matcher is blind, not the file clean`)
    }
  }

  const blocks = tieredSectionBlocks(dash)
  const rendered = Object.keys(blocks)
  if (rendered.length === 0) problems.push(`${page.dashboard}: no <TieredSection id="…"> found — the matcher is blind, not the page clean`)
  for (const [id, chunk] of Object.entries(blocks)) {
    const listed = sections[id]
    if (!listed) { problems.push(`${page.dashboard} renders section '${id}', which ${page.sectionMap} does not list`); continue }
    // What the section's own JSX reads off the render-prop argument.
    const own = identKeyReads(chunk, declared, ['r'])
    // ...plus what every card inside it reads.
    const viaCards = []
    for (const tag of jsxTags(chunk)) {
      const mod = imports[tag]
      if (!mod) continue
      const path = `${mod.replace('@/', '')}.tsx`
      const reads = keyReadsFor.get(path)
      if (reads) viaCards.push(...reads.map((k) => [k, tag]))
    }
    for (const k of missing(own, listed)) problems.push(`section '${id}' reads '${k}' in the dashboard but ${page.sectionMap}.${id} does not list it`)
    for (const [k, tag] of viaCards) {
      if (!listed.includes(k)) problems.push(`<${tag}> inside section '${id}' reads '${k}' but ${page.sectionMap}.${id} does not list it`)
    }
    for (const k of namedKeyReads(chunk, declared, 'previous')) {
      if (!compare.includes(k)) problems.push(`section '${id}' reads previous.${k} but ${page.compareKeys} does not fetch it`)
    }
  }

  // The always-mounted half: everything read through the shell identifier must be tier 1.
  const outside = Object.values(blocks).reduce((s, b) => s.replace(b, ''), dash)
  const shellListed = tsStringList(keysSrc, page.shellList) ?? []
  for (const k of missing(namedKeyReads(dash, declared, page.shellIdent), shellListed)) {
    problems.push(`${page.dashboard} reads ${page.shellIdent}.${k} but ${page.shellList} does not fetch it — that read happens on every render`)
  }
  for (const k of namedKeyReads(outside, declared, 'previous')) {
    if (!compare.includes(k)) problems.push(`${page.dashboard} reads previous.${k} above the sections but ${page.compareKeys} does not fetch it`)
  }

  // ...and the helpers the page hands `previous` to whole. Without this the compare arm
  // is satisfied by whatever the JSX happens to dereference inline, which on the CI page
  // is nothing at all: every comparison is baked into buildSummary / notableChanges /
  // kpiDeltas. A control that came back GREEN is what found the hole.
  let compareReadsSeen = 0
  for (const file of page.compareReaders ?? []) {
    if (!existsSync(file)) { problems.push(`${file} is listed as a compare reader but does not exist`); continue }
    const src = scrubComments(read(file))
    const reads = [...namedKeyReads(src, declared, 'prev'), ...namedKeyReads(src, declared, 'previous')]
    compareReadsSeen += reads.length
    for (const k of new Set(reads)) {
      if (!compare.includes(k)) problems.push(`${file} reads the previous window's '${k}' but ${page.compareKeys} does not fetch it`)
    }
  }
  if ((page.compareReaders ?? []).length && compareReadsSeen === 0) {
    problems.push(`no previous-window read could be extracted from ${page.label}'s compare readers — the matcher is blind, not the files clean`)
  }
  console.log(`${page.label}: ${declared.length} keys · ${rendered.length} rendered sections · ${componentSrc.size} component files`)
}

if (problems.length) {
  console.error(`\n✗ stats keys: ${problems.length} problem(s)\n`)
  for (const p of problems) console.error(`  - ${p}`)
  console.error('\nSee lib/uir-stats/keys.ts and scripts/lib/stats-keys-matchers.mjs.')
  process.exit(1)
}
console.log(`✓ stats keys: no violations (${filesRead} files read)`)
