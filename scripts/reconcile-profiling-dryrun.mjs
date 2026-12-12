// READ-ONLY dry-run: compare the guards-profiling export against current
// employees, field by field, so the owner can decide what to actually write.
// NOTHING is written.
//
//   node scripts/reconcile-profiling-dryrun.mjs --sheet <fresh recomputed .xlsx> [--report-dir DIR]
//
// The sheet is HR's data and is NOT kept in the repo: --sheet (or $RESEED_SHEET) is required and has
// no in-repo default. Download a FRESH Glide export for the round, keep it outside the repo, delete it
// afterwards. The scratch JSON (it carries names) goes next to the sheet, or to --report-dir; a path
// inside the git worktree is refused.
//
// For each mappable field, per matched guard, classifies the export value as:
//   same       — export == DB (no change)
//   fill       — DB empty, export has a value  (SAFE additive)
//   overwrite  — DB has a value, export differs (RISKIER — owner decides)
//   exportEmpty — export blank, or discarded by a reseed parser (no-op)
//
// ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
// This is an ADVISORY report. The authoritative "what will change" is the
// reseed dry run (`reseed_run_chunked_<date>.py`), which runs the real matching
// and COALESCE server-side. This script exists for the one thing that report
// does not give you: the fill-vs-overwrite split and sample diffs.
//
// As of 2026-09-22 the two agree EXACTLY on all 13 imported fields and on the
// matched count — measured against the reseed dry run on the same export and the
// same live roster: matched 11,171 both sides (direct 11,077 + name 94),
// civil_status 3, contact_number 2, every other imported field 0. There is no
// longer a documented email divergence; both of the RPC's email sanitizers are
// modelled below. ANY disagreement is now a defect in one of the two tools —
// investigate before applying, do not rationalise it.
//
// ⚠️ NOT COVERED, so a 0 here is not evidence about them: `status` and
// `detachment`. The reseed writes both (10 status changes pending on this export
// at the time of writing) and this report says nothing about either. Read the
// reseed dry run for those. Do not let the absence of a row be read as "no
// change" — that misreading is exactly how defect 2 below survived 13 rounds.
//
// ── FOUR DEFECTS FIXED 2026-09-18 (round 16) ────────────────────────────────
// Every count below was wrong before this rewrite. Measured on the 2026-09-18
// export, this script claimed 1,676 civil_status overwrites where the reseed
// would make 3, and showed cross-person email swaps that do not exist.
//
//  1. DUPLICATE GUARD CODES paired a guard against a STRANGER's row. 23 codes
//     in that export carry 2-3 different people (code [code removed] = [name removed], [name removed]
//     AND [name removed]). The old loop walked export rows, so one DB employee was
//     compared against all three and two of those became phantom "overwrites".
//     The reseed skips these groups outright (`skipped_same_code`); so do we,
//     and each DB employee is now visited at most once.
//
//  2. NOT SHIFT-AWARE. Since the 2026-06-03 export the five trailing values sit
//     one physical column LEFT of their headers (see roster_sheet_columns.py).
//     Reading 'ATM Number' by name therefore returned an always-empty column —
//     atm_number silently reported 0 fills / 0 overwrites forever, while the
//     reseed was really updating 50 of them. Now probed, never hardcoded.
//
//  3. DID NOT MODEL THE RESEED'S PARSERS, so it counted changes the reseed
//     discards. civil_status is whitelisted (the export's new "Live-in" is NOT
//     an accepted value and is dropped); contact_number prefers 'Latest
//     Contact' and keeps only the first comma-separated number; a sheet
//     net_worth of 0 means "no fresh data", not zero.
//
//  4. ACCEPTED THE RAW .xls, whose 'Guard Name' column is formula-only with no
//     cached value — so names read blank and the name-match arm quietly died.
//     This now refuses the raw file and tells you how to recompute it.
//
//  5. REPORTED SIX FIELDS THE RESEED NEVER WRITES as though they were pending
//     changes — hdmf_id, supervisor_appraisal_score, pre_orientation_score,
//     travel_time, temporary_residence, frequency_of_seeing_wife appear zero
//     times in reseed_employees_from_xls_*.py. That was ~1,388 phantom changes
//     on the 2026-09-18 export, dwarfing every real one. They are still shown,
//     because a drift there is a genuine data-quality signal and the owner may
//     want them imported one day — but under their own heading, never mixed in
//     with what an apply would actually do.
//
// ── SIX MORE FIXED 2026-09-22 (round 16 review follow-ups) ──────────────────
// All six are the same shape as defect 2: a match arm or a counter that read
// empty/zero for a structural reason and therefore looked like "no change"
// rather than an error.
//
//  6. THE PREV-CODE ARM WAS DEAD for every comma-separated cell. cleanCode()
//     strips commas, so "12730, 12700" became the single impossible code
//     "1273012700" — 912 of 10,185 filled 'Previous Guard Code' cells are
//     comma-separated, so the arm silently missed ~9% of its input.
//
//  7. THE SECOND MATCH ARM WAS THE RPC'S INVERSE — it matched a DB employee
//     whose previous_guard_codes CONTAINS the sheet's CURRENT code. The RPC has
//     no such arm (it does the opposite: DB.guard_code = ANY(sheet.prev_codes)).
//     Wherever it fired, the report described field changes to an existing guard
//     for a row the reseed would INSERT as a duplicate. prev_code was 0 on this
//     export, which is the only reason it misled nobody.
//
//  8. THE NAME ARM USED A LOOSER KEY than either the reseed or the RPC
//     (token-sorted and punctuation-stripped, vs lower(trim())), and skipped
//     shared names instead of taking the oldest created_at as the RPC does.
//
//  9. SAME-NAME/DIFFERENT-CODE ROWS WERE NOT MODELLED. The reseed keeps the
//     highest code and absorbs the rest into prev_codes, so the dropped rows are
//     never imported; this report compared each against its own DB employee.
//     16 rows on this export. The same-code check was also case-SENSITIVE here
//     and case-insensitive in the reseed.
//
// 10. CODELESS ROWS WERE EXCLUDED WHOLESALE, but the runner drops only the
//     shadows and the unmatched — the remaining 95 ARE imported via the name
//     arm. Excluding them under-counted this report by ~95 guards.
//
// 11. NEITHER EMAIL SANITIZER WAS MODELLED (already held by another employee /
//     duplicated within the payload). Once 10 was fixed this surfaced as 52
//     phantom email fills, against 0 from the authority.
//
// Also fixed here: toDate() rendered via toISOString() on an Asia/Manila host,
// so a "Month D, YYYY" cell came back one day early (latent on this export,
// live in the 6,763 "Month D, YYYY" exit-block dates); the employees read was
// paged with no ORDER BY and no exact-count cross-check; and loadJunkRules()
// silently ignored any non-numeric junk code while still passing its own
// "empty skip-list" guard.

