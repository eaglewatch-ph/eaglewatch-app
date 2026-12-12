// lib/nav/breadcrumbs/build-trail.ts
//
// Pure: turns the current URL into the shell breadcrumb trail
// (components/nav/breadcrumbs/ShellBreadcrumbs.tsx renders it).
//
//   /dashboard/admin/deployment/guard-movement/<uuid>
//   → Home / Deployment / Guard Movement / <name the page registered, or "Details">
//
// Rules:
// - The trail starts at the viewer's role home ("Home"). A path under that
//   home drops the home's own folders, so a guard sees "Home / Sound-off", not
//   "Home / Reports / Guard / Sound-off". A home can also swallow folders that
//   live elsewhere (HOME_FOLDS): a supervisor sees "Home / Sample", not
//   "Home / Reports / Supervisor / Sample".
// - A step is a link only when a page exists at that URL (PAGE_ROUTES); a bare
//   folder like /dashboard/admin/clients shows as plain text instead of a 404.
//   STEP_HREF_OVERRIDES (labels.ts) links the few non-page steps that have a
//   real page to go to (moved list pages).
// - A dynamic step with no page of its own (/dashboard/employees/<id>) is
//   dropped unless the page named it or it is a date.
// - No trail on the home page itself or on print views.

import { PAGE_ROUTES } from './page-routes.generated'
import { PARAM_LABELS, PATH_LABELS, STEP_HREF_OVERRIDES, formatDateSegment, navLabelFor, titleizeSegment } from './labels'

export type Crumb = {
  label: string
  /** Omitted for the current page and for folders with no page. */
  href?: string
}

type TrieNode = {
  isPage: boolean
  statics: Map<string, TrieNode>
  dynamic?: { param: string; node: TrieNode }
}

function newNode(): TrieNode {
  return { isPage: false, statics: new Map() }
}

function buildTrie(routes: readonly string[]): TrieNode {
  const root = newNode()
  for (const route of routes) {
    let node = root
    for (const seg of route.split('/').filter(Boolean)) {
      const m = /^\[{1,2}\.{0,3}([^\]]+)\]{1,2}$/.exec(seg)
      if (m) {
        node.dynamic ??= { param: m[1], node: newNode() }
        node = node.dynamic.node
      } else {
        let next = node.statics.get(seg)
        if (!next) node.statics.set(seg, (next = newNode()))
        node = next
      }
    }
    node.isPage = true
  }
  return root
}

let defaultTrie: TrieNode | null = null

/** Print views and similar full-screen pages carry no trail. */
const NO_TRAIL_SEGMENTS = new Set(['print', 'record-print'])

/**
 * Folders outside a role home that belong to it. Paths under one fold into the
 * "Home" step exactly like paths under the home itself. Only field-role report
 * folders whose home lives elsewhere; admins still see the full path.
 */
const HOME_FOLDS: Readonly<Record<string, readonly string[]>> = {
  '/dashboard/supervisors-portal': ['/dashboard/reports/supervisor'],
}

export type BuildTrailInput = {
  pathname: string
  /** The viewer's role home (lib/settings/landing-options.ts roleHomePath). */
  homePath: string
  /** Names pages registered for dynamic steps, keyed by the raw URL segment. */
  names?: Readonly<Record<string, string>>
  /** Test seam; defaults to the generated manifest. */
  routes?: readonly string[]
}

/** The trail for `pathname`, or null when none should render. */
export function buildTrail({ pathname, homePath, names = {}, routes }: BuildTrailInput): Crumb[] | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (!path.startsWith('/dashboard')) return null
  if (path === '/dashboard' || path === homePath) return null

  const segments = path.split('/').filter(Boolean)
  if (segments.some((s) => NO_TRAIL_SEGMENTS.has(s))) return null

  const trie = routes ? buildTrie(routes) : (defaultTrie ??= buildTrie(PAGE_ROUTES))
  // Everything before `start` is covered by the "Home" step.
  let start = 1
  for (const prefix of [homePath, ...(HOME_FOLDS[homePath] ?? [])]) {
    const prefixSegments = prefix.split('/').filter(Boolean)
    const under =
      prefixSegments.length > 0 &&
      prefixSegments.every((s, i) => segments[i] === s) &&
      segments.length > prefixSegments.length
    if (under) start = Math.max(start, prefixSegments.length)
  }

  const crumbs: Crumb[] = [{ label: 'Home', href: homePath }]

  // Walk the trie from the root so dynamic params are recognised even in the
  // part of the path the Home step swallows.
  let node: TrieNode | undefined = trie
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    let param: string | undefined
    if (node) {
      const staticNext = node.statics.get(seg)
      if (staticNext) node = staticNext
      else if (node.dynamic) {
        param = node.dynamic.param
        node = node.dynamic.node
      } else node = undefined
    }
    if (i < start) continue

    const href = '/' + segments.slice(0, i + 1).join('/')
    const isLast = i === segments.length - 1
    const isPage = node?.isPage ?? false
    const decoded = safeDecode(seg)
    const named = names[seg] ?? names[decoded]

    let label: string
    if (named) label = named
    else if (param) {
      const date = formatDateSegment(decoded)
      if (!date && !isPage && !isLast) continue
      label = date ?? PARAM_LABELS[param] ?? 'Details'
    } else {
      label = PATH_LABELS[patternOf(segments, i, trie)] ?? navLabelFor(href) ?? titleizeSegment(decoded)
    }

    const stepHref = isPage ? href : STEP_HREF_OVERRIDES[href]
    crumbs.push(stepHref && !isLast ? { label, href: stepHref } : { label })
  }

  return crumbs.length >= 2 ? crumbs : null
}

/** The route pattern (with [params]) for segments[0..i], for PATH_LABELS. */
function patternOf(segments: string[], i: number, trie: TrieNode): string {
  const out: string[] = []
  let node: TrieNode | undefined = trie
  for (let j = 0; j <= i; j++) {
    const seg = segments[j]
    const staticNext: TrieNode | undefined = node?.statics.get(seg)
    if (staticNext) {
      out.push(seg)
      node = staticNext
    } else if (node?.dynamic) {
      out.push(`[${node.dynamic.param}]`)
      node = node.dynamic.node
    } else {
      out.push(seg)
      node = undefined
    }
  }
  return '/' + out.join('/')
}

/**
 * The route pattern a concrete path renders, e.g.
 * /dashboard/admin/deployment/guard-movement/abc → …/guard-movement/[id].
 * Null when no page renders that exact path.
 */
export function routePatternFor(pathname: string, routes?: readonly string[]): { pattern: string; endsDynamic: boolean } | null {
  const trie = routes ? buildTrie(routes) : (defaultTrie ??= buildTrie(PAGE_ROUTES))
  const segments = pathname.split('/').filter(Boolean)
  const out: string[] = []
  let node: TrieNode | undefined = trie
  let endsDynamic = false
  for (const seg of segments) {
    const staticNext: TrieNode | undefined = node?.statics.get(seg)
    if (staticNext) {
      out.push(seg)
      node = staticNext
      endsDynamic = false
    } else if (node?.dynamic) {
      out.push(`[${node.dynamic.param}]`)
      node = node.dynamic.node
      endsDynamic = true
    } else return null
  }
  if (!node?.isPage) return null
  return { pattern: '/' + out.join("/"), endsDynamic }
}

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}
