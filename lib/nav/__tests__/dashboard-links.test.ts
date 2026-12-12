// lib/nav/__tests__/dashboard-links.test.ts
//
// Guards against hard-coded links to `/dashboard/...` destinations that have
// no page, no route handler and no next.config.ts redirect — the exact class
// of bug fixed across DarRowActions.tsx, ops-pill-details.ts, inbox-href.ts
// etc. in the 2026-09 breadcrumbs cleanup (six confirmed-404 hrefs).
//
// WHAT IT SCANS: every string/template literal under app/, components/, lib/
// (skipping tests and *.generated.ts) whose text starts with `/dashboard`.
//
// WHAT COUNTS AS VALID:
//   - an exact page route from PAGE_ROUTES (page-routes.generated.ts), where
//     a `[x]` segment matches anything and `[...x]` matches one-or-more
//     trailing segments;
//   - a `route.ts`/`route.tsx` handler under app/dashboard (collected fresh
//     from disk, same bracket rules, route groups `(x)` stripped);
//   - a next.config.ts `redirects()` `source` (`:param` / `:rest*` wildcards).
//
// A `${…}` that fills a WHOLE path segment (`/…/${id}/…`) becomes a wildcard
// segment that matches anything at that position. A `${…}` glued onto the END
// of a segment with no slash between the literal text and the brace (e.g.
// `guard-movement${qParam}`, `dtr${params}`) means "query/suffix appended" —
// everything from that point on (this segment and any after it) is dropped,
// and only the literal prefix before it is checked.
//
// Some `/dashboard`-prefixed literals are legitimately PREFIXES, not links —
// RBAC section gates, nav active-highlight groups, a route "base" constant
// that always gets a suffix appended, a `startsWith('/dashboard/')` bound.
// Those are named one at a time in ALLOWLIST below, never by skipping a
// whole file or directory.
//
// Literals inside `//` and `/* */` comments are ignored by a small
// character-level scanner (see `extractStringLiterals`) — a plain
// line-oriented regex would false-positive on every `// e.g. /dashboard/...`
// aside comment in this codebase.

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { PAGE_ROUTES } from '../breadcrumbs/page-routes.generated'

const ROOT = process.cwd()
const SCAN_DIRS = ['app', 'components', 'lib']
const SOURCE_EXT = ['.ts', '.tsx']

// ── 1. Walk source files ────────────────────────────────────────────────────

function isTestFile(name: string): boolean {
  return /\.test\.tsx?$/.test(name)
}

function collectSourceFiles(): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (name === 'node_modules' || name === '.next' || name === '__tests__') continue
        walk(full)
      } else if (SOURCE_EXT.some((ext) => name.endsWith(ext))) {
        if (isTestFile(name)) continue
        if (name.endsWith('.generated.ts') || name.endsWith('.generated.tsx')) continue
        files.push(full)
      }
    }
  }
  for (const d of SCAN_DIRS) walk(join(ROOT, d))
  return files
}

// ── 2. Extract string/template literals, skipping comments ────────────────

export type Literal = { raw: string; line: number }

/** Character-level scan: tracks `//`, `/* *\/`, `'...'`, `"..."` and
 *  `` `...` `` (including nested `${...}` by brace-depth) so a literal that
 *  merely LOOKS like it starts a string inside a comment is never collected,
 *  and a real literal spanning a `${…}` with internal braces is captured
 *  whole. Deliberately not a full parser — a `${…}` whose inner expression
 *  contains an unbalanced `}` inside its OWN string/regex would defeat the
 *  brace counter; none of this codebase's `/dashboard` template literals do
 *  that (they interpolate plain identifiers/property paths). */
export function extractStringLiterals(source: string): Literal[] {
  const out: Literal[] = []
  let i = 0
  let line = 1
  const len = source.length
  const adv = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === '\n') line++
      i++
    }
  }
  while (i < len) {
    const c = source[i]
    const c2 = source[i + 1]
    if (c === '/' && c2 === '/') {
      while (i < len && source[i] !== '\n') adv()
      continue
    }
    if (c === '/' && c2 === '*') {
      adv(2)
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) adv()
      adv(2)
      continue
    }
    if (c === "'" || c === '"') {
      const quote = c
      const startLine = line
      let value = ''
      adv()
      while (i < len && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') {
          value += source[i] + (source[i + 1] ?? '')
          adv(2)
          continue
        }
        value += source[i]
        adv()
      }
      if (source[i] === quote) adv()
      out.push({ raw: value, line: startLine })
      continue
    }
    if (c === '`') {
      const startLine = line
      let value = ''
      adv()
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\') {
          value += source[i] + (source[i + 1] ?? '')
          adv(2)
          continue
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          value += '${'
          adv(2)
          let depth = 1
          while (i < len && depth > 0) {
            if (source[i] === '{') depth++
            else if (source[i] === '}') {
              depth--
              if (depth === 0) break
            }
            value += source[i]
            adv()
          }
          value += '}'
          if (source[i] === '}') adv()
          continue
        }
        value += source[i]
        adv()
      }
      if (source[i] === '`') adv()
      out.push({ raw: value, line: startLine })
      continue
    }
    adv()
  }
  return out
}