import * as XLSX from 'xlsx'
import * as fs from 'fs'
import * as path from 'path'
import { createClient } from '@supabase/supabase-js'
import { execFileSync } from 'child_process'
XLSX.set_fs(fs)

const NO_SHEET_MSG =
  'No source sheet: pass --sheet PATH (or set RESEED_SHEET) - a FRESH Glide export of the guard profiling sheet ' +
  '(recomputed to .xlsx), kept OUTSIDE the repo and deleted after the round.'
function flag(name) {
  const argv = process.argv.slice(2)
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (i < 0) return undefined
  return argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1]
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(
    'usage: node scripts/reconcile-profiling-dryrun.mjs --sheet PATH [--report-dir DIR]\n' +
    '  --sheet PATH      fresh Glide export (recomputed .xlsx), kept OUTSIDE the repo and deleted after the round;\n' +
    '                    required unless $RESEED_SHEET is set\n' +
    '  --report-dir DIR  where _reconcile_dryrun.json (it carries names) goes; default: the sheet\'s folder;\n' +
    '                    never inside the git worktree')
  process.exit(0)
}
function die(msg) { console.error(msg); process.exit(2) }
const repoRoot = (() => {
  const here = path.dirname(new URL(import.meta.url).pathname)
  try { return fs.realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' }).trim()) }
  catch { return fs.realpathSync(path.resolve(here, '..')) }
})()
const insideRepo = (p) => { const r = path.relative(repoRoot, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)) }
const SHEET_ARG = flag('sheet') || process.env.RESEED_SHEET
if (!SHEET_ARG) die(NO_SHEET_MSG)
if (!fs.existsSync(SHEET_ARG)) { console.error(`Sheet not found: ${SHEET_ARG} - pass --sheet PATH to a fresh Glide export (.xlsx).`); process.exit(1) }
const SRC = fs.realpathSync(SHEET_ARG)
if (insideRepo(SRC)) die(`Sheet is inside the git worktree (${SRC}): keep the export outside the repo and delete it after the round.`)
// Canonicalise the report folder the way the sheet is: a symlinked --report-dir that points
// into the repo must not slip past insideRepo(). A folder that does not exist yet is resolved
// through its deepest existing ancestor BEFORE it is created, so nothing is ever made in the repo.
const realpathLoose = (p) => {
  const rest = []
  let cur = path.resolve(p)
  const present = (q) => { try { fs.lstatSync(q); return true } catch { return false } }
  while (!present(cur)) { rest.unshift(path.basename(cur)); const up = path.dirname(cur); if (up === cur) break; cur = up }
  return path.join(fs.realpathSync(cur), ...rest)
}
const REPORT_ARG = flag('report-dir') || path.dirname(SRC)
let OUT_DIR
try { OUT_DIR = realpathLoose(REPORT_ARG) } catch { die(`Cannot resolve the report folder (${REPORT_ARG}) - pass --report-dir DIR outside the repo.`) }
const REPORT_IN_REPO_MSG = (d) => `Report folder is inside the git worktree (${d}): it carries names - pass --report-dir DIR outside the repo.`
if (insideRepo(OUT_DIR)) die(REPORT_IN_REPO_MSG(OUT_DIR))
fs.mkdirSync(OUT_DIR, { recursive: true })
OUT_DIR = fs.realpathSync(OUT_DIR)
if (insideRepo(OUT_DIR)) die(REPORT_IN_REPO_MSG(OUT_DIR))
const OUT_JSON = path.join(OUT_DIR, '_reconcile_dryrun.json')
// writeFileSync follows a symlink: a pre-planted one could redirect the names into the repo.
const refuseSymlinkOutput = () => {
  let st = null
  try { st = fs.lstatSync(OUT_JSON) } catch { /* not there yet - fine */ }
  if (st && st.isSymbolicLink()) die(`Report file is a symlink (${OUT_JSON}): refusing to write through it - remove it or pick another --report-dir.`)
}
refuseSymlinkOutput()
const env = Object.fromEntries(
  fs.readFileSync('.env.local', 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => {
    const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]
  }),
)
const supa = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })

