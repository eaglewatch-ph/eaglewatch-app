// Matchers for the per-request clock guard (`npm run lint:request-now`,
// scripts/check-request-now.mjs). Unit tests:
// scripts/__tests__/request-now-matchers.test.ts.
//
// WHY. A server render is not one instant. The dashboard layout, the page
// under it and every Suspense boundary that streams in later each used to read
// the clock for themselves, so a render that straddles PHT midnight could show
// two different "todays" — the layout's TodayProvider on one day, the page's
// headline on the next — and a page that reads the clock twice could disagree
// with itself. `getRequestNow()` / `getRequestTodayPHT()`
// (lib/datetime/request-now.ts) are React cache()'d: one instant per request.
//
// RULE. In a server `page.tsx` / `layout.tsx` under app/ (no 'use client'
// directive), every zero-arg `Date.now()`, `new Date()` or `todayPHT()` call is
// one read. `new Date(Date.now())` is one read (the inner `Date.now()`). A
// `new Date(x)` built from a value is not a read.
//
// RENDER-GRAPH RULE (added after the page rule). A page that reads its day
// through getRequestTodayPHT() can still disagree with the lib/ loader or
// server component it calls if THAT calls todayPHT() for itself — ~100 such
// modules existed. So every module in the SERVER RENDER GRAPH — a BFS over
// imports from every server (non-'use client') app/**/{page,layout,loading,
// template,default,not-found}.tsx, stopping at 'use client' files (they can't
// import the server-only helper). 'use server' files ARE followed: a server
// component can await one of their exports directly — the
// lib/dashboard/actions/* card loaders do — so that body runs in the render
// (an action body reads it at click time instead, where the helper is a plain
// clock read) — may not call a zero-arg `todayPHT()`. Page/layout files keep the
// stricter page rule above; Date.now() / new Date() in graph modules are NOT
// flagged (TTLs, durations, tokens and write timestamps must stay live). A
// module that is ALSO client-reachable can't import the helper — give it a
// required `today: string` parameter instead (no clock-reading default).
//
// WHAT THIS GUARD CANNOT SEE:
//   • a render-graph module's Date.now() / new Date() reads (only todayPHT());
//   • a module reached ONLY through a dynamic `import()` expression the
//     import scanner doesn't follow, or through a re-export barrel it can't
//     resolve (bare-package and unresolvable specifiers are ignored);
//   • a reference passed along uncalled (`fmt(Date.now)`), or todayPHT
//     re-bound some other way than an import (`const t = todayPHT; t()`,
//     `const { todayPHT: t } = await import(…)`). An `import { todayPHT as
//     today }` alias and an `import * as pht from '…/pht'` namespace ARE
//     followed (see todayCallPattern).
//
// Opt-out: `// request-now-ok: <reason>` on the line, or on a comment line
// directly above it. The reason is REQUIRED and must be on the marker's own
// line (horizontal whitespace only — a bare `\s` would let the next line
// supply it, the #1081 shape). Use it only for a read that is NOT a displayed
// or compared time (e.g. measuring a duration).

import {
  extractImportSpecifiers,
  maskComments,
  maskStrings,
  resolveSpecifier,
} from './clock-render-matchers.mjs'
import { isClientFile } from './timezone-hydration-matchers.mjs'

export const OK_RE = /\/\/[^\S\n]*request-now-ok:[^\S\n]*\S/

const TARGET_RE = /^app\/(?:.*\/)?(?:page|layout)\.tsx?$/

/** Is `file` (repo-relative, forward slashes) a route page/layout this guard scans? */
export function isRequestNowTarget(file) {
  return TARGET_RE.test(file) && !file.split('/').includes('__tests__')
}

