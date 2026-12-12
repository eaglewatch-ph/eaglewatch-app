// lib/nav/record-pager.ts
//
// "3 of 42" with previous / next on a record's detail page, for the list the
// user actually opened it from.
//
// Lists link to their detail pages in a dozen different ways (queue-shell
// column renders, expanded panels, hand-rolled tables), so there is no single
// place that knows "the rows this person saw". Instead, when a link to a
// detail page is clicked, RecordListCapture (components/nav/breadcrumbs)
// collects every link on the page that leads to the SAME kind of detail page,
// in on-screen order, and stores that as the list context for this tab. The
// detail page's pager (RecordPager) reads it back.
//
// This module is the pure half: pattern matching, building the context, and
// finding the current record's position. Storage and DOM live in the
// components.

import { routePatternFor } from './breadcrumbs/build-trail'

export const RECORD_LIST_STORAGE_KEY = 'ew:record-list:v1'

/** A context older than this is ignored — the list has likely changed. */
export const RECORD_LIST_TTL_MS = 60 * 60 * 1000

/** Enough for any page of results; keeps the stored JSON small. */
export const RECORD_LIST_MAX_ITEMS = 500

export type RecordListContext = {
  /** Route pattern of the detail pages, e.g. …/guard-movement/[id]. */
  pattern: string
  /** Detail paths in on-screen order, unique. */
  paths: string[]
  /** Where the list lives, with its query string (filters, tab, page). */
  sourceHref: string
  savedAt: number
}

/**
 * The detail-page pattern `pathname` renders, or null when it is not a detail
 * page (its last URL segment isn't a [param]) — only those get a pager.
 */
export function detailPatternFor(pathname: string, routes?: readonly string[]): string | null {
  const match = routePatternFor(stripTrailingSlash(pathname), routes)
  return match?.endsDynamic ? match.pattern : null
}

export type ClickDecision =
  | { action: 'set'; ctx: RecordListContext }
  /** Not a detail link, or moving between records (the pager's own links). */
  | { action: 'keep' }
  /** A record opened some other way — the old list no longer applies. */
  | { action: 'clear' }

/**
 * What a click on `clickedPath` means for the stored list, given every
 * same-origin link path on the page in DOM order.
 */
export function recordListClick(input: {
  clickedPath: string
  pagePaths: readonly string[]
  sourcePathname: string
  sourceSearch: string
  now: number
  routes?: readonly string[]
}): ClickDecision {
  const clicked = stripTrailingSlash(input.clickedPath)
  const pattern = detailPatternFor(clicked, input.routes)
  if (!pattern) return { action: 'keep' }
  // From one record to another of the same kind (prev/next, a related
  // record): the list the user is walking still applies.
  if (detailPatternFor(input.sourcePathname, input.routes) === pattern) return { action: 'keep' }

  const seen = new Set<string>()
  const paths: string[] = []
  for (const raw of input.pagePaths) {
    const p = stripTrailingSlash(raw)
    if (seen.has(p)) continue
    if (detailPatternFor(p, input.routes) !== pattern) continue
    seen.add(p)
    paths.push(p)
  }
  // One record on the page is a link, not a list.
  if (paths.length < 2 || !seen.has(clicked)) return { action: 'clear' }

  // Keep a window around the clicked row if the list is huge.
  let windowed = paths
  if (paths.length > RECORD_LIST_MAX_ITEMS) {
    const at = paths.indexOf(clicked)
    const start = Math.max(0, Math.min(at - RECORD_LIST_MAX_ITEMS / 2, paths.length - RECORD_LIST_MAX_ITEMS))
    windowed = paths.slice(start, start + RECORD_LIST_MAX_ITEMS)
  }

  return {
    action: 'set',
    ctx: {
      pattern,
      paths: windowed,
      sourceHref: input.sourcePathname + input.sourceSearch,
      savedAt: input.now,
    },
  }
}

export type PagerPosition = {
  index: number
  total: number
  prevHref: string | null
  nextHref: string | null
  sourceHref: string
}

/** Where `pathname` sits in the stored list, or null if it isn't in it. */
export function pagerPosition(
  ctx: RecordListContext | null | undefined,
  pathname: string,
  now: number,
): PagerPosition | null {
  if (!isRecordListContext(ctx)) return null
  if (now - ctx.savedAt > RECORD_LIST_TTL_MS || now < ctx.savedAt) return null
  const index = ctx.paths.indexOf(stripTrailingSlash(pathname))
  if (index === -1) return null
  return {
    index,
    total: ctx.paths.length,
    prevHref: index > 0 ? ctx.paths[index - 1] : null,
    nextHref: index < ctx.paths.length - 1 ? ctx.paths[index + 1] : null,
    sourceHref: ctx.sourceHref,
  }
}

/** Storage is user-controlled; never trust its shape. Every href it holds is
 *  rendered as a link, so each must be an in-app /dashboard path — a leading
 *  "/\\host" or "//host" would otherwise navigate off-site. */
export function isRecordListContext(v: unknown): v is RecordListContext {
  if (!v || typeof v !== 'object') return false
  const c = v as Record<string, unknown>
  return (
    typeof c.pattern === 'string' &&
    isDashboardHref(c.sourceHref) &&
    typeof c.savedAt === 'number' &&
    Array.isArray(c.paths) &&
    c.paths.every(isDashboardHref)
  )
}

function isDashboardHref(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    (v === '/dashboard' || v.startsWith('/dashboard/') || v.startsWith('/dashboard?')) &&
    !v.includes('\\')
  )
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}