const normCode = (c) => (c == null ? '' : String(c).trim().toUpperCase())
const cleanCode = (c) => normCode(c).replace(/[^A-Z0-9]/g, '')
const JUNK = new Set(['', 'UNKNOWN', 'UN', 'NA', 'NONE', 'TBD', 'TBA', 'NIL', 'NULL'])
const isJunk = (cc) => cc.length < 2 || JUNK.has(cc)
// The reseed's dedupe() and the RPC's name arm BOTH key on lower(trim(name)) —
// the raw name. This file used to carry a token-sorted, punctuation-stripped
// `normName` and model both of them with it; that key is strictly LOOSER, so it
// matched word-order variants the reseed does not match, and skipped shared names
// the reseed does update. Model the real thing, not a friendlier version of it.
const exactName = (n) => (n == null ? '' : String(n).replace(/\s+/g, ' ').trim().toLowerCase())
// Mirrors reseed parse_prev_codes_field: the cell holds a COMMA-SEPARATED list.
// cleanCode() strips the commas, so "12730, 12700" became the single impossible
// code "1273012700" and the prev-code arm could never fire — 912 of 10,185 filled
// cells in the 2026-09-18 export are comma-separated, i.e. the arm was dead for
// ~9% of rows and read as "no match", never as an error.
// Order matters: strip the "12730.0" float artifact BEFORE cleanCode, which
// removes the '.' and would otherwise turn it into "127300".
const prevCodes = (cell, current) => {
  const out = []
  for (const part of String(cell ?? '').split(',')) {
    let p = part.trim()
    if (!p || p.toUpperCase() === 'UNKNOWN') continue
    if (/^\d+\.0$/.test(p)) p = p.split('.')[0]
    p = cleanCode(p)
    if (!p || isJunk(p) || p === current || out.includes(p)) continue
    out.push(p)
  }
  return out
}

// ── junk/test rows: single source of truth is reseed_junk_codes.py ──────────
function loadJunkRules() {
  const p = path.join('scripts', 'reseed_junk_codes.py')
  const src = fs.readFileSync(p, 'utf8')
  // Read every quoted entry in the JUNK_CODES block, not just digit-only ones:
  // the old /^\s*"(\d+)",/ silently ignored a non-numeric code, and because the
  // resulting set was still non-empty the "refusing to run with an empty
  // skip-list" guard below stayed quiet. A missed junk code means a test record
  // is compared as if it were a real guard.
  const codesBlock = src.match(/JUNK_CODES[^=]*=\s*\{([\s\S]*?)\}/)
  if (!codesBlock) {
    console.error(`could not locate the JUNK_CODES block in ${p}`)
    process.exit(1)
  }
  const codes = new Set([...codesBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1].trim()))
  const subsBlock = src.match(/JUNK_NAME_SUBSTRINGS[^=]*=\s*\(([\s\S]*?)\)/)
  const subs = subsBlock ? [...subsBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : []
  if (!codes.size || !subs.length) {
    console.error(`could not parse junk rules out of ${p} — refusing to run with an empty skip-list`)
    process.exit(1)
  }
  return { codes, subs }
}
const JUNK_RULES = loadJunkRules()
const isJunkRow = (code, name) => {
  if (code && JUNK_RULES.codes.has(String(code).trim())) return true
  if (name) { const n = String(name).toLowerCase().split(/\s+/).filter(Boolean).join(' '); return JUNK_RULES.subs.some((s) => n.includes(s)) }
  return false
}

