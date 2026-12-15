// Matchers for the committed-personal-data guard (`npm run lint:pii`,
// scripts/check-committed-pii.mjs). Unit tests: scripts/__tests__/committed-pii-matchers.test.ts.
//
// WHY. Names, mobile numbers, government ID numbers and personal e-mail addresses of guards and
// store staff are sensitive personal information under the Philippine Data Privacy Act. They
// reached this repo through import sheets, seed migrations, test fixtures, ship reports and
// screenshots, and a repo is copied into every clone, CI log and review tool — so the rule is
// that personal data never enters it. This guard catches the SHAPES a careless commit brings back.
//
// THREE RULES, NO BASELINE (the repo must sit at zero):
//
//   Rule L — docs/ is an ALLOWLIST (DOCS_ALLOWLIST). This tree is published, so plans, specs, ship reports,
//     audits, runbooks and investigations never live under docs/: every tracked docs/ file must match an entry
//     (an exact path, or a narrow glob for machine files of one kind) naming the code, test, workflow or
//     CLAUDE.md link that reads it. Narrative documents go to the private archive or ~/claude-notes.
//
//   Rule D — data and binary files. A tracked file with a spreadsheet / table / database / document /
//     archive / image / font extension (DATA_FILE_EXTENSIONS) is red unless it is listed in
//     DATA_FILE_ALLOWLIST with its sha256 and an honest reason, and its content still matches that hash.
//     Sheets and exports belong outside git.
//
//   Rule P — personal-data shapes in tracked text files:
//       phone      PH mobile: (+63|63|0) 9xx xxx xxxx, space / dot / hyphen between the groups, with the
//                  first group optionally bracketed: (09xx) xxx xxxx, (0 9xx) xxx xxxx, +63 (9xx) xxx xxxx,
//                  (+63) 9xx xxx xxxx
//       sss        NN-NNNNNNN-N          philhealth  NN-NNNNNNNNN-N
//       tin        NNN-NNN-NNN[-NNN..NNNNN]          pagibig     NNNN-NNNN-NNNN
//       email      an address at a personal free-mail domain (gmail, googlemail, yahoo.*, ymail,
//                  hotmail.*, outlook.com, live.com, icloud.com, me.com, aol.com, proton.me,
//                  protonmail.com, pm.me) or a McDonald's domain (ph.mcd.com, mcd.com.ph)
//     Boundaries are asserted so a UUID, a hex run, a date, a version string or a longer digit
//     run is not a hit (see SHAPE_DECOYS in the tests: every decoy is a table row).
//
//       name       "Surname, Given [M.]" written in a COMMENT (never a string, template or fixture, which
//                  deliberately pair invented names with guard codes) on the same line as a guard code
//                  (a standalone 3-6 digit number that is not a year, or "guard code" followed by a
//                  code). The names of the demo world (scripts/guides/guide-world.mjs) and the
//                  placeholders in NAME_PLACEHOLDERS are excused; a common sentence word in either
//                  slot ("Otherwise, Guard 1234") is not a name (NAME_STOPWORDS).
//
//   Three ways a Rule P shape is excused — nothing else is:
//     (a) OBVIOUSLY SYNTHETIC, defined narrowly (isSyntheticPhone / isSyntheticId): a phone whose
//         national number starts 900 (0900 / +63900 is not an allocated mobile prefix — the repo's
//         synthetic convention) or whose last seven digits are one repeated digit or 1234567 /
//         7654321; an ID made of one repeated digit or a plain ascending / descending run
//         (wrapping 9 -> 0, so 1234567890 counts). A TIN is judged on its first nine digits (the
//         branch suffix is usually 000). An e-mail address is synthetic only when its local part
//         ENDS in the tag `+synthetic` (case-insensitive: vokan.zirel+synthetic@ph.mcd.com) — the
//         analogue of the 0900 phone range, and the ONLY synthetic e-mail form: a tag anywhere else
//         (`+synthetics`, `+synthetic.x`, `synthetic+x`, `+synthetic+b`) is still a finding, and a
//         real address pasted in later carries no tag and stays red.
//     (b) an in-place marker in a REAL comment, on the hit's line or the line directly above:
//         `pii-ok: <reason>`. Recognised for `//` and `/* */` (ts tsx js jsx mjs cjs mts cts css),
//         `--` and `/* */` (sql), `#` (py sh yml yaml toml and shebang / dotfiles), `<!-- -->` (md
//         html xml svg). "Is this a comment" is answered by a tokenizer for the file's language
//         (commentSpans), never by "does the line look like one": a marker inside a string, a
//         template literal, a docstring, a markdown code span or a fenced block is NOT a marker
//         (the #1084 family). The reason is mandatory and horizontal whitespace only may sit
//         between the colon and it (the #1081 family: a bare marker followed by an unrelated
//         comment line is rejected); the comment terminator is never the reason.
//     (c) a FILE-LEVEL entry in FILE_RULE_ALLOWLIST, only for files that cannot hold a comment
//         (json, csv, tsv, ...): { path, rules: [...], reason }. Asserted: the file exists, the
//         reason is real, the rule names are known, and each listed rule really suppresses
//         something (an entry that suppresses nothing is rot and goes red).
//
// WHAT IT NEVER DOES: print a value. A finding is reported as file:line:col, the rule and a MASKED
// shape (digits become #, an address keeps only its domain) — a CI log is a copy of the data too.
//
// WHAT IT CANNOT SEE: a number written with other separators (or brackets anywhere but round the
// first group) or spelled out; a name (there is no
// pattern for a name outside a comment next to a guard code — that needs the real-data lists, which must never be committed); personal
// data inside a binary file (images, PDFs, workbooks — Rule D keeps those out of git, and the
// follow-up recapture covers the screenshots); a hit in a JSX text node that contains a literal
// `//` is read as if after a comment. A file is only seen if `git ls-files` lists it: an
// untracked, unstaged file is not scanned — `git add` it first (CI always sees the committed set).
//
// Opt-out wording in prose: say "an opt-out marker", never the literal token, in a comment next to
// a number — a comment that quotes the marker IS one.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isQuoteOpener } from './clock-render-matchers.mjs'
import { GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, SPARE_NAMES, SUPERVISORS } from '../guides/guide-world.mjs'

