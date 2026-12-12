// Matchers for the guide-text real-site guard (`npm run lint:guide-sites`,
// scripts/check-guide-sites.mjs). Unit tests: scripts/__tests__/guide-sites-matchers.test.ts.
//
// WHY. The staff guides (Supervisors Portal, Post Inspections, Post Proposals) and the scripts that
// seed and photograph their figures are published to staff as screenshots and PDFs, and the repo is
// copied into every clone and review tool. A guide example that names a real client site ("Eton's
// 76 / 58 cleared in one click") leaks the client's staffing. Examples use the invented guide world
// instead (scripts/guides/guide-world.mjs: Harborview Exchange, Lakeside Commerce Hub, Bayfront
// Logistics Park, Northgate Plaza). #1509 swept the screenshots and PDFs; this keeps the text clean.
//
// A client or site name is a business name, not personal data, so a plain denylist is fine here
// (lint:pii has no pattern for a name, and must not). The list is small and explicit: add a name
// when it actually shows up in guide text, with the reason.
//
// SCANNED (isGuideSurface): any tracked text file under a `guide/` or `guides/` folder (the in-app
// guide routes and components, components/guides, docs/guides), scripts/guides/**, and the e2e
// fixtures that restate guide examples (SURFACE_FILES).
// NOT SCANNED: other app code and tests (a real client name in an ordinary test is lint:pii's
// business, not this guard's), the PDFs under docs/guides (binary: their source is the guide route,
// which is scanned) and images.
//
// A match is a whole word, case-insensitive, so "Eton", "Eton's" and "Eton&rsquo;s" are hits while
// "skeleton" and "Etonic" are not.
//
// Opt-out: `real-site-ok: <reason>` in a REAL comment on the hit's line or the line directly above,
// recognised for every comment syntax lint:pii knows (commentSpans). A marker inside a string, a
// template literal, a code span or a docstring is not a marker. The reason is mandatory and must be
// on the marker's own line.

import { commentKind, commentSpans } from './committed-pii-matchers.mjs'

/** Real client / site names that must not appear on a guide surface. Add a name with a reason. */
export const REAL_SITE_DENYLIST = [
  { name: 'Eton', reason: 'a real client; its staffing figures were quoted in the Post Proposals guide (#1509 follow-up)' },
]

/** Folders (any depth) and path patterns that make a tracked text file a guide surface. */
const SURFACE_PATTERNS = [/(^|\/)guides?\//, /^scripts\/guides\//]

/** Single files outside those folders that restate guide examples. */
export const SURFACE_FILES = ['e2e/post-proposals/fixtures.ts']

/** The guard's own planted fixtures: read only by the self-test. */
export const FIXTURE_DIR = 'scripts/fixtures/guide-sites/'

const TEXT_EXT = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|md|mdx|html?|css|json|ya?ml|txt|sh)$/i

/** True for a tracked path whose text is (or restates) staff-guide content. */
export function isGuideSurface(path) {
  if (path.startsWith(FIXTURE_DIR)) return false
  if (!TEXT_EXT.test(path)) return false
  return SURFACE_FILES.includes(path) || SURFACE_PATTERNS.some((re) => re.test(path))
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const NAME_RES = REAL_SITE_DENYLIST.map((e) => ({
  name: e.name,
  re: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(e.name)}(?![\\p{L}\\p{N}_])`, 'giu'),
}))

const MARKER_RE = /(?<![\w-])real-site-ok:/g
const RAW_MARKER_RE = /real-site-ok:/g

/** The markers inside real comments: { raw, markers: [{ line, valid }] }. */
export function findMarkers(text, kind) {
  const raw = (text.match(RAW_MARKER_RE) ?? []).length
  if (raw === 0 || !kind) return { raw, markers: [] }
  const markers = []
  for (const span of commentSpans(text, kind)) {
    const body = text.slice(span.start, span.end)
    if (!body.includes('real-site-ok:')) continue
    for (const m of body.matchAll(MARKER_RE)) {
      const rest = body.slice(m.index + m[0].length).split('\n')[0]
      const abs = span.start + m.index
      const line = text.slice(0, abs).split('\n').length
      markers.push({ line, valid: /[\p{L}\p{N}]/u.test(rest) })
    }
  }
  return { raw, markers }
}

/**
 * Scan one guide-surface file. Returns { findings: [{ line, col, name }], marked, markers }.
 * `marked` counts hits excused by a valid marker on the same line or the line above.
 */
export function findRealSites(path, text) {
  const lines = text.split('\n')
  const { raw, markers } = findMarkers(text, commentKind(path, lines[0] ?? ''))
  const covered = new Set()
  for (const m of markers) if (m.valid) { covered.add(m.line); covered.add(m.line + 1) }
  const findings = []
  let marked = 0
  lines.forEach((line, idx) => {
    for (const { name, re } of NAME_RES) {
      re.lastIndex = 0
      for (const m of line.matchAll(re)) {
        if (covered.has(idx + 1)) marked++
        else findings.push({ line: idx + 1, col: m.index + 1, name })
      }
    }
  })
  return {
    findings,
    marked,
    markers: { raw, inComments: markers.length, withoutReason: markers.filter((m) => !m.valid).length },
  }
}

// ---------------------------------------------------------------------------------------------
// Self-test fixtures (anti-blindness): one planted hit per file, plus decoys and markers.
// ---------------------------------------------------------------------------------------------

/**
 * The EXACT result each planted fixture must produce (the CLI exits 2 on any difference):
 *   findings  hits reported      marked  hits excused by a valid marker
 *   rejected  markers in real comments with no reason      quoted  marker tokens NOT in a real comment
 */
export const FIXTURE_EXPECTED = {
  'planted.tsx': { findings: 3, marked: 2, rejected: 1, quoted: 1 },
  'planted.md': { findings: 2, marked: 1, rejected: 0, quoted: 1 },
}

/** Evaluate the planted fixtures. `files` maps a fixture file name to its text. Returns { ok, problems, total, expectedTotal }. */
export function evaluateFixtures(files, expected = FIXTURE_EXPECTED) {
  const problems = []
  let total = 0
  let expectedTotal = 0
  for (const name of Object.keys(files)) if (!(name in expected)) problems.push(`unexpected fixture file ${name} (add it to FIXTURE_EXPECTED, or remove it)`)
  for (const [name, want] of Object.entries(expected)) {
    expectedTotal += want.findings
    const text = files[name]
    if (text === undefined) { problems.push(`missing fixture file ${name}`); continue }
    const got = findRealSites(`${FIXTURE_DIR}${name}`, text)
    total += got.findings.length
    const actual = { findings: got.findings.length, marked: got.marked, rejected: got.markers.withoutReason, quoted: got.markers.raw - got.markers.inComments }
    if (JSON.stringify(actual) !== JSON.stringify(want)) {
      problems.push(`${name}: expected ${JSON.stringify(want)} but the matcher produced ${JSON.stringify(actual)}`)
    }
  }
  return { ok: problems.length === 0, problems, total, expectedTotal }
}