// ── exit-block shift detection — mirrors roster_sheet_columns.resolve_exit_block
const EXIT_BLOCK = [
  ['date_resigned', 'Date Resigned'], ['date_dismissed', 'Date Dismissed'],
  ['date_backed_out', 'Date Backed Out'], ['awol_date', 'AWOL Date'], ['atm_number', 'ATM Number'],
]
const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december']
function looksLikeDate(raw) {
  if (raw == null || raw === '') return false
  if (raw instanceof Date) return true
  const s = String(raw).trim()
  if (!s) return false
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return true
  const m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/)
  return !!(m && MONTHS.includes(m[1].toLowerCase()))
}
function resolveExitBlock(header, rows) {
  const idx = {}
  header.forEach((h, i) => { if (h != null) idx[String(h).trim()] = i })
  const missing = EXIT_BLOCK.filter(([, l]) => !(l in idx)).map(([, l]) => l)
  if (missing.length) { console.error(`header(s) missing from sheet: ${missing.join(', ')}`); process.exit(1) }
  const atmI = idx['ATM Number'], firstI = idx['Date Resigned'], leftI = firstI - 1
  if (leftI < 0) { console.error("'Date Resigned' is the first column; cannot probe"); process.exit(1) }
  let atmFilled = 0, leftDates = 0
  for (const r of rows) {
    if (atmI < r.length && r[atmI] != null && r[atmI] !== '') atmFilled++
    if (leftI < r.length && looksLikeDate(r[leftI])) leftDates++
  }
  if (atmFilled > 0 && leftDates === 0) {
    const m = {}; for (const [f, l] of EXIT_BLOCK) m[f] = idx[l]
    return { mapping: m, shifted: false, evidence: `aligned (ATM Number filled on ${atmFilled} rows)` }
  }
  if (atmFilled === 0 && leftDates > 0) {
    const m = {}; for (const [f, l] of EXIT_BLOCK) m[f] = idx[l] - 1
    return { mapping: m, shifted: true, evidence: `shifted -1 (ATM Number empty; ${leftDates} date-like values under ${JSON.stringify(String(header[leftI]).trim())})` }
  }
  console.error('cannot determine exit-block alignment — refusing to guess.\n' +
    `  'ATM Number' non-empty on ${atmFilled} rows (expect 0 if shifted, >0 if aligned)\n` +
    `  ${JSON.stringify(String(header[leftI]).trim())} date-like on ${leftDates} rows (expect >0 if shifted, 0 if aligned)`)
  process.exit(1)
}

// ── value normalizers ───────────────────────────────────────────────────────
// MUST stay in lockstep with PLACEHOLDER_VALUES in
// scripts/reseed_employees_from_xls_2026_09_18.py. A token this set calls empty but
// the reseed WRITES is invisible to this cross-check by construction — the two tools
// would "agree" while the reseed put "--" in a PhilHealth PIN (it did, once, on the
// 2026-09-18 export). Divergence here is therefore a checker-integrity bug, not a
// cosmetic one.
const EMPTY = new Set(['', 'NONE', 'NAN', 'N/A', 'NA', 'N.A.', '-', '--', '–', '—', '.', 'NULL', 'UNKNOWN'])
const txt = (v) => { const s = String(v ?? '').trim(); return EMPTY.has(s.toUpperCase()) ? '' : s }
// Render a calendar date in the LOCAL zone, never via toISOString(). The host runs
// Asia/Manila (+08:00), where `new Date('August 16, 2017')` is midnight local =
// 2017-08-15T16:00Z, so toISOString().slice(0,10) yields 2017-08-15 — every such
// value reported as a phantom one-day overwrite. Harmless on this export (Birthdate
// and Date Hired arrive as ISO strings) but 6,763 exit-block dates ALREADY arrive as
// "Month D, YYYY", so the shape is live in the sheet and one Glide format change
// away from firing on birth_date.
const ymdLocal = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
const toDate = (v) => {
  if (v == null || v === '') return ''
  if (v instanceof Date) return ymdLocal(v)
  const s = String(v).trim()
  // An ISO-shaped value is already a calendar date — take it verbatim rather than
  // round-tripping it through Date (which reads a bare YYYY-MM-DD as UTC midnight).
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? '' : ymdLocal(d)
}
const toNum = (v) => { const s = String(v ?? '').replace(/[₱,\s]/g, '').trim(); if (s === '' || Number.isNaN(Number(s))) return ''; return String(Number(s)) }

