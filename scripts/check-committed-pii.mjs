#!/usr/bin/env node
// scripts/check-committed-pii.mjs — `npm run lint:pii`
//
// Personal data never enters the repo: names, mobile numbers, government ID numbers and personal
// e-mail addresses of guards and store staff are sensitive personal information under the
// Philippine Data Privacy Act, and a repo is copied into every clone, CI log and review tool.
// Three rules, NO baseline (the tree sits at zero):
//
//   Rule L — docs/ is an allowlist: a tracked docs/ file that matches no DOCS_ALLOWLIST entry is red. The tree is
//            published; plans, specs, ship reports, audits and investigations live in the private archive.
//   Rule D — a tracked data or binary file (xls xlsx xlsm xlsb ods csv tsv numbers parquet sqlite sqlite3 db
//            mdb accdb pdf doc docx zip 7z rar png jpg jpeg gif webp ttf otf woff woff2) is red unless it is on
//            DATA_FILE_ALLOWLIST (scripts/lib/public-asset-allowlist.json) with its sha256 and an honest reason,
//            and its content still matches the hash. Sheets and exports live outside git.
//   Rule P — personal-data SHAPES in tracked text files: PH mobile numbers, SSS / PhilHealth / TIN /
//            Pag-IBIG numbers, and e-mail addresses at personal free-mail or McDonald's domains.
//            Excused only by (a) an obviously synthetic value (0900… phones, repeated / ascending
//            digits, an e-mail whose local part ends in `+synthetic`), (b) `pii-ok: <reason>` in a
//            REAL comment on the line or the line above, or (c) a file-level entry for a file that
//            cannot hold a comment (json, csv, tsv).
//
// The rules, the exemptions and what the scan cannot see: scripts/lib/committed-pii-matchers.mjs.
// The guard NEVER prints a value: a finding is file:line:col, the rule and a masked shape.
//
// SCANNED: every file `git ls-files` lists, minus images / fonts / media, package-lock.json and the
// guard's own fixture folder (scripts/fixtures/committed-pii/ — read only by the self-test).
// ⚠️ It only sees what git lists: a new file that is neither tracked nor `git add`ed is NOT scanned
// (CI always sees the committed set). Stage first, then run it.
//
// ANTI-BLINDNESS, every run:
//   (1) a SELF-TEST on the planted fixtures — one hit per rule, decoys, synthetic values, markers in
//       every comment syntax, markers inside strings / template literals / docstrings / code spans.
//       The result must equal FIXTURE_EXPECTED exactly (file by file, count by count) or the run
//       exits 2: a matcher that matches nothing prints the same clean run as one that read everything;
//   (2) scanned-file floors (total, and per comment syntax) — a `git ls-files` typo or a narrowed
//       extension map exits 2 instead of passing over nothing;
//   (3) a text file that cannot be read as text (a NUL byte in a file of unknown type) is a finding,
//       not a skip; allowlist entries must exist and must suppress something.
//
// Usage:
//   node scripts/check-committed-pii.mjs                     # self-test, then the whole tracked tree
//   node scripts/check-committed-pii.mjs <file...>           # self-test, then just those files
//   node scripts/check-committed-pii.mjs --summary           # `file  rule  count` table instead of a list
//   node scripts/check-committed-pii.mjs --all               # lift the 200-line cap on the list
//   node scripts/check-committed-pii.mjs --list              # print the allowlists and every honoured marker
//   node scripts/check-committed-pii.mjs --hashes            # `npm run lint:pii:hashes`: allowlist entries (sha256, reason left empty) for every
//                                                            # tracked binary that is unlisted or changed — fill in the reason after looking at it
//   node scripts/check-committed-pii.mjs --self-test-only    # just the self-test
//   (--fixture-dir=<dir> points the self-test elsewhere — the tests use it to prove exit 2)
// Exit 0 clean · 1 findings · 2 the guard is blind (self-test mismatch / floor).

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DATA_FILE_ALLOWLIST,
  DOCS_ALLOWLIST,
  DOCS_RULE_MESSAGE,
  FILE_RULE_ALLOWLIST,
  FIXTURE_DIR,
  allowlistProblems,
  commentKind,
  dataFileFindings,
  docsAllowlistProblems,
  docsFindings,
  evaluateFixtures,
  fileClass,
  scanText,
  sha256OfFile,
} from './lib/committed-pii-matchers.mjs'