// ── 3. Candidate → segment list, honouring the `${…}` rules ────────────────

const WILDCARD = '\u0000WILD\u0000'

/** Turns a raw literal's text into a segment array ready for matching, or
 *  `null` if the literal is not a `/dashboard...` path at all. Strips a
 *  query/hash suffix first (never part of route matching), then walks
 *  segments: a `${…}` occupying the WHOLE segment becomes WILDCARD; a
 *  `${…}` glued to other text within a segment truncates the path there
 *  (that segment and everything after it is dropped — "query/suffix
 *  appended", per the task spec). */
export function candidateSegments(raw: string): string[] | null {
  if (!raw.startsWith('/dashboard')) return null
  const out: string[] = []
  let current = ''
  let i = 0
  const n = raw.length
  while (i < n) {
    const ch = raw[i]
    if (ch === '$' && raw[i + 1] === '{') {
      // Find the matching close brace, respecting nesting (a ternary's own
      // template literal, e.g. `${previewAs ? `?as=${previewAs}` : ''}`,
      // nests a second `${…}` inside the first).
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (raw[j] === '{') depth++
        else if (raw[j] === '}') depth--
        j++
      }
      if (current === '') {
        // This `${…}` STARTS the segment. Look at what follows it.
        const next = raw[j]
        if (next === '/') {
          // Clean whole-segment interpolation — becomes a wildcard, keep going.
          out.push(WILDCARD)
          i = j + 1
          continue
        }
        // Nothing (end of string), a `?`/`#`, literal text, or another
        // `${…}` glued right after — all mean "suffix appended from here
        // on". Still count THIS interpolation as a wildcard segment (it is
        // a real path segment, e.g. an id), then stop.
        out.push(WILDCARD)
        return out
      }
      // A `${…}` glued onto the END of already-built literal text within
      // this segment (e.g. `guard-movement${qParam}`) — keep the literal
      // prefix as the final segment, then stop.
      out.push(current)
      return out
    }
    if (ch === '/') {
      if (current) out.push(current)
      current = ''
      i++
      continue
    }
    if (ch === '?' || ch === '#') {
      if (current) out.push(current)
      return out
    }
    current += ch
    i++
  }
  if (current) out.push(current)
  return out
}

// ── 4. Route sources ────────────────────────────────────────────────────────

function segmentsForDir(relDir: string): string[] {
  return relDir
    .split(sep)
    .filter((s) => s && !(s.startsWith('(') && s.endsWith(')')))
}

function collectRouteHandlerPaths(): string[][] {
  const out: string[][] = []
  const appDir = join(ROOT, 'app')
  const walk = (dir: string) => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (name.startsWith('_') || name.startsWith('@')) continue
        walk(full)
      } else if (name === 'route.ts' || name === 'route.tsx') {
        const relDir = relative(appDir, dir)
        out.push(segmentsForDir(relDir))
      }
    }
  }
  walk(join(appDir, 'dashboard'))
  return out
}

function collectPageRoutePaths(): string[][] {
  return PAGE_ROUTES.map((r) => r.split('/').filter((s) => s.length > 0))
}

type RedirectSource = { segments: string[] }

function collectRedirectSources(): RedirectSource[] {
  let text: string
  try {
    text = readFileSync(join(ROOT, 'next.config.ts'), 'utf8')
  } catch {
    return []
  }
  const out: RedirectSource[] = []
  const re = /source:\s*'([^']+)'/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!m[1].startsWith('/dashboard')) continue
    out.push({ segments: m[1].split('/').filter((s) => s.length > 0) })
  }
  return out
}

// ── 5. Matching ──────────────────────────────────────────────────────────────

/** `[x]` matches any single segment; `[...x]` (must be last) matches one or
 *  more trailing segments; anything else must match exactly. A WILDCARD
 *  candidate segment (from a whole-segment `${…}`) matches any route
 *  segment, dynamic or static. */