// Mirrors reseed parse_civil: whitelist, else discarded (COALESCE keeps DB).
const ALLOWED_CIVIL = new Set(['single', 'married', 'widowed', 'separated', 'divorced'])
const civil = (v) => { const s = txt(v).toLowerCase(); return ALLOWED_CIVIL.has(s) ? s : '' }
// Mirrors reseed net_worth protection: a sheet 0 means "no fresh data".
const netWorth = (v) => { const n = toNum(v); return n === '' || Number(n) === 0 ? '' : n }

const FIELDS = [
  { ex: 'Birthdate', db: 'birth_date', norm: toDate },
  { ex: 'Gender', db: 'gender', norm: txt },
  { ex: 'Civil Status', db: 'civil_status', norm: civil },
  { ex: 'Religion', db: 'religion', norm: txt },
  // reseed parse_contact: prefer 'Latest Contact', keep only the first number.
  { ex: 'Contact Number', db: 'contact_number', norm: txt, pick: (r) => (txt(r['Latest Contact']) || txt(r['Contact Number'])).split(',')[0].trim() },
  { ex: 'Email Address', db: 'email', norm: (v) => txt(v).toLowerCase() },
  { ex: 'Educational Attainment', db: 'educational_attainment', norm: txt },
  { ex: 'SSS no.', db: 'sss_number', norm: txt },
  { ex: 'BIR TIN', db: 'bir_tin', norm: txt },
  { ex: 'PhilHealth PIN', db: 'philhealth_prn', norm: txt },
  { ex: 'ATM Number', db: 'atm_number', norm: txt, exitField: 'atm_number' },
  { ex: 'Date Hired', db: 'start_date', norm: toDate },
  { ex: 'Networth', db: 'net_worth', norm: netWorth, protected: true },
  // ── NOT staged by the reseed (defect 5). Data-quality signal only. ────────
  { ex: 'HDMF ID', db: 'hdmf_id', norm: txt, imported: false },
  { ex: 'Appraisal Score', db: 'supervisor_appraisal_score', norm: txt, imported: false },
  { ex: 'Pre Orientation Score', db: 'pre_orientation_score', norm: txt, imported: false },
  { ex: 'Travel Time', db: 'travel_time', norm: txt, imported: false },
  { ex: 'Temporary Residence (complete)', db: 'temporary_residence', norm: txt, imported: false },
  { ex: 'Frequency of Seeing Wife', db: 'frequency_of_seeing_wife', norm: txt, imported: false },
]
const IMPORTED = FIELDS.filter((f) => f.imported !== false)
const NOT_IMPORTED = FIELDS.filter((f) => f.imported === false)
const dbCols = ['id', 'guard_code', 'previous_guard_codes', 'full_name', 'created_at', ...FIELDS.map((f) => f.db)]

// ── load the sheet ──────────────────────────────────────────────────────────
const wb = XLSX.read(fs.readFileSync(SRC), { cellDates: true })
const ws = wb.Sheets[wb.SheetNames[0]]
const grid = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, raw: false })
const header = grid[0]
const gridRows = grid.slice(1)
const iName = header.indexOf('Guard Name')
if (iName < 0) { console.error("sheet has no 'Guard Name' column"); process.exit(1) }

// DEFECT 4 GUARD: the raw .xls leaves Guard Name formula-blank.
const namesFilled = gridRows.filter((r) => String(r[iName] ?? '').trim() !== '').length
if (namesFilled < gridRows.length * 0.5) {
  console.error(
    `'Guard Name' is blank on ${gridRows.length - namesFilled} of ${gridRows.length} rows — this is the RAW export.\n` +
    'That column is formula-only with no cached value, so the name-match arm cannot work.\n' +
    'Recompute it first, then pass the .xlsx:\n' +
    "  /Applications/LibreOffice.app/Contents/MacOS/soffice --headless --convert-to xlsx --outdir <folder outside the repo> <the downloaded .xls>")
  process.exit(1)
}

const exitBlock = resolveExitBlock(header, gridRows)
const objRows = XLSX.utils.sheet_to_json(ws, { defval: null, raw: false })