// Floors: the tracked tree had 8,590 text-scanned files on 2026-10-12 (the rest are images, fonts,
// binary data files and the lockfile). A floor well below it, so ordinary churn (a clean-up deleting
// a few hundred one-off scripts or reports) never trips it but a blind scan does. Raise it, never
// lower it, without saying why.
const MIN_TEXT_FILES = 7500
// Per comment syntax (marker support), seen on 2026-10-12: c 6613, sql 984, md 740, html 112, py 62,
// hash 30, css 1, other 48. Floors at roughly 75-80%: a mis-mapped extension reads as ZERO files.
// Lowered 2026-11-19 (public-copy prep) for md 500 -> 15 and html 60 -> 5, and only for those two: docs/ became an
// allowlist and ~970 plan / spec / ship-report / brainstorm files left the tree (md 22 and html 8 remain; c 9727,
// sql 1391, text 11379 did not move).
const MIN_BY_KIND = { c: 5000, sql: 700, md: 15, html: 5, py: 20, hash: 10, css: 1 }

const CAP = 200

function parseArgs(argv) {
  const flags = new Set()
  const files = []
  let fixtureDir = FIXTURE_DIR
  for (const a of argv) {
    if (a.startsWith('--fixture-dir=')) fixtureDir = a.slice('--fixture-dir='.length)
    else if (a.startsWith('--')) flags.add(a)
    else files.push(a)
  }
  return { flags, files, fixtureDir }
}

/** Read the planted fixtures and compare them with FIXTURE_EXPECTED: { ok, problems, total, expectedTotal }. */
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

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 })
  return out.split('\0').filter(Boolean)
}