function segmentsMatch(candidate: string[], route: string[]): boolean {
  let ci = 0
  let ri = 0
  while (ri < route.length) {
    const rSeg = route[ri]
    const isCatchAll = rSeg.startsWith('[...') && rSeg.endsWith(']')
    if (isCatchAll) {
      // Must consume at least one remaining candidate segment, and must be
      // the last route segment (Next.js catch-alls are always terminal).
      return ci < candidate.length && ri === route.length - 1
    }
    if (ci >= candidate.length) return false
    const cSeg = candidate[ci]
    const isDynamic = rSeg.startsWith('[') && rSeg.endsWith(']')
    if (isDynamic) {
      // single dynamic segment — matches anything
    } else if (cSeg !== WILDCARD && cSeg !== rSeg) {
      return false
    }
    ci++
    ri++
  }
  return ci === candidate.length
}

/** `:param` matches one segment; `:name*` (only ever `:rest*` in this repo)
 *  matches one-or-more trailing segments and must be last. */
function matchesRedirectSource(candidate: string[], source: string[]): boolean {
  let ci = 0
  let ri = 0
  while (ri < source.length) {
    const sSeg = source[ri]
    if (sSeg.startsWith(':') && sSeg.endsWith('*')) {
      return ci < candidate.length && ri === source.length - 1
    }
    if (ci >= candidate.length) return false
    const cSeg = candidate[ci]
    const isParam = sSeg.startsWith(':')
    if (isParam) {
      // single param — matches anything
    } else if (cSeg !== WILDCARD && cSeg !== sSeg) {
      return false
    }
    ci++
    ri++
  }
  return ci === candidate.length
}

function isValidDashboardPath(
  segments: string[],
  pageRoutes: string[][],
  routeHandlers: string[][],
  redirects: RedirectSource[],
): boolean {
  if (segments.length === 0) return false
  if (pageRoutes.some((r) => segmentsMatch(segments, r))) return true
  if (routeHandlers.some((r) => segmentsMatch(segments, r))) return true
  if (redirects.some((r) => matchesRedirectSource(segments, r.segments))) return true
  return false
}

// ── 6. Allowlist ─────────────────────────────────────────────────────────────
//
// One entry per `[file, literal]` pair actually seen in the scan, never a
// whole file or directory skip. Grouped by file with the reason repeated
// once per group for readability; still checked one literal at a time below.

type AllowEntry = { file: string; literal: string; reason: string }

const RBAC_SECTION_PREFIX_REASON =
  'lib/admin-rbac/sections.ts: `urlPrefixes` — a longest-prefix-match gate key, not a page link (see file header).'
const rbacSectionPrefixes = (() => {
  const text = readFileSync(join(ROOT, 'lib/admin-rbac/sections.ts'), 'utf8')
  return extractStringLiterals(text)
    .map((l) => l.raw)
    .filter((s) => s.startsWith('/dashboard'))
})()

// lib/nav/admin-nav.ts: NavGroup `paths`/`gatePaths` and NavLink
// `matchPrefixes`, and the DASHBOARD_DRILLDOWN_PREFIXES list, are
// active-highlight / visibility-gate prefixes, not
// necessarily a single page (see NavGroupDef/NavLink doc comments). Their
// array bodies are blanked before scanning — NOT allowlisted by literal —
// because the allowlist is per file+literal: a group's `paths` entry would
// otherwise also exempt a real `href:` with the same text, which is exactly
// how a dead "Hazard" sidebar link slipped past this test.
const NAV_FILE = 'lib/nav/admin-nav.ts'
function maskNavPrefixArrays(source: string): string {
  return source.replace(
    /((?:matchPrefixes|paths|gatePaths):\s*\[|DASHBOARD_DRILLDOWN_PREFIXES\s*=\s*\[)([^\]]*)(\])/g,
    (_m, open: string, body: string, close: string) => open + body.replace(/[^\n]/g, ' ') + close,
  )
}