// ── DEFECT 1 GUARD: drop junk rows and same-code/different-name groups ──────
// Mirrors reseed dedupe() in two passes. Both used to diverge:
//   * the same-code name comparison was CASE-SENSITIVE here and lowercased there,
//     so a "[NAME REMOVED]"/"[name removed]" pair would be skipped by the reseed and compared by
//     this report;
//   * the same-NAME/different-code merge was not modelled at all. The reseed keeps
//     the highest code and absorbs the rest into prev_codes, so the dropped rows
//     are never imported — but this report compared each of them against its own
//     DB employee and counted the differences. 15 rows in the 2026-09-18 export.
const codedGroups = new Map()
const codelessRows = []
let skippedJunk = 0
objRows.forEach((r, i) => {
  if (isJunkRow(r['Guard Code'], r['Guard Name'])) { skippedJunk++; return }
  const cc = cleanCode(r['Guard Code'])
  if (isJunk(cc)) { codelessRows.push({ r, i }); return }
  if (!codedGroups.has(cc)) codedGroups.set(cc, [])
  codedGroups.get(cc).push({ r, i })
})

// Pass 1: a code carrying 2+ different people is a data-quality defect — the
// reseed skips the whole group, so nothing about those people is imported.
let skippedSameCode = 0
const survivors = []
for (const [, list] of codedGroups) {
  const names = new Set(list.map(({ r }) => exactName(r['Guard Name'])).filter(Boolean))
  if (names.size > 1) { skippedSameCode += list.length; continue }
  survivors.push(...list)
}

// Pass 2: one person listed under several codes — highest code wins, the rest are
// absorbed as prev_codes and never imported in their own right.
const byNameSheet = new Map()
for (const item of survivors) {
  const nk = exactName(item.r['Guard Name'])
  if (!nk) continue
  if (!byNameSheet.has(nk)) byNameSheet.set(nk, [])
  byNameSheet.get(nk).push(item)
}
const codeRank = (c) => { const n = Number(cleanCode(c)); return Number.isFinite(n) ? n : -1 }
const droppedMerged = new Set()
let mergedSameName = 0
for (const [, list] of byNameSheet) {
  const codes = new Set(list.map(({ r }) => cleanCode(r['Guard Code'])).filter(Boolean))
  if (codes.size <= 1) continue
  const ordered = [...list].sort((a, b) => codeRank(b.r['Guard Code']) - codeRank(a.r['Guard Code']))
  for (const dropped of ordered.slice(1)) { droppedMerged.add(dropped.i); mergedSameName++ }
}

const usable = []
const seenCode = new Set()
for (const item of survivors) {
  if (droppedMerged.has(item.i)) continue
  const cc = cleanCode(item.r['Guard Code'])
  if (seenCode.has(cc)) continue
  seenCode.add(cc)
  usable.push(item)
}

// ── load employees ──────────────────────────────────────────────────────────
// Paged with a unique ORDER BY and cross-checked against an exact count. Without
// the order, ties resolve arbitrarily per page — rows duplicate and others vanish
// while the page arithmetic still looks right; without the count, a lowered
// server-side max_rows would shrink every number in this report silently, and a
// report that under-counts is indistinguishable from a clean round.
let emps = []
let empsExpected = null
for (let from = 0; ; from += 1000) {
  const { data, error, count } = await supa
    .from('employees')
    .select(dbCols.join(','), { count: 'exact' })
    .order('id', { ascending: true })
    .range(from, from + 999)
  if (error) { console.error(error.message); process.exit(1) }
  if (empsExpected === null && typeof count === 'number') empsExpected = count
  emps = emps.concat(data); if (data.length < 1000) break
}
if (empsExpected !== null && emps.length !== empsExpected) {
  console.error(`short read on employees: got ${emps.length}, count=exact says ${empsExpected} — refusing to report against a partial roster.`)
  process.exit(1)
}
const uniqueIds = new Set(emps.map((e) => e.id)).size
if (uniqueIds !== emps.length) {
  console.error(`paging returned duplicate employees (${emps.length} rows, ${uniqueIds} distinct ids) — refusing to report.`)
  process.exit(1)
}
const byCode = new Map(), byName = new Map()
for (const e of emps) {
  const ck = cleanCode(e.guard_code); if (ck) byCode.set(ck, e)
  const nk = exactName(e.full_name); if (!nk) continue
  if (!byName.has(nk)) byName.set(nk, []); byName.get(nk).push(e)
}
// Codeless rows are NOT simply dropped by the reseed. The runner applies two
// separate guards and what survives them IS imported, through the RPC's name arm
// (94 rows on the 2026-09-18 export — excluding them all under-reported this
// report by ~95 guards against the reseed's own count):
//   * drop_codeless_shadow_rows — a codeless row whose name is ALSO carried by a
//     coded sheet row is an old stint Glide never retired; it would name-match the
//     same employee and overwrite the coded row's employment dates.
//   * the codeless-unmatched drop — no exact name match in the DB means the RPC
//     would INSERT a duplicate, so the runner refuses the row.
const codedSheetNames = new Set(usable.map(({ r }) => exactName(r['Guard Name'])).filter(Boolean))
let codelessShadow = 0, codelessUnmatched = 0
for (const item of codelessRows) {
  const nm = exactName(item.r['Guard Name'])
  if (!nm) { codelessUnmatched++; continue }
  if (codedSheetNames.has(nm)) { codelessShadow++; continue }
  if (!byName.has(nm)) { codelessUnmatched++; continue }
  usable.push(item)
}