// ---------------------------------------------------------------------------------------------
// Scan-set configuration
// ---------------------------------------------------------------------------------------------

/** Rule D: a tracked file with one of these extensions is red unless allowlisted. */
export const DATA_FILE_EXTENSIONS = [
  'xls', 'xlsx', 'xlsm', 'xlsb', 'ods', 'csv', 'tsv', 'numbers', 'parquet', 'sqlite', 'sqlite3',
  'db', 'mdb', 'accdb', 'pdf', 'doc', 'docx', 'zip', '7z', 'rar',
  // images and fonts are binaries too: judged by Rule D (path + sha256), never read as text by Rule P
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'icns', 'bmp', 'tif', 'tiff', 'heic', 'heif',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  // audio and video (screen recordings) are never read as text either, so Rule D is their only check
  'mp3', 'mp4', 'm4a', 'mov', 'webm', 'wav', 'ogg', 'avi', 'mkv',
]

/** Not text, never scanned for Rule P (Rule D judges the data, image and font ones by hash): images, fonts, media. */
export const SKIP_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'icns', 'bmp', 'tif', 'tiff', 'heic', 'heif',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  'mp3', 'mp4', 'm4a', 'mov', 'webm', 'wav', 'ogg', 'avi', 'mkv',
]

/** Binary data containers: Rule D only (csv / tsv are text and ARE scanned for Rule P). */
const BINARY_DATA_EXTENSIONS = DATA_FILE_EXTENSIONS.filter((e) => e !== 'csv' && e !== 'tsv')

/** Whole files the scan skips: a lockfile is hashes and versions, no person. */
export const SKIP_FILES = ['package-lock.json']

/** The guard's own planted fixtures: scanned ONLY by the self-test, never by the real scan. */
export const FIXTURE_DIR = 'scripts/fixtures/committed-pii/'

export const RULE_KINDS = ['phone', 'sss', 'philhealth', 'tin', 'pagibig', 'email', 'name']

/**
 * Rule D allowlist: tracked binary / data files that are allowed to stay, keyed by CONTENT: each entry is
 * { path, sha256, reason } (scripts/lib/public-asset-allowlist.json). A file passes only when its path is listed
 * AND its current sha256 matches, so a replaced screenshot or a re-exported sheet loses its approval and is red
 * until a person looks at it again (print the new lines with `npm run lint:pii:hashes`). A reason says what was
 * checked, not that it "looks fine"; an entry whose reason ends "visual check at export Gate D" was approved by
 * path category only, not by a content review.
 */
export const DATA_FILE_ALLOWLIST = JSON.parse(readFileSync(new URL('./public-asset-allowlist.json', import.meta.url), 'utf8'))

/** sha256 (hex) of a file on disk, or null when it cannot be read. */
export function sha256OfFile(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/**
 * Rule P file-level allowlist, only for files that cannot hold a comment (json, csv, tsv, ...):
 *   { path, rules: ['phone', ...], reason }
 * Each listed rule must suppress at least one shape in that file, or the entry is stale.
 */
export const FILE_RULE_ALLOWLIST = []

/**
 * Rule L: the ONLY files allowed under docs/. `pattern` is an exact path, or a glob where `*` is one path
 * segment (no `**`); a glob is only for machine files of one kind that new work keeps adding. `consumer` is the
 * file:line that READS the path (code, test, script, workflow or a CLAUDE.md link). A comment that merely
 * mentions a doc is not a consumer: that doc goes to the private archive.
 */
export const DOCS_ALLOWLIST = [
  { pattern: 'docs/agent-guide/*.md', consumer: 'CLAUDE.md:195 (links); scripts/check-claude-md.mjs:45 (reads every guide file)' },
  { pattern: 'docs/guides/*', consumer: 'scripts/guides/render-guide-pdfs.mjs:34 (writes the in-app guide PDFs); scripts/__tests__/guide-sites-matchers.test.ts' },
  { pattern: 'docs/rls/README.md', consumer: 'CLAUDE.md-linked RLS project doc cited by scripts/snapshot-policies.mjs:2 and .github/workflows/migration-replay.yml:200' },
  { pattern: 'docs/rls/admin-tier-baseline.json', consumer: 'scripts/audit-rls-admin-tier.mjs:31; scripts/rls-admin-tier/generate-batch.mjs:26' },
  { pattern: 'docs/rls/active-gate-baseline.json', consumer: 'scripts/check-rls-active-gate.mjs:45; scripts/__tests__/rls-active-gate-matchers.test.ts:237' },
  { pattern: 'docs/rls/policies.snapshot.json', consumer: 'scripts/snapshot-policies.mjs:17; scripts/__tests__/ai-grammar-read-all-invariant.test.ts:65' },
  { pattern: 'docs/rls/policies.prod-only.json', consumer: 'scripts/snapshot-policies.mjs:18' },
  { pattern: 'docs/rls/batches/*.json', consumer: 'scripts/rls-admin-tier/generate-batch.mjs:373; scripts/lib/sql-arms-frozen.mjs:61; scripts/__tests__/generate-batch.test.ts:585' },
  { pattern: 'docs/postgrest-embeds-baseline.json', consumer: 'scripts/check-postgrest-embeds.mjs:33,52; .github/workflows/embed-probe.yml:35' },
  { pattern: 'docs/audits/2026-09-16-grant-drift/ci-catalog.json', consumer: 'scripts/sql-arms/20260916-ci-supervisor-scope.mjs:5; scripts/sql-arms/20260918190000-ci-stats-guard-days.mjs:42' },
  { pattern: 'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql', consumer: 'scripts/sql-arms/20261006170100-store-group-names-activate.mjs:9' },
  { pattern: 'docs/runbooks/*.sql', consumer: 'rollback / restore SQL that a SQL arm or a test reads: scripts/lib/sql-arms-deps.mjs:30-63; .github/workflows/migration-replay.yml:91' },
  { pattern: 'docs/perf/pwa-baseline.md', consumer: 'scripts/perf/lighthouse-baseline.mjs:58,297 (reads it, appends the next run)' },
  { pattern: 'docs/training/gadc-mcdonalds-taglish-register.md', consumer: 'app/dashboard/admin/training/ModuleEditor.tsx:738 (the editor tells admins to read it)' },
]

const globToRegExp = (g) => new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)