// The lookbehind rejects member access (`x.todayPHT()`) and longer
// identifiers (`myTodayPHT()`, `MyDate.now()`); an explicit `globalThis.` on
// Date is the one qualifier that is still the real clock. Whitespace before
// the parens is allowed (`Date.now ()`) — review finding on PR 4.
const G = String.raw`(?:globalThis\.)?`
const READ_RE = new RegExp(
  String.raw`(?<![\w$.])(?:(?<now>` + G + String.raw`Date\s*\.\s*now\s*\(\s*\))` +
    String.raw`|(?<date>new\s+` + G + String.raw`Date\s*\(\s*\))|(?<today>todayPHT\s*\(\s*\)))`,
  'g',
)

/** `todayPHT` under another local name: `import { todayPHT as today }`
 *  (multi-line and `type`-free lists included) or `import * as pht from
 *  '…/pht'` called as `pht.todayPHT()`. Built from comment-masked source so
 *  the specifier string is still readable. */
function todayAliases(commentMasked) {
  const names = new Set()
  const spaces = new Set()
  for (const m of commentMasked.matchAll(/\bimport\s+(?!type\b)\{([^}]*)\}\s*from\s*['"][^'"]+['"]/g)) {
    for (const part of m[1].split(',')) {
      const a = part.trim().match(/^todayPHT\s+as\s+([A-Za-z_$][\w$]*)$/)
      if (a) names.add(a[1])
    }
  }
  for (const m of commentMasked.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g)) {
    if (/(?:^|\/)pht$/.test(m[2])) spaces.add(m[1])
  }
  return { names, spaces }
}

const reEsc = (n) => n.replace(/\$/g, '\\$')

/** A global regex for the aliased / namespaced zero-arg todayPHT calls in a
 *  source, or null when it imports none. */
function todayCallPattern(commentMasked) {
  const { names, spaces } = todayAliases(commentMasked)
  const alts = [
    ...[...names].map((n) => String.raw`(?<![\w$.])${reEsc(n)}\s*\(\s*\)`),
    ...[...spaces].map((n) => String.raw`(?<![\w$.])${reEsc(n)}\s*\.\s*todayPHT\s*\(\s*\)`),
  ]
  return alts.length ? new RegExp(alts.join('|'), 'g') : null
}

function isCommentLine(text) {
  const s = text.trim()
  return s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')
}

function optedOut(lines, i) {
  if (OK_RE.test(lines[i])) return true
  const prev = lines[i - 1]
  return prev != null && isCommentLine(prev) && OK_RE.test(prev)
}

/**
 * Every clock read in a server page/layout source. Returns `[]` for a
 * 'use client' file. Comments and string contents are masked first, so a
 * mention is not a read; a template literal's `${…}` interpolation is code.
 *
 * @param {string} src
 * @returns {{ line: number, call: 'Date.now()'|'new Date()'|'todayPHT()', text: string }[]} 1-based lines
 */
export function findRequestNowReads(src) {
  const lines = src.split('\n')
  if (isClientFile(lines)) return []
  const noComments = maskComments(src)
  const masked = maskStrings(noComments).split('\n')
  const aliasRe = todayCallPattern(noComments)
  const out = []
  masked.forEach((code, i) => {
    if (optedOut(lines, i)) return
    const hits = []
    for (const m of code.matchAll(READ_RE)) {
      const call = m.groups.now ? 'Date.now()' : m.groups.date ? 'new Date()' : 'todayPHT()'
      hits.push({ at: m.index, call })
    }
    if (aliasRe) {
      // `pht . todayPHT()` (spaces around the dot) also satisfies READ_RE at
      // the inner name — keep only the outer, aliased match.
      const spans = [...code.matchAll(aliasRe)].map((m) => [m.index, m.index + m[0].length])
      const inside = (at) => spans.some(([a, b]) => at > a && at < b)
      hits.splice(0, hits.length, ...hits.filter((h) => !inside(h.at)))
      for (const [a] of spans) hits.push({ at: a, call: 'todayPHT()' })
    }
    hits.sort((a, b) => a.at - b.at)
    for (const h of hits) out.push({ line: i + 1, call: h.call, text: lines[i].trim() })
  })
  return out
}