// Mirrors the server-side cascade in _reseed_employees_run (migration
// 20260812153000), arm for arm. Getting this wrong in EITHER direction produces a
// confidently wrong report, so the divergences that used to exist are spelled out:
//
//   * Arm 2 used to be `byPrev.has(gc)` — a DB employee whose
//     previous_guard_codes CONTAINS the sheet's CURRENT code. That is the INVERSE
//     of what the RPC does and the RPC has no such arm, so wherever it fired the
//     report described field changes to an existing guard for a row the reseed
//     would actually INSERT as a new duplicate. prev_code was 0 this round, which
//     is the only reason it did not mislead anyone.
//   * The real prev-code arm is `DB.guard_code = ANY(sheet.prev_codes)`, gated on
//     the sheet's own code being unknown to the DB, tie-broken on the HIGHEST
//     matching guard_code (`ORDER BY e.guard_code DESC`).
//   * The name arm is exact `lower(trim())` — not the token-sorted normName — and
//     the RPC picks the OLDEST `created_at` rather than skipping ambiguity.
function match(r) {
  const gc = cleanCode(r['Guard Code'])
  const codedSheetRow = !isJunk(gc)

  // 1) direct: e.guard_code = i.guard_code
  if (codedSheetRow && byCode.has(gc)) return byCode.get(gc)

  // The RPC's remaining code-based arm requires i.guard_code IS NOT NULL and
  // that no employee already holds the sheet's current code (guaranteed here,
  // since arm 1 just missed).
  // 2) prev_code: e.guard_code = ANY(i.prev_codes), highest code wins
  if (codedSheetRow) {
    const cands = prevCodes(r['Previous Guard Code'], gc)
      .map((p) => byCode.get(p))
      .filter(Boolean)
    if (cands.length) {
      return cands.sort((a, b) => String(b.guard_code).localeCompare(String(a.guard_code)))[0]
    }
  }

  // 3) name: exact lower(trim) match, oldest created_at wins. Fires when the
  // sheet row is codeless OR its code is unknown to the DB — both true here.
  const nm = exactName(r['Guard Name'])
  if (nm && byName.has(nm)) {
    return [...byName.get(nm)].sort((a, b) =>
      String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))[0]
  }

  // 4) otherwise the RPC INSERTs — there is no existing employee to compare against.
  return null
}

// ── resolve matches once, then model the RPC's two email sanitizers ──────────
// The RPC nullifies an incoming email twice over, and NEITHER used to be
// modelled here. It did not show while only coded rows were compared (the
// pre-apply divergence was the single documented 18893/18892 case), but once the
// codeless name-matched rows are included it became 52 phantom email "fills" —
// changes the reseed provably does not make. A checker that reports 52 changes
// the authority reports as 0 is worse than no checker.
const resolved = []
for (const { r, i } of usable) {
  const e = match(r)
  if (e) resolved.push({ r, i, e })
}
// Sheet order is the RPC's row_id order, and clause 2 keeps the LOWEST row_id.
resolved.sort((a, b) => a.i - b.i)

const dbEmailOwners = new Map()
for (const e of emps) {
  const k = String(e.email ?? '').trim().toLowerCase()
  if (!k) continue
  if (!dbEmailOwners.has(k)) dbEmailOwners.set(k, [])
  dbEmailOwners.get(k).push(e.id)
}
const emailDropped = new Set()
let emailDropCollision = 0, emailDropInPayload = 0
const keptEmail = new Map()
for (const item of resolved) {
  const inc = String(item.r['Email Address'] ?? '').trim().toLowerCase()
  if (!inc) continue
  // Clause 1: the address is already held by a DIFFERENT employee.
  const owners = dbEmailOwners.get(inc) || []
  if (owners.some((id) => id !== item.e.id)) {
    emailDropped.add(item.i); emailDropCollision++; continue
  }
  // Clause 2: the same address on two payload rows — only the first survives.
  if (keptEmail.has(inc)) { emailDropped.add(item.i); emailDropInPayload++; continue }
  keptEmail.set(inc, item.i)
}