/** True when a tracked path is under docs/ and matches no DOCS_ALLOWLIST entry. */
export function isUnlistedDocsPath(path, allowlist = DOCS_ALLOWLIST) {
  return path.startsWith('docs/') && !allowlist.some((e) => globToRegExp(e.pattern).test(path))
}

/** Rule L over the tracked paths: [{ file }] for every docs/ file that is not on the allowlist. */
export function docsFindings(paths, allowlist = DOCS_ALLOWLIST) {
  return paths.filter((p) => isUnlistedDocsPath(p, allowlist)).map((p) => ({ file: p }))
}

/** What a Rule L finding tells the author. */
export const DOCS_RULE_MESSAGE =
  'docs/ is an allowlist (DOCS_ALLOWLIST in scripts/lib/committed-pii-matchers.mjs): this tree is published. ' +
  'Plans, specs, ship reports, audits and investigations go to the private archive (eaglewatch-ph/eaglewatch docs) or ~/claude-notes, never here. ' +
  'A machine file some code, test or workflow reads may be added to DOCS_ALLOWLIST with that consumer named'

/** Problems with DOCS_ALLOWLIST itself: a malformed entry, a duplicate, an exact path that is not tracked (stale). */
export function docsAllowlistProblems({ allowlist = DOCS_ALLOWLIST, tracked }) {
  const problems = []
  const seen = new Set()
  for (const e of allowlist) {
    const where = `DOCS_ALLOWLIST ${e.pattern}`
    if (typeof e.pattern !== 'string' || !e.pattern.startsWith('docs/') || e.pattern.includes('**')) problems.push(`${where}: a pattern must start with docs/ and may use * (one segment) only`)
    if (seen.has(e.pattern)) problems.push(`${where}: listed twice`)
    seen.add(e.pattern)
    if (!realReason(e.consumer)) problems.push(`${where}: the consumer (the file:line that reads it) is missing`)
    if (!e.pattern.includes('*') && !tracked.has(e.pattern)) problems.push(`${where}: stale — no such tracked file`)
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

// Sep = the one separator allowed between digit groups. A 0-prefixed number takes none after the
// 0 (so the decimal 0.9123456789 is not a phone); a 63-prefixed one may (63 917 ...). The first
// group may be bracketed — (09xx) xxx xxxx, (0 9xx) xxx xxxx (one space after the 0, brackets only),
// +63 (9xx) xxx xxxx, (+63) 9xx xxx xxxx — and a bracketed phone is judged exactly like a bare one
// (isSyntheticPhone reads the digits), so (0900) ... stays synthetic. Each alternative below is one
// spelling family; the separators between groups may be mixed.
const PHONE_RE = new RegExp(
  [
    String.raw`(?:\+63|\(\+63\)|63)[ .-]?(?:9\d{2}|\(9\d{2}\))[ .-]?\d{3}[ .-]?\d{4}`, // +63 / 63 head
    String.raw`09\d{2}[ .-]?\d{3}[ .-]?\d{4}`, // 0 head
    String.raw`\(0 ?9\d{2}\)[ .-]?\d{3}[ .-]?\d{4}`, // bracketed 0 head
  ].join('|'),
  'g',
)
const SSS_RE = /\d{2}-\d{7}-\d(?!\d)/g
const PHILHEALTH_RE = /\d{2}-\d{9}-\d(?!\d)/g
const TIN_RE = /\d{3}-\d{3}-\d{3}(?:-\d{3,5})?(?!\d)/g
const PAGIBIG_RE = /\d{4}-\d{4}-\d{4}(?!\d)/g

const PERSONAL_DOMAINS = [
  'gmail\\.com',
  'googlemail\\.com',
  'ymail\\.com',
  'yahoo\\.(?:com\\.[a-z]{2}|co\\.[a-z]{2}|com|[a-z]{2,3})',
  'hotmail\\.(?:com\\.[a-z]{2}|co\\.[a-z]{2}|com|[a-z]{2,3})',
  'outlook\\.com',
  'live\\.com',
  'icloud\\.com',
  'me\\.com',
  'aol\\.com',
  'proton\\.me',
  'protonmail\\.com',
  'pm\\.me',
]
const MCD_DOMAINS = ['(?:[a-z0-9-]+\\.)*ph\\.mcd\\.com', '(?:[a-z0-9-]+\\.)*mcd\\.com\\.ph']
// Anchored at the character after an '@' (sticky), so a long run of word characters is never rescanned.
const EMAIL_DOMAIN_RE = new RegExp(`(?:${[...PERSONAL_DOMAINS, ...MCD_DOMAINS].join('|')})(?![a-z0-9-])`, 'iy')
const LOCAL_PART_CHAR = /[A-Za-z0-9._%+-]/

const DIGITS = (s) => s.replace(/\D/g, '')
const isRepeated = (d) => d.length > 0 && /^(\d)\1*$/.test(d)

/** Every digit is the previous one +1 (or every one -1), wrapping 9 -> 0: 1234567890, 98765. */
function isRun(d) {
  if (d.length < 2) return false
  let up = true
  let down = true
  for (let i = 1; i < d.length; i++) {
    const step = (Number(d[i]) - Number(d[i - 1]) + 10) % 10
    if (step !== 1) up = false
    if (step !== 9) down = false
  }
  return up || down
}

/** The 10-digit national number (9xx xxx xxxx) of a matched phone, or null if it has another length. */
function nationalNumber(digits) {
  if (digits.startsWith('63') && digits.length === 12) return digits.slice(2)
  if (digits.startsWith('0') && digits.length === 11) return digits.slice(1)
  return null
}

/**
 * Obviously synthetic phone: national number starts 900 (no such mobile prefix is allocated — the
 * repo's synthetic convention is 0900...), or the last seven digits are one repeated digit or
 * 1234567 / 7654321. Takes the matched text.
 */
export function isSyntheticPhone(text) {
  const national = nationalNumber(DIGITS(text))
  if (!national) return false
  const last7 = national.slice(3)
  return national.startsWith('900') || isRepeated(last7) || last7 === '1234567' || last7 === '7654321'
}

/** Obviously synthetic ID number: one repeated digit or a plain ascending / descending run. */
export function isSyntheticId(kind, text) {
  let d = DIGITS(text)
  if (kind === 'tin') d = d.slice(0, 9) // the branch suffix (usually 000) says nothing
  return isRepeated(d) || isRun(d)
}

/** Obviously synthetic e-mail: the local part (before the '@') ENDS in the tag +synthetic. */
export function isSyntheticEmailLocal(local) {
  return /\+synthetic$/i.test(local)
}

function wordish(c) {
  return c !== undefined && c !== '' && /[\w]/.test(c)
}

/** Boundary assertion: not glued to a longer word, digit run, hyphen/dot-joined token or `+` run. */
function boundariesOk(line, start, end) {
  const before = start > 0 ? line[start - 1] : ''
  if (wordish(before) || before === '+') return false
  if ((before === '-' || before === '.') && wordish(line[start - 2])) return false
  const after = line[end]
  if (wordish(after)) return false
  if ((after === '-' || after === '.') && wordish(line[end + 1])) return false
  return true
}

/**
 * Every personal-data shape on one line, boundaries asserted, overlaps resolved (longest at the
 * leftmost position wins). Each: { kind, index, length, text, synthetic }.
 */
export function findShapes(line) {
  const out = []
  const push = (kind, re, boundaries = true) => {
    // A candidate that fails its boundaries is NOT consumed: matchAll would swallow an overlapping
    // candidate that is a real hit (1234-5678-9012-3456 holds two 4-4-4 windows), so step one char.
    re.lastIndex = 0
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (boundaries && !boundariesOk(line, m.index, m.index + m[0].length)) {
        re.lastIndex = m.index + 1
        continue
      }
      const synthetic = kind === 'phone' ? isSyntheticPhone(m[0]) : isSyntheticId(kind, m[0])
      out.push({ kind, index: m.index, length: m[0].length, text: m[0], synthetic })
    }
  }
  push('phone', PHONE_RE)
  push('sss', SSS_RE)
  push('philhealth', PHILHEALTH_RE)
  push('tin', TIN_RE)
  push('pagibig', PAGIBIG_RE)
  // an address: the local part runs back from each '@' over [A-Za-z0-9._%+-], the domain must be on
  // the list and end at a boundary (EMAIL_DOMAIN_RE's lookahead)
  for (let at = line.indexOf('@'); at !== -1; at = line.indexOf('@', at + 1)) {
    let start = at
    while (start > 0 && LOCAL_PART_CHAR.test(line[start - 1])) start--
    if (start === at) continue
    EMAIL_DOMAIN_RE.lastIndex = at + 1
    const d = EMAIL_DOMAIN_RE.exec(line)
    if (!d) continue
    const end = at + 1 + d[0].length
    out.push({ kind: 'email', index: start, length: end - start, text: line.slice(start, end), synthetic: isSyntheticEmailLocal(line.slice(start, at)) })
  }
  out.sort((a, b) => a.index - b.index || b.length - a.length)
  const kept = []
  let reach = -1
  for (const s of out) {
    if (s.index < reach) continue
    kept.push(s)
    reach = s.index + s.length
  }
  return kept
}

/** The shape with its value hidden: digits -> #, an address keeps only its domain. Safe to print. */
export function maskShape(kind, text) {
  if (kind === 'name') return text.replace(/\p{Lu}/gu, 'X').replace(/\p{Ll}/gu, 'x')
  if (kind === 'email') return `${'x'.repeat(Math.min(text.indexOf('@'), 12))}${text.slice(text.indexOf('@'))}`
  return text.replace(/\d/g, '#')
}

// ---------------------------------------------------------------------------------------------
// File types and comment syntax
// ---------------------------------------------------------------------------------------------

const KIND_BY_EXT = {
  ts: 'c', tsx: 'c', js: 'c', jsx: 'c', mjs: 'c', cjs: 'c', mts: 'c', cts: 'c',
  css: 'css', scss: 'css',
  sql: 'sql',
  py: 'py',
  sh: 'hash', bash: 'hash', zsh: 'hash', yml: 'hash', yaml: 'hash', toml: 'hash',
  md: 'md', mdx: 'md', markdown: 'md',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
}
const KIND_BY_BASENAME = {
  '.gitignore': 'hash', '.gitattributes': 'hash', '.icloudignore': 'hash', CODEOWNERS: 'hash',
  Dockerfile: 'hash', Makefile: 'hash',
}

export function extensionOf(path) {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * The comment syntax a file can carry a marker in: 'c' | 'css' | 'sql' | 'py' | 'hash' | 'md' |
 * 'html', or null for a file that cannot hold a comment (json, csv, tsv, snapshots, ...).
 * `firstLine` lets an extensionless script with a shebang count as 'hash'.
 */
export function commentKind(path, firstLine = '') {
  const ext = extensionOf(path)
  if (ext in KIND_BY_EXT) return KIND_BY_EXT[ext]
  const base = path.slice(path.lastIndexOf('/') + 1)
  if (base in KIND_BY_BASENAME) return KIND_BY_BASENAME[base]
  if (ext === '' && firstLine.startsWith('#!')) return 'hash'
  return null
}

/** What the scan does with a path: 'skip' (not text), 'data-only' (Rule D only), 'text'. */
export function fileClass(path) {
  if (SKIP_FILES.includes(path.slice(path.lastIndexOf('/') + 1)) || SKIP_FILES.includes(path)) return 'skip'
  const ext = extensionOf(path)
  if (SKIP_EXTENSIONS.includes(ext)) return 'skip'
  if (BINARY_DATA_EXTENSIONS.includes(ext)) return 'data-only'
  return 'text'
}

/** True for a file Rule D judges. */
export function isDataFile(path) {
  return DATA_FILE_EXTENSIONS.includes(extensionOf(path))
}

// A `/` after one of these starts a regex literal; after `)` `]` `}` `>` `<` (a JSX close tag) or a word it divides.
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', ';', '+', '-', '*', '%', '~', '^', '{'])
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'yield', 'await', 'else', 'do', 'throw', 'delete', 'instanceof'])

/**
 * Comment content spans of a C-family file (`//`, `/* *\/`): [{ start, end }] over the text BETWEEN
 * the delimiters. Strings ('…' "…" — only where isQuoteOpener says a quote opens one), template
 * literals (with `${…}` nesting) and regex literals are walked past, so `//` or `/*` inside one is
 * not a comment. Unterminated input degrades to "no comment found" for the rest of the file, i.e.
 * a marker is not honoured (fail closed), never the other way round.
 */
function cSpans(text, { lineComments = true, templates = true, regexes = true } = {}) {
  const spans = []
  const braces = [] // one open-brace counter per `${` we are inside
  let inTemplate = false
  let prevSig = ''
  let prevWord = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (inTemplate) {
      if (c === '\\') { i += 2; continue }
      if (c === '`') { inTemplate = false; prevSig = '`'; i++; continue }
      if (c === '$' && text[i + 1] === '{') { braces.push(0); inTemplate = false; prevSig = '{'; i += 2; continue }
      i++
      continue
    }
    if (c === '/' && text[i + 1] === '/' && lineComments) {
      let end = text.indexOf('\n', i + 2)
      if (end === -1) end = n
      spans.push({ start: i + 2, end })
      i = end
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      let end = text.indexOf('*/', i + 2)
      if (end === -1) end = n
      spans.push({ start: i + 2, end })
      i = Math.min(n, end + 2)
      continue
    }
    if (c === '`' && templates) { inTemplate = true; i++; continue }
    if ((c === '"' || c === "'") && isQuoteOpener(text, i)) {
      let j = i + 1
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1
      i = j + 1
      prevSig = c
      continue
    }
    if (c === '/' && regexes && regexAllowed(prevSig, prevWord)) {
      const end = regexEnd(text, i)
      if (end !== -1) { i = end; prevSig = ')'; prevWord = ''; continue }
    }
    if (c === '{' && braces.length) braces[braces.length - 1]++
    if (c === '}' && braces.length) {
      if (braces[braces.length - 1] === 0) { braces.pop(); inTemplate = true; i++; continue }
      braces[braces.length - 1]--
    }
    if (!/\s/.test(c)) {
      if (/[A-Za-z0-9_$]/.test(c)) {
        let j = i
        while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++
        prevWord = text.slice(i, j)
        prevSig = text[j - 1]
        i = j
        continue
      }
      prevSig = c
      prevWord = ''
    }
    i++
  }
  return spans
}