const ALLOWLIST: AllowEntry[] = [
  ...rbacSectionPrefixes.map((literal) => ({
    file: 'lib/admin-rbac/sections.ts',
    literal,
    reason: RBAC_SECTION_PREFIX_REASON,
  })),
  {
    file: 'lib/safe-redirect.ts',
    literal: '/dashboard/',
    reason: 'Prefix bound in a startsWith() scope check ("is this path under /dashboard/"), not a link.',
  },
  {
    file: 'app/dashboard/admin/deployment/expiring-files/licences/LicencesView.tsx',
    literal: '/dashboard/admin/deployment/expiring-files/licences',
    reason: '`downloadBase` — the licences route folder; LicencesTable appends `/pdf` or `/xlsx` (the export routes).',
  },
  {
    file: 'lib/doc201/month-list-href.ts',
    literal: '/dashboard/admin/deployment/expiring-files/history',
    reason: '`MONTH_LIST_BASE_PATH` — monthListHref appends `/${month}` (the page is `history/[month]`); the bare folder has no page.',
  },
  {
    file: 'lib/store-shifts/clients.ts',
    literal: '/dashboard/reports/securityassistant/mcdonalds',
    reason: '`routeBase` — a client-specific route prefix that every call site appends a page suffix to.',
  },
  {
    file: 'lib/store-shifts/clients.ts',
    literal: '/dashboard/reports/securityassistant/planet-sports',
    reason: '`routeBase` — a client-specific route prefix that every call site appends a page suffix to.',
  },
  {
    file: 'components/store-shifts/StoreShiftsClient.tsx',
    literal: '/dashboard/reports/securityassistant/mcdonalds',
    reason: '`const BASE` — route prefix; every use appends a client sub-path.',
  },
  {
    file: 'components/store-shifts/PsStoreShiftsClient.tsx',
    literal: '/dashboard/reports/securityassistant/planet-sports',
    reason: '`const BASE` — route prefix; every use appends a client sub-path.',
  },
  {
    file: 'lib/nav/breadcrumbs/labels.ts',
    literal: '/dashboard/reports/admin',
    reason: 'PATH_LABELS labels a breadcrumb STEP, not necessarily a link — this folder has no page.tsx of its own (renders as plain text per build-trail.ts), only sub-pages do.',
  },
  {
    file: 'lib/nav/breadcrumbs/build-trail.ts',
    literal: '/dashboard/reports/supervisor',
    reason: 'HOME_FOLDS prefix — paths UNDER this folder fold into the supervisor Home step; the folder itself has no page and is never linked.',
  },
  {
    file: 'app/dashboard/supervisors-portal/movements-requests/MovementsSection.tsx',
    literal: '/dashboard/supervisors-portal/guards',
    reason: '`guardProfileBase` prop — RecordsTable appends `/${guardId}` to it; the bare folder has no page, only `guards/[id]` does.',
  },
  {
    file: 'app/dashboard/supervisors-portal/movements-requests/RequestsSection.tsx',
    literal: '/dashboard/supervisors-portal/guards',
    reason: '`guardProfileBase` prop — RequestsRecordsTable appends `/${guardId}` to it; the bare folder has no page, only `guards/[id]` does.',
  },
]

function allowlistKey(file: string, literal: string): string {
  return `${file}\u0000${literal}`
}

const ALLOWLIST_SET = new Set(ALLOWLIST.map((e) => allowlistKey(e.file, e.literal)))

// ── 7. The scan ──────────────────────────────────────────────────────────────

type Finding = { file: string; line: number; literal: string }

function scan(): Finding[] {
  const pageRoutes = collectPageRoutePaths()
  const routeHandlers = collectRouteHandlerPaths()
  const redirects = collectRedirectSources()
  const findings: Finding[] = []

  for (const abs of collectSourceFiles()) {
    const relFile = relative(ROOT, abs)
    const raw = readFileSync(abs, 'utf8')
    const source = relFile === NAV_FILE ? maskNavPrefixArrays(raw) : raw
    for (const lit of extractStringLiterals(source)) {
      if (!lit.raw.startsWith('/dashboard')) continue
      if (ALLOWLIST_SET.has(allowlistKey(relFile, lit.raw))) continue
      const segments = candidateSegments(lit.raw)
      if (!segments) continue
      if (!isValidDashboardPath(segments, pageRoutes, routeHandlers, redirects)) {
        findings.push({ file: relFile, line: lit.line, literal: lit.raw })
      }
    }
  }
  return findings
}

describe('dashboard link literals', () => {
  // A synchronous read of all of app/, components/ and lib/: ~0.54s alone, 8.8s in the load-55
  // full run of 2026-10-08 — disk + CPU contention, not this test's own work. Same reasoning
  // and limit as SCAN_TIMEOUT_MS in __tests__/rate-limit-enforcement.test.ts: only a hang
  // should fail it.
  it('every /dashboard string/template literal resolves to a real page, route handler, redirect source, or is allowlisted', { timeout: 60_000 }, () => {
    const findings = scan()
    if (findings.length > 0) {
      const report = findings
        .map((f) => `  ${f.file}:${f.line}  ${JSON.stringify(f.literal)}`)
        .join('\n')
      expect.fail(
        `${findings.length} /dashboard link(s) do not resolve to a page, route handler, or redirect, ` +
          `and are not in the ALLOWLIST:\n${report}\n\n` +
          `Fix the destination, or if this is a legitimate prefix (not a link), add a ` +
          `{ file, literal, reason } entry to ALLOWLIST in this test.`,
      )
    }
  })

  it('sanity: the allowlist itself only contains /dashboard-prefixed literals', () => {
    for (const e of ALLOWLIST) {
      expect(e.literal.startsWith('/dashboard')).toBe(true)
      expect(e.reason.length).toBeGreaterThan(0)
    }
  })
})