// ---------------------------------------------------------------------------
// Render-graph rule
// ---------------------------------------------------------------------------

const RENDER_ROOT_RE = /^app\/(?:.*\/)?(?:page|layout|loading|template|default|not-found)\.tsx?$/
const PAGE_OR_LAYOUT_RE = /^app\/(?:.*\/)?(?:page|layout)\.tsx?$/
const TODAY_RE = /(?<![\w$.])todayPHT\s*\(\s*\)/g

const asMap = (files) => (files instanceof Map ? files : new Map(Object.entries(files)))

/** Test files and the two modules that DEFINE the clock are not subject to the rule. */
export function isRenderPathExempt(file) {
  return (
    file === 'lib/datetime/pht.ts' ||
    file === 'lib/datetime/request-now.ts' ||
    file.split('/').includes('__tests__') ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  )
}

/**
 * The server render graph of `files` (Map or plain object of repo-relative
 * path -> source): every server route-segment file plus everything they import
 * at runtime, transitively. Walks through ANY resolvable file but never
 * enters (or roots at) a 'use client' file. A 'use server' file IS followed:
 * only a client importer turns its exports into RPC stubs — a server component
 * can await one directly (the lib/dashboard/actions/* card loaders), so its
 * body runs in the render. Pure — no fs/git — so tests drive it with an
 * in-memory map.
 *
 * @returns {Set<string>}
 */
export function computeRenderGraph(files) {
  const entries = asMap(files)
  const existing = new Set(entries.keys())
  const isClient = (text) => isClientFile(text.split('\n'))
  const seen = new Set()
  const queue = []
  for (const [file, text] of entries) {
    if (RENDER_ROOT_RE.test(file) && !file.split('/').includes('__tests__') && !isClient(text)) {
      seen.add(file)
      queue.push(file)
    }
  }
  while (queue.length) {
    const cur = queue.shift()
    for (const spec of extractImportSpecifiers(entries.get(cur))) {
      const resolved = resolveSpecifier(cur, spec, existing)
      if (!resolved || seen.has(resolved)) continue
      const text = entries.get(resolved)
      if (text == null || isClient(text)) continue
      seen.add(resolved)
      queue.push(resolved)
    }
  }
  return seen
}

/**
 * Every zero-arg `todayPHT()` in one source (comments/strings masked, opt-out
 * honoured). Does NOT apply the file-level scope — see findRenderGraphViolations.
 *
 * @param {string} src
 * @returns {{ line: number, call: 'todayPHT()', text: string }[]} 1-based lines
 */
export function findRenderPathTodayReads(src) {
  const lines = src.split('\n')
  const noComments = maskComments(src)
  const masked = maskStrings(noComments).split('\n')
  const aliasRe = todayCallPattern(noComments)
  const out = []
  masked.forEach((code, i) => {
    if (optedOut(lines, i)) return
    const spans = aliasRe ? [...code.matchAll(aliasRe)].map((m) => [m.index, m.index + m[0].length]) : []
    for (const m of code.matchAll(TODAY_RE)) {
      if (spans.some(([a, b]) => m.index > a && m.index < b)) continue
      out.push({ line: i + 1, call: 'todayPHT()', text: lines[i].trim() })
    }
    for (const _ of spans) out.push({ line: i + 1, call: 'todayPHT()', text: lines[i].trim() })
  })
  return out
}

/**
 * Violations of the render-graph rule across `files`: a zero-arg todayPHT() in
 * a non-page/layout, non-exempt module of the server render graph.
 *
 * @returns {{ file: string, line: number, call: 'todayPHT()', text: string }[]}
 */
export function findRenderGraphViolations(files) {
  const entries = asMap(files)
  const out = []
  for (const file of [...computeRenderGraph(entries)].sort()) {
    if (PAGE_OR_LAYOUT_RE.test(file) || isRenderPathExempt(file)) continue
    for (const v of findRenderPathTodayReads(entries.get(file))) out.push({ file, ...v })
  }
  return out
}