function regexAllowed(prevSig, prevWord) {
  if (prevSig === '') return true
  if (REGEX_PRECEDERS.has(prevSig)) return true
  return /[A-Za-z_$]/.test(prevSig) && REGEX_KEYWORDS.has(prevWord)
}

/** Index just past a regex literal starting at text[i] === '/', or -1 if this is not one (same line only). */
function regexEnd(text, i) {
  let j = i + 1
  let inClass = false
  while (j < text.length) {
    const c = text[j]
    if (c === '\n') return -1
    if (c === '\\') { j += 2; continue }
    if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) {
      j++
      while (j < text.length && /[a-z]/.test(text[j])) j++
      return j
    }
    j++
  }
  return -1
}

/** SQL: `--` line comments and NESTING `/* *\/`; '…' (with '' and E'…\'…'), "…" skipped; $tag$ bodies are code. */
function sqlSpans(text) {
  const spans = []
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]
    if (c === '-' && text[i + 1] === '-') {
      let end = text.indexOf('\n', i + 2)
      if (end === -1) end = n
      spans.push({ start: i + 2, end })
      i = end
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2 }
        else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2 }
        else j++
      }
      spans.push({ start: i + 2, end: depth === 0 ? j - 2 : n })
      i = j
      continue
    }
    if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(text[i - 1] ?? '') && !/\w/.test(text[i - 2] ?? '')
      let j = i + 1
      while (j < n) {
        if (escapes && text[j] === '\\') { j += 2; continue }
        if (text[j] === c) {
          if (text[j + 1] === c) { j += 2; continue }
          break
        }
        j++
      }
      i = j + 1
      continue
    }
    if (c === '$' && !/\w/.test(text[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 80))
      if (tag) { i += tag[0].length; continue }
    }
    i++
  }
  return spans
}