// ── compare, each DB employee at most once ──────────────────────────────────
const stats = {}
for (const f of FIELDS) stats[f.db] = { same: 0, fill: 0, overwrite: 0, caseOnly: 0, exportEmpty: 0, samples: [] }
const seen = new Set()
let matched = 0, collided = 0
for (const { r, i, e } of resolved) {
  if (seen.has(e.id)) { collided++; continue }
  seen.add(e.id)
  matched++
  const gridRow = gridRows[i] ?? []
  for (const f of FIELDS) {
    // DEFECT 2: shifted fields must be read by physical index, not header name.
    const rawEx = f.exitField
      ? (exitBlock.mapping[f.exitField] < gridRow.length ? gridRow[exitBlock.mapping[f.exitField]] : null)
      : (f.pick ? f.pick(r) : r[f.ex])
    const exVal = f.norm(rawEx)
    const dbVal = f.norm(e[f.db])
    const s = stats[f.db]
    // An email the RPC sanitizes away is a no-op, exactly like a blank cell.
    if (f.db === 'email' && emailDropped.has(i)) { s.exportEmpty++; continue }
    if (exVal === '') { s.exportEmpty++; continue }
    if (exVal.toLowerCase() === dbVal.toLowerCase()) {
      if (exVal !== dbVal) s.caseOnly++
      else s.same++
      continue
    }
    if (dbVal === '') { s.fill++ }
    else { s.overwrite++; if (s.samples.length < 4) s.samples.push({ guard: e.full_name, code: e.guard_code, db: e[f.db], export: rawEx }) }
  }
}

console.log('======== PROFILING RECONCILE — DRY RUN (no writes) ========')
console.log(`source: ${SRC}`)
console.log(`exit block: ${exitBlock.evidence}`)
console.log(`rows skipped — junk/test: ${skippedJunk} · same code, different people: ${skippedSameCode}` +
  ` · same person, merged into a higher code: ${mergedSameName}` +
  ` · codeless: ${codelessRows.length} (${codelessShadow} shadow + ${codelessUnmatched} unmatched dropped, ${codelessRows.length - codelessShadow - codelessUnmatched} compared)` +
  (collided ? ` · already matched by an earlier row: ${collided}` : ''))
console.log('matched guards:', matched)
console.log(`emails sanitized by the RPC: ${emailDropCollision} already held by another employee · ${emailDropInPayload} duplicated within the payload\n`)
const HEAD = ['field'.padEnd(26), 'fill'.padStart(6), 'overwrite'.padStart(10), 'caseOnly'.padStart(9), 'same'.padStart(7), 'expEmpty'.padStart(9)].join(' ')
const line = (f) => {
  const s = stats[f.db]
  return [
    (f.db + (f.protected ? ' *' : '')).padEnd(26),
    String(s.fill).padStart(6), String(s.overwrite).padStart(10), String(s.caseOnly).padStart(9), String(s.same).padStart(7), String(s.exportEmpty).padStart(9),
  ].join(' ')
}
console.log('=== FIELDS THE RESEED WRITES — these are real pending changes ===')
console.log(HEAD)
for (const f of IMPORTED) console.log(line(f))
console.log('\n* net_worth is owner-protected — a sheet value of 0 is treated as "no fresh data",')
console.log('  so the reseed only ever fills or raises it, never zeroes it.')

console.log('\n=== NOT WRITTEN BY THE RESEED — data-quality signal only, an apply changes NONE of these ===')
console.log(HEAD)
for (const f of NOT_IMPORTED) console.log(line(f))
const phantom = NOT_IMPORTED.reduce((a, f) => a + stats[f.db].fill + stats[f.db].overwrite, 0)
console.log(`(${phantom} sheet-vs-DB differences above are NOT pending changes.)`)

console.log('\nADVISORY. The authoritative change set is the reseed dry run (reseed_run_chunked_<date>.py).')
console.log('\n--- sample OVERWRITES (DB value -> export value), fields the reseed writes ---')
for (const f of IMPORTED) {
  const s = stats[f.db]
  if (s.overwrite > 0 && s.samples.length) {
    console.log(`\n[${f.db}] (${s.overwrite} overwrites)`)
    s.samples.forEach((x) => console.log(`   ${x.code} ${x.guard}:  ${JSON.stringify(x.db)}  ->  ${JSON.stringify(x.export)}`))
  }
}

refuseSymlinkOutput()
fs.writeFileSync(OUT_JSON, JSON.stringify({ source: SRC, exitBlock: exitBlock.evidence, skippedJunk, skippedSameCode, mergedSameName, codeless: { total: codelessRows.length, shadow: codelessShadow, unmatched: codelessUnmatched }, matched, stats }, null, 2))
console.log(`\nFull per-field stats written to ${OUT_JSON}`)