function main() {
  const { flags, files: explicit, fixtureDir } = parseArgs(process.argv.slice(2))

  const self = runSelfTest(fixtureDir)
  if (!self.ok) {
    console.error('✗ committed-pii guard: self-test failed — the matcher or its planted fixtures drifted (the guard is blind or wrong):\n')
    for (const p of self.problems) console.error(`  ${p}`)
    process.exit(2)
  }
  const selfLine = `self-test ${self.total}/${self.expectedTotal} planted findings`
  if (flags.has('--self-test-only')) {
    console.log(`✓ committed-pii guard: ${selfLine}`)
    return
  }

  const tracked = explicit.length ? explicit : trackedFiles()
  if (flags.has('--hashes')) {
    for (const d of dataFileFindings(tracked.filter((f) => existsSync(f)))) {
      console.log(JSON.stringify({ path: d.file, sha256: sha256OfFile(d.file), reason: '' }))
    }
    return
  }
  const inFixtures = (f) => f.startsWith(FIXTURE_DIR)
  const present = tracked.filter((f) => !inFixtures(f) && existsSync(f))
  const gone = tracked.filter((f) => !inFixtures(f) && !existsSync(f)).length

  const findings = [] // { file, line, col, rule, detail }
  const unreadable = []
  const used = new Map() // path -> Set of rule kinds a file-level entry suppressed
  const firstLines = new Map()
  const markerRows = []
  const tally = { text: 0, skipped: 0, dataOnly: 0, byKind: {}, synthetic: 0, marked: 0, allowlisted: 0, raw: 0, inComments: 0, withReason: 0, withoutReason: 0, nulSource: 0 }

  // Rule D
  for (const d of dataFileFindings(present)) {
    findings.push({
      file: d.file, line: 0, col: 0, rule: 'D',
      detail: d.why === 'hash-mismatch'
        ? `.${d.ext} file changed since it was approved: its sha256 no longer matches DATA_FILE_ALLOWLIST (look at it again, then re-approve: npm run lint:pii:hashes)`
        : `.${d.ext} data / binary file is not on DATA_FILE_ALLOWLIST (sheets and exports live outside git; an asset needs a sha256 entry: npm run lint:pii:hashes)`,
    })
  }

  // Rule L
  for (const d of docsFindings(present)) findings.push({ file: d.file, line: 0, col: 0, rule: 'L', detail: DOCS_RULE_MESSAGE })

  // Rule P
  for (const f of present) {
    const cls = fileClass(f)
    if (cls === 'skip') { tally.skipped++; continue }
    if (cls === 'data-only') { tally.dataOnly++; continue }
    let buf
    try {
      buf = readFileSync(f)
    } catch (e) {
      if (e.code === 'EISDIR') continue // a submodule / directory entry
      unreadable.push(`${f}  (${e.code})`)
      continue
    }
    const nul = buf.subarray(0, 8192).includes(0)
    const text = buf.toString('utf8')
    const firstLine = text.slice(0, text.indexOf('\n') === -1 ? 200 : text.indexOf('\n'))
    const kind = commentKind(f, firstLine)
    if (nul) {
      if (kind === null) { unreadable.push(`${f}  (binary file of unknown type — add its extension to SKIP_EXTENSIONS if it is an image / font / media file)`); continue }
      tally.nulSource++ // a source file carrying a NUL byte is still text: scan it
    }
    firstLines.set(f, firstLine)
    const r = scanText(f, text, { fileAllowlist: FILE_RULE_ALLOWLIST })
    tally.text++
    tally.byKind[kind ?? 'other'] = (tally.byKind[kind ?? 'other'] ?? 0) + 1
    tally.synthetic += r.synthetic
    tally.marked += r.marked
    tally.raw += r.markers.raw
    tally.inComments += r.markers.inComments
    tally.withReason += r.markers.withReason
    tally.withoutReason += r.markers.withoutReason
    for (const [k, n] of Object.entries(r.allowlisted)) {
      tally.allowlisted += n
      if (!used.has(f)) used.set(f, new Set())
      used.get(f).add(k)
    }
    for (const x of r.findings) findings.push({ file: f, line: x.line, col: x.col, rule: `P ${x.kind}`, detail: x.shape })
    if (flags.has('--list')) for (const m of r.markerList) markerRows.push(`${f}:${m.line}  ${m.valid ? 'ok' : 'REJECTED (no reason)'}  ${m.reason}`)
  }

  // Allowlist hygiene (whole-tree runs only: an explicit file list cannot judge staleness)
  const problems = []
  if (!explicit.length) {
    const trackedSet = new Set(present)
    const missing = (p) => (existsSync(p) && !trackedSet.has(p) ? ' (the file exists but is not tracked — `git add` it first, this guard only sees what git lists)' : '')
    for (const p of allowlistProblems({ dataAllowlist: DATA_FILE_ALLOWLIST, fileAllowlist: FILE_RULE_ALLOWLIST, tracked: trackedSet, used, firstLines })) {
      const m = /^(?:DATA_FILE_ALLOWLIST|FILE_RULE_ALLOWLIST) (\S+): stale/.exec(p)
      problems.push(m ? p + missing(m[1]) : p)
    }
  }

  if (!explicit.length) problems.push(...docsAllowlistProblems({ tracked: new Set(present) }))

  if (flags.has('--list')) {
    console.log('DOCS_ALLOWLIST')
    for (const e of DOCS_ALLOWLIST) console.log(`  ${e.pattern}\n      ${e.consumer}`)
    console.log('DATA_FILE_ALLOWLIST')
    for (const e of DATA_FILE_ALLOWLIST) console.log(`  ${e.path}\n      ${e.reason}`)
    console.log('FILE_RULE_ALLOWLIST')
    for (const e of FILE_RULE_ALLOWLIST) console.log(`  ${e.path}  [${e.rules.join(', ')}]\n      ${e.reason}`)
    console.log(`markers in real comments (${markerRows.length})`)
    for (const r of markerRows) console.log(`  ${r}`)
  }

  // Floors — a blind scan must not read as clean
  if (!explicit.length) {
    const low = []
    if (tally.text < MIN_TEXT_FILES) low.push(`only ${tally.text} text files scanned (floor ${MIN_TEXT_FILES})`)
    for (const [k, min] of Object.entries(MIN_BY_KIND)) {
      if ((tally.byKind[k] ?? 0) < min) low.push(`only ${tally.byKind[k] ?? 0} "${k}"-syntax files scanned (floor ${min})`)
    }
    if (low.length) {
      console.error(`✗ committed-pii guard: the scan is blind — ${low.join('; ')}`)
      process.exit(2)
    }
  }

  const bad = findings.length + problems.length + unreadable.length
  if (bad) {
    const byRule = {}
    for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1
    const files = new Set(findings.map((f) => f.file)).size
    const rules = Object.entries(byRule).map(([r, n]) => `${n} ${r}`).join(', ')
    console.error(`\n✗ committed-pii guard: ${findings.length} finding(s) in ${files} file(s)${rules ? ` (${rules})` : ''}${problems.length ? `, ${problems.length} allowlist problem(s)` : ''}${unreadable.length ? `, ${unreadable.length} unreadable file(s)` : ''}\n`)
    if (flags.has('--summary')) {
      const counts = new Map()
      for (const f of findings) counts.set(`${f.file}  ${f.rule}`, (counts.get(`${f.file}  ${f.rule}`) ?? 0) + 1)
      for (const [k, n] of [...counts].sort()) console.error(`  ${k}  ${n}`)
    } else {
      const shown = flags.has('--all') ? findings : findings.slice(0, CAP)
      for (const f of shown) console.error(f.line ? `  ${f.file}:${f.line}:${f.col}  [${f.rule}]  ${f.detail}` : `  ${f.file}  [${f.rule}]  ${f.detail}`)
      if (shown.length < findings.length) console.error(`  … and ${findings.length - shown.length} more (--all lists every one, --summary counts per file)`)
    }
    for (const p of problems) console.error(`  ${p}`)
    for (const u of unreadable) console.error(`  ${u}`)
    console.error(
      '\n  Fix: remove the personal data (use an invented value — phones in the 0900 range, ids like 12-3456789-0, e-mails tagged name+synthetic@…) and keep sheets / exports outside git.\n' +
        '  A value that is genuinely not personal: `pii-ok: <reason>` in a real comment on that line or the line above (the reason is mandatory).\n' +
        '  A json / csv / tsv file cannot hold a comment: add a FILE_RULE_ALLOWLIST entry; a data file: DATA_FILE_ALLOWLIST — both with an honest reason.\n' +
        '  The guard only sees files git lists: `git add` a new file before running it. Values are never printed; shapes are masked (# = a digit).\n',
    )
    process.exit(1)
  }

  const kinds = Object.entries(tally.byKind).map(([k, n]) => `${k} ${n}`).join(', ')
  console.log(
    `✓ committed-pii guard: no violations (${tally.text} text file(s) scanned [${kinds}], ${tally.dataOnly} binary data file(s) judged by name and hash, ` +
      `${tally.skipped} image/font/media/lockfile skipped${gone ? `, ${gone} tracked-but-absent skipped` : ''}; ` +
      `${tally.synthetic} synthetic value(s) and ${tally.marked} marked shape(s) excused, ${tally.allowlisted} by file-level entry; ` +
      `markers: ${tally.raw} token(s), ${tally.inComments} in real comments (${tally.withReason} with a reason, ${tally.withoutReason} without); ${selfLine})`,
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