/**
 * `#` comments. python: any `#` outside a string, triple quotes honoured; other hash languages
 * (sh, yaml, toml, dotfiles): a `#` at the line start or after whitespace, quotes only where they
 * close on their line.
 */
function hashSpans(text, python) {
  const spans = []
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]
    if (c === '#' && (python || i === 0 || /\s/.test(text[i - 1]))) {
      let end = text.indexOf('\n', i + 1)
      if (end === -1) end = n
      spans.push({ start: i + 1, end })
      i = end
      continue
    }
    if (c === '"' || c === "'") {
      if (python && text.startsWith(c.repeat(3), i)) {
        const close = text.indexOf(c.repeat(3), i + 3)
        i = close === -1 ? n : close + 3
        continue
      }
      let j = i + 1
      if (python || closesOnLine(text, i)) {
        while (j < n && text[j] !== c && (python ? text[j] !== '\n' : true)) j += text[j] === '\\' ? 2 : 1
        i = j + 1
        continue
      }
    }
    i++
  }
  return spans
}

function closesOnLine(text, i) {
  const q = text[i]
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\n') return false
    if (text[j] === '\\') { j++; continue }
    if (text[j] === q) return true
  }
  return false
}

/** Markdown / HTML: `<!-- -->`. In markdown a fenced block and an inline code span are text, not markup. */
function htmlSpans(text, markdown) {
  let scan = text
  if (markdown) {
    const chars = text.split('')
    const blank = (from, to) => { for (let k = from; k < to; k++) if (chars[k] !== '\n') chars[k] = ' ' }
    let pos = 0
    let fence = null
    for (const line of text.split('\n')) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line)
      if (fence) {
        blank(pos, pos + line.length)
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && /^[`~]+\s*$/.test(line.trim())) fence = null
      } else if (m) {
        fence = m[1]
        blank(pos, pos + line.length)
      } else {
        const re = /(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g
        for (let mm = re.exec(line); mm; mm = re.exec(line)) blank(pos + mm.index, pos + mm.index + mm[0].length)
      }
      pos += line.length + 1
    }
    scan = chars.join('')
  }
  const spans = []
  let from = 0
  for (;;) {
    const open = scan.indexOf('<!--', from)
    if (open === -1) break
    let close = scan.indexOf('-->', open + 4)
    if (close === -1) close = scan.length
    spans.push({ start: open + 4, end: close })
    from = close + 3
  }
  return spans
}

/**
 * The comment CONTENT spans of `text` for a comment kind (see commentKind): [{ start, end }].
 * The answer to "is this a comment" — a marker is honoured only inside one of these.
 */
export function commentSpans(text, kind) {
  switch (kind) {
    case 'c': return cSpans(text)
    case 'css': return cSpans(text, { lineComments: false, templates: false, regexes: false })
    case 'sql': return sqlSpans(text)
    case 'py': return hashSpans(text, true)
    case 'hash': return hashSpans(text, false)
    case 'md': return htmlSpans(text, true)
    case 'html': return htmlSpans(text, false)
    default: return []
  }
}

// ---------------------------------------------------------------------------------------------
// Rule P, name: "Surname, Given [M.]" next to a guard code, in a comment only
// ---------------------------------------------------------------------------------------------

// A name word is mixed case (SECURITY, VT, CTE are not names). Surname: one word, or a particle + word (Dela Cruz).
// Given: one word (two when a middle initial follows), then an optional middle initial, and no further capitalised word after it ("Metro Manila").
const NAME_WORD = "[A-Z][\\p{Ll}'’-]+"
const NAME_RE = new RegExp(
  `(?<![\\p{L}\\p{N}'’-])((?:(?:De|Dela|Del|Delos|San|Santa|Van|Von|Di|Da|Mc|Mac) (?:(?:de|la|del) )*)?${NAME_WORD}), (${NAME_WORD})(?: ${NAME_WORD}(?= [A-Z]\\.))?(?: [A-Z]\\.)?(?![\\p{L}\\p{N}])(?! ${NAME_WORD})`,
  'gu',
)
// a guard code: a standalone 3-6 digit number, or "guard code" followed by a code. A 19xx / 20xx run is a year,
// a number touching a letter, '.', ':', '/', '-', '#' or '%' is a version, time, path, date or issue number.
const CODE_NUMBER_RE = /(?<![\w.:/#%-])\d{3,6}(?![\w:/%-]|\.\d)/g
const CODE_LABEL_RE = /guard[ _-]?codes?\W{0,3}[A-Za-z]{0,3}-?\d+/i

/** Words that make "Word, Word" a sentence, not a name (compared lower-case against either slot). */
export const NAME_STOPWORDS = new Set([
  'however', 'otherwise', 'note', 'also', 'first', 'second', 'third', 'last', 'then', 'thus', 'finally', 'instead', 'here',
  'next', 'now', 'yes', 'no', 'for', 'if', 'in', 'on', 'when', 'this', 'that', 'the', 'a', 'an', 'it', 'we', 'see', 'per',
  'so', 'but', 'and', 'or', 'once', 'later', 'earlier', 'before', 'after', 'again', 'still', 'only', 'both', 'each', 'all',
  'barangay', 'guard', 'guards', 'code', 'codes', 'surname', 'given', 'name', 'names', 'example', 'e.g', 'i.e', 'employee', 'employees',
  'admin', 'supervisor', 'detachment', 'store', 'client', 'status', 'type', 'row', 'rows', 'null', 'true', 'false',
])

/** Generic placeholders the repo's fixtures use ("Doe, John"); the demo world's names are added from guide-world.mjs. */
export const NAME_PLACEHOLDERS = [['Doe', 'John'], ['Doe', 'Jane'], ['Alpha', 'Ana'], ['Roe', 'Richard'], ['Roe', 'Jane']]

const foldName = (w) => w.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
export const SYNTHETIC_NAMES = new Set([
  ...NAME_PLACEHOLDERS.map(([last, first]) => `${foldName(last)}, ${foldName(first)}`),
  ...[...SUPERVISORS, ...GUARDS].map((p) => `${foldName(p.last)}, ${foldName(p.first)}`),
  ...SPARE_NAMES.map(([last, first]) => `${foldName(last)}, ${foldName(first)}`),
  ...[GUIDE_ADMIN, GUIDE_SUPERVISOR].map((p) => `${foldName(p.last)}, ${foldName(p.first)}`),
])

/** True for a "Surname, Given" pair from the demo world or the placeholder list. */
export function isSyntheticName(surname, given) {
  return SYNTHETIC_NAMES.has(`${foldName(surname)}, ${foldName(given)}`)
}

/**
 * Names written next to a guard code inside REAL comments: [{ line, col, text, synthetic }] (1-based line, the
 * line's own column). Strings, templates and fixtures are never looked at (commentSpans decides what is a comment).
 */
export function findCommentNames(text, kind) {
  if (!text.includes(', ')) return []
  const spans = commentSpans(text, kind)
  if (spans.length === 0) return []
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (idx) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const out = []
  for (const span of spans) {
    let offset = span.start
    for (const piece of text.slice(span.start, span.end).split('\n')) {
      const at = offset
      offset += piece.length + 1
      if (!piece.includes(', ')) continue
      CODE_NUMBER_RE.lastIndex = 0
      const hasCode = CODE_LABEL_RE.test(piece) || [...piece.matchAll(CODE_NUMBER_RE)].some((c) => !/^(19|20)\d\d$/.test(c[0]))
      if (!hasCode) continue
      NAME_RE.lastIndex = 0
      for (const m of piece.matchAll(NAME_RE)) {
        const surname = m[1]
        const given = m[2]
        if (NAME_STOPWORDS.has(surname.split(' ')[0].toLowerCase()) || NAME_STOPWORDS.has(given.toLowerCase())) continue
        const abs = at + m.index
        const lineStart = lineStarts[lineOf(abs) - 1]
        out.push({ line: lineOf(abs), col: abs - lineStart + 1, text: m[0], synthetic: isSyntheticName(surname.split(' ').at(-1), given) || isSyntheticName(surname, given) })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------------------------

const MARKER_RE = /(?<![\w-])pii-ok:/g
const RAW_MARKER_RE = /pii-ok:/g

/**
 * The markers inside REAL comments: [{ line, reason, valid }] (1-based line of the marker token).
 * A reason is the rest of the marker's OWN line inside the comment, trimmed; it must carry a letter
 * or digit, so neither nothing, nor a terminator, nor punctuation, nor the next line's comment text
 * can supply it. `raw` counts every occurrence of the token anywhere in the text — the cross-check
 * that proves how many were quoted in strings, prose or code spans (raw - inComments).
 */
export function findMarkers(text, kind) {
  const raw = (text.match(RAW_MARKER_RE) ?? []).length
  if (raw === 0) return { raw, markers: [] }
  const spans = commentSpans(text, kind)
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (idx) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const markers = []
  for (const span of spans) {
    const body = text.slice(span.start, span.end)
    if (!body.includes('pii-ok:')) continue
    for (const m of body.matchAll(MARKER_RE)) {
      const abs = span.start + m.index
      const rest = body.slice(m.index + m[0].length).split('\n')[0]
      markers.push({ line: lineOf(abs), reason: rest.trim(), valid: /[\p{L}\p{N}]/u.test(rest) })
    }
  }
  return { raw, markers }
}

// ---------------------------------------------------------------------------------------------
// Scanning one file
// ---------------------------------------------------------------------------------------------

/**
 * Scan one text file for Rule P.
 *   path   repo-relative path (decides the comment syntax and the file-level allowlist)
 *   text   file contents
 *   opts.fileAllowlist   FILE_RULE_ALLOWLIST (tests and the self-test pass their own)
 * Returns { kind, lines, findings, synthetic, marked, allowlisted, markers, markerList }:
 *   findings     [{ line, col, kind, shape }]  — the masked shape, never the value
 *   synthetic    shapes excused as obviously synthetic
 *   marked       shapes excused by a valid marker
 *   allowlisted  { <rule>: n } shapes excused by a file-level entry
 *   markers      { raw, inComments, withReason, withoutReason }
 */
export function scanText(path, text, opts = {}) {
  const fileAllowlist = opts.fileAllowlist ?? FILE_RULE_ALLOWLIST
  const lines = text.split('\n')
  const kind = commentKind(path, lines[0] ?? '')
  const { raw, markers } = findMarkers(text, kind)
  const covered = new Set()
  for (const m of markers) if (m.valid) { covered.add(m.line); covered.add(m.line + 1) }
  const entry = fileAllowlist.find((e) => e.path === path)
  const result = {
    kind,
    lines: lines.length,
    findings: [],
    synthetic: 0,
    marked: 0,
    allowlisted: {},
    markerList: markers,
    markers: {
      raw,
      inComments: markers.length,
      withReason: markers.filter((m) => m.valid).length,
      withoutReason: markers.filter((m) => !m.valid).length,
    },
  }
  lines.forEach((line, idx) => {
    if (line.length < 7) return // the shortest shape is an address at pm.me
    for (const s of findShapes(line)) {
      if (s.synthetic) { result.synthetic++; continue }
      const lineNo = idx + 1
      if (covered.has(lineNo)) { result.marked++; continue }
      if (entry && entry.rules.includes(s.kind)) {
        result.allowlisted[s.kind] = (result.allowlisted[s.kind] ?? 0) + 1
        continue
      }
      result.findings.push({ line: lineNo, col: s.index + 1, kind: s.kind, shape: maskShape(s.kind, s.text) })
    }
  })
  for (const n of findCommentNames(text, kind)) {
    if (n.synthetic) { result.synthetic++; continue }
    if (covered.has(n.line)) { result.marked++; continue }
    if (entry && entry.rules.includes('name')) { result.allowlisted.name = (result.allowlisted.name ?? 0) + 1; continue }
    result.findings.push({ line: n.line, col: n.col, kind: 'name', shape: maskShape('name', n.text) })
  }
  return result
}

// ---------------------------------------------------------------------------------------------
// Rule D and the allowlists
// ---------------------------------------------------------------------------------------------

/**
 * Rule D over a list of tracked paths: [{ file, ext, why }] for every data / binary file that is not approved.
 * `why` is 'unlisted' (no entry) or 'hash-mismatch' (listed, but the content is no longer the approved one).
 * `hashOf(path)` returns the file's sha256 hex (default: read it from disk); null never matches.
 */
export function dataFileFindings(paths, allowlist = DATA_FILE_ALLOWLIST, hashOf = sha256OfFile) {
  const approved = new Map(allowlist.map((e) => [e.path, e.sha256]))
  const out = []
  for (const p of paths) {
    if (!isDataFile(p)) continue
    if (!approved.has(p)) out.push({ file: p, ext: extensionOf(p), why: 'unlisted' })
    else if (hashOf(p) !== approved.get(p)) out.push({ file: p, ext: extensionOf(p), why: 'hash-mismatch' })
  }
  return out
}

const realReason = (r) => typeof r === 'string' && r.trim().length >= 12 && /[A-Za-z]{3}/.test(r)

/**
 * Problems with the allowlists themselves (each one is red): a reason that is not a reason, a
 * duplicate, a path that is not tracked (stale), a data entry that is not a data file, a file-level
 * entry for a file that CAN hold a comment (use the marker), an unknown rule, and a listed rule
 * that suppressed nothing (`used` maps path -> Set of rule kinds that suppressed a shape).
 * `tracked` is the set of tracked paths.
 */
export function allowlistProblems({ dataAllowlist, fileAllowlist, tracked, used, firstLines = new Map() }) {
  const problems = []
  const seen = new Set()
  for (const e of dataAllowlist) {
    const where = `DATA_FILE_ALLOWLIST ${e.path}`
    if (seen.has(`d:${e.path}`)) problems.push(`${where}: listed twice`)
    seen.add(`d:${e.path}`)
    if (!realReason(e.reason)) problems.push(`${where}: the reason is missing or is not a reason`)
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) problems.push(`${where}: sha256 must be 64 lowercase hex characters`)
    if (!tracked.has(e.path)) problems.push(`${where}: stale — no such tracked file`)
    else if (!isDataFile(e.path)) problems.push(`${where}: not a data file (Rule D does not judge this extension) — remove the entry`)
  }
  for (const e of fileAllowlist) {
    const where = `FILE_RULE_ALLOWLIST ${e.path}`
    if (seen.has(`f:${e.path}`)) problems.push(`${where}: listed twice`)
    seen.add(`f:${e.path}`)
    if (!realReason(e.reason)) problems.push(`${where}: the reason is missing or is not a reason`)
    if (!Array.isArray(e.rules) || e.rules.length === 0) problems.push(`${where}: rules must be a non-empty list`)
    for (const r of e.rules ?? []) if (!RULE_KINDS.includes(r)) problems.push(`${where}: unknown rule "${r}" (known: ${RULE_KINDS.join(', ')})`)
    if (!tracked.has(e.path)) {
      problems.push(`${where}: stale — no such tracked file`)
      continue
    }
    if (commentKind(e.path, firstLines.get(e.path) ?? '') !== null) {
      problems.push(`${where}: this file can hold a comment — use an in-place marker, not a file-level entry`)
    }
    for (const r of e.rules ?? []) {
      if (!used.get(e.path)?.has(r)) problems.push(`${where}: rule "${r}" suppresses nothing in this file — remove it`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Self-test fixtures (anti-blindness)
// ---------------------------------------------------------------------------------------------

/** The file-level entry the self-test applies to the planted allowlisted.json (never the real list). */
export const FIXTURE_FILE_ALLOWLIST = [
  {
    path: `${FIXTURE_DIR}allowlisted.json`,
    rules: ['phone', 'email'],
    reason: 'planted fixture: phones and e-mails excused at file level, the ID number must still be reported',
  },
]

/** Paths the self-test feeds to Rule D (no data file is ever committed for it), and its allowlist. */
export const FIXTURE_DATA_PATHS = ['fixture/planted.XLSX', 'fixture/planted.csv', 'fixture/allowed.pdf', 'fixture/notes.md', 'fixture/archive.tar.gz']
export const FIXTURE_DATA_HASH = 'ab'.repeat(32)
export const FIXTURE_DATA_ALLOWLIST = [{ path: 'fixture/allowed.pdf', sha256: FIXTURE_DATA_HASH, reason: 'planted fixture: an allowlisted data file must not be reported' }]
export const FIXTURE_DATA_EXPECTED = 2

/**
 * The EXACT result every planted fixture file must produce. A file missing from the folder, an extra
 * one, or any count that differs means the matcher or the fixture drifted: the CLI exits 2.
 *   findings   per kind (kinds with 0 are omitted)
 *   synthetic / marked   shapes excused as synthetic / by a valid marker
 *   rejected   markers inside real comments that carry no reason
 *   quoted     marker tokens that are NOT in a real comment (strings, code spans, prose)
 */
export const FIXTURE_EXPECTED = {
  'planted.ts': { findings: { phone: 16, sss: 1, philhealth: 1, tin: 2, pagibig: 1, email: 6 }, synthetic: 16, marked: 4, rejected: 1, quoted: 4 },
  'planted.sql': { findings: { phone: 2 }, synthetic: 0, marked: 5, rejected: 0, quoted: 1 },
  'planted.py': { findings: { phone: 3 }, synthetic: 0, marked: 2, rejected: 0, quoted: 2 },
  'planted.md': { findings: { phone: 3 }, synthetic: 0, marked: 2, rejected: 0, quoted: 2 },
  'planted.html': { findings: { phone: 1 }, synthetic: 0, marked: 1, rejected: 1, quoted: 0 },
  'planted.sh': { findings: { phone: 1 }, synthetic: 0, marked: 2, rejected: 0, quoted: 1 },
  'planted.json': { findings: { phone: 1, sss: 1, email: 1 }, synthetic: 0, marked: 0, rejected: 0, quoted: 1 },
  'allowlisted.json': { findings: { sss: 1 }, synthetic: 0, marked: 0, rejected: 0, quoted: 0, allowlisted: { phone: 1, email: 1 } },
}

/**
 * Evaluate the planted fixtures. `files` maps a fixture file name to its text. Returns
 * { ok, problems, total, expectedTotal } where total counts the findings summed over all files.
 */
export function evaluateFixtures(files, expected = FIXTURE_EXPECTED) {
  const problems = []
  let total = 0
  let expectedTotal = 0
  for (const name of Object.keys(files)) if (!(name in expected)) problems.push(`unexpected fixture file ${name} (add it to FIXTURE_EXPECTED, or remove it)`)
  for (const [name, want] of Object.entries(expected)) {
    expectedTotal += Object.values(want.findings).reduce((a, b) => a + b, 0)
    const text = files[name]
    if (text === undefined) { problems.push(`missing fixture file ${name}`); continue }
    const got = scanText(`${FIXTURE_DIR}${name}`, text, { fileAllowlist: FIXTURE_FILE_ALLOWLIST })
    const byKind = {}
    for (const f of got.findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1
    total += got.findings.length
    const actual = {
      findings: byKind,
      synthetic: got.synthetic,
      marked: got.marked,
      rejected: got.markers.withoutReason,
      quoted: got.markers.raw - got.markers.inComments,
      ...(want.allowlisted ? { allowlisted: got.allowlisted } : {}),
    }
    if (JSON.stringify(sortKeys(actual)) !== JSON.stringify(sortKeys(want))) {
      problems.push(`${name}: expected ${JSON.stringify(sortKeys(want))} but the matcher produced ${JSON.stringify(sortKeys(actual))}`)
    }
  }
  const d = dataFileFindings(FIXTURE_DATA_PATHS, FIXTURE_DATA_ALLOWLIST, () => FIXTURE_DATA_HASH)
  total += d.length
  expectedTotal += FIXTURE_DATA_EXPECTED
  if (d.length !== FIXTURE_DATA_EXPECTED) problems.push(`Rule D fixture: expected ${FIXTURE_DATA_EXPECTED} data-file finding(s), got ${d.length}`)
  return { ok: problems.length === 0, problems, total, expectedTotal }
}

function sortKeys(v) {
  if (Array.isArray(v) || v === null || typeof v !== 'object') return v
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
}
