// lib/doc201/chase-downloads.ts
//
// The download links of the Overview / Missing per-detachment tables, as pure functions shared by the client components that build them and
// the routes that read them back, so a link and the route it opens can never disagree about `?types=`, `?paper=` or `?det=`.
//
//   per detachment   detachment/<id>/pdf | /xlsx            ?types= (+ ?paper=legal for the PDF)
//   selection / all  print-pack/pdf      | print-pack/xlsx  ?types= ?paper= (PDF) ?minGuards= ?det=<uuid>,<uuid>,...
//   compiled list    print-pack/pdf  and  hard-copies/pdf      ?layout=list&det=<ids>: ONE continuous table over the chosen stores,
//                    "Guard Name - Detachment" in the name cell, instead of the cover index + a page-run per store (the default). It needs a
//                    `?det=` selection (LIST_NEEDS_SELECTION_ERROR otherwise), and there is deliberately NO title param: the title is derived on
//                    the server from the chosen ids (lib/doc201/compiled-list-title.ts), never from URL text. An old link that still carries
//                    `?label=` keeps working; the param is ignored.
//
// `?det=` is an include-list of detachment ids: absent = every detachment (the pack's long-standing behaviour); present = ONLY those, and
// present-but-bad is a fixed 400 (a "selection" that silently widens to the whole organisation would print the wrong pack).
// Client-safe: no server imports.

import { withDocSelectionParam, type Doc201DocSelection } from './doc-selection'
import { DEFAULT_MIN_GUARDS } from './pdf/pack-scope'
import type { PaperSize } from './pdf/paper'
import { isUuid } from '@/lib/uuid'

export const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

/** Most detachments one `?det=` may name. The organisation has ~230 sites, so "select all" always fits; the cap exists so a hand-edited
 *  URL cannot ask the pack route for an absurd list (and so the value stays a short query string). */
export const MAX_PACK_DETACHMENTS = 300

export type DownloadKind = 'pdf' | 'xlsx'

/** `pages` = the pack's long-standing layout (cover index + a page-run per store); `list` = one compiled table over all chosen stores. PDF only. */
export type PackLayout = 'pages' | 'list'

/** Longest title line the compiled list prints (the derived title is cleaned and capped with cleanPackLabel). */
export const MAX_PACK_LABEL_LENGTH = 80

/** `?layout=` -> a layout. Anything but `list` degrades to the existing page-run layout rather than erroring (same stance as `?paper=`: a
 *  pack in the wrong layout is recoverable, a 4xx in a new tab is not). */
export function parseLayoutParam(raw: string | null | undefined): PackLayout {
  return raw?.trim().toLowerCase() === 'list' ? 'list' : 'pages'
}

/** A derived title (a group's / detachment's name) -> the plain-text title line: control characters dropped, whitespace collapsed, trimmed, capped at
 *  MAX_PACK_LABEL_LENGTH characters (by code point, so an emoji is never cut in half). Empty after cleaning -> null (the route prints a generic title). */
export function cleanPackLabel(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const t = raw.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!t) return null
  return Array.from(t).slice(0, MAX_PACK_LABEL_LENGTH).join('').trim() || null
}

/** The `?layout=list` tail shared by both PDF href builders; nothing for the default layout or for a workbook. Also nothing without a
 *  detachment selection: the routes refuse a list over "every detachment" (LIST_NEEDS_SELECTION_ERROR), so the builder never emits that link. */
function withLayout(href: string, kind: DownloadKind, opts: { layout?: PackLayout; detachmentIds?: readonly string[] | null }): string {
  if (kind !== 'pdf' || opts.layout !== 'list' || !opts.detachmentIds) return href
  return append(href, 'layout=list')
}

function append(href: string, param: string): string {
  return `${href}${href.includes('?') ? '&' : '?'}${param}`
}

/** One detachment's chase list. `paper` only applies to the PDF (the workbook has no paper size). */
export function detachmentChaseHref(
  detachmentId: string, kind: DownloadKind, opts: { selection?: Doc201DocSelection; paper?: PaperSize } = {},
): string {
  let href = `${EXPIRING_FILES_PATH}/detachment/${detachmentId}/${kind}`
  if (opts.selection) href = withDocSelectionParam(href, opts.selection)
  if (kind === 'pdf' && opts.paper === 'LEGAL') href = append(href, 'paper=legal')
  return href
}

/** The bulk pack (PDF or Excel). `detachmentIds` undefined/null = every detachment; an array = only those. `layout: 'list'` (PDF only) = one
 *  compiled table instead of a page-run per detachment (only with `detachmentIds`; the title is derived server-side). */
export function packHref(
  kind: DownloadKind,
  opts: {
    selection?: Doc201DocSelection; paper?: PaperSize; minGuards?: number; detachmentIds?: readonly string[] | null; layout?: PackLayout
    /** Another page's chase-pack route folder (it must serve `pdf` and `xlsx` under it); default = the Expiring files print pack. */
    basePath?: string
  } = {},
): string {
  let href = `${opts.basePath ?? `${EXPIRING_FILES_PATH}/print-pack`}/${kind}`
  if (opts.selection) href = withDocSelectionParam(href, opts.selection)
  if (kind === 'pdf' && opts.paper === 'LEGAL') href = append(href, 'paper=legal')
  if (opts.minGuards != null && opts.minGuards !== DEFAULT_MIN_GUARDS) href = append(href, `minGuards=${opts.minGuards}`)
  if (opts.detachmentIds) href = append(href, `det=${opts.detachmentIds.join(',')}`)
  return withLayout(href, kind, opts)
}

/** The Hard copies pack (the Overview "Hard copies outstanding" card's exporter). `detachmentIds` undefined/null = every site that owes
 *  something; an array = only those (one id = that site's own sheet). Same `?det=` / `?types=` / `?paper=` / `?layout=` rules as packHref. */
export function hardCopiesHref(
  kind: DownloadKind,
  opts: { selection?: Doc201DocSelection; paper?: PaperSize; detachmentIds?: readonly string[] | null; layout?: PackLayout } = {},
): string {
  let href = `${EXPIRING_FILES_PATH}/hard-copies/${kind}`
  if (opts.selection) href = withDocSelectionParam(href, opts.selection)
  if (kind === 'pdf' && opts.paper === 'LEGAL') href = append(href, 'paper=legal')
  if (opts.detachmentIds) href = append(href, `det=${opts.detachmentIds.join(',')}`)
  return withLayout(href, kind, opts)
}

export type DetParam = { ok: true; ids: string[] | null; includeNone?: true } | { ok: false }

/** The pack sentinel for "guards with no detachment" (Accessibility chase pack only). */
export const NONE_DETACHMENT_TOKEN = 'none'

/** `?det=` -> the validated, de-duplicated id list (first-seen order), `ids: null` when the param is absent. Anything that is not a plain
 *  comma list of UUIDs, an empty list, or more than MAX_PACK_DETACHMENTS distinct ids is `{ ok: false }` -> the route answers a fixed 400.
 *  The `none` token (`includeNone`) is accepted only with `allowNone` (Expiring files has no "no detachment" row, so it keeps refusing it) and
 *  counts toward the cap; `det=none` alone is `ids: []`. `includeNone` is present (true) only then, so every existing result keeps its shape. */
export function parseDetParam(raw: string | null | undefined, opts: { allowNone?: boolean } = {}): DetParam {
  if (raw == null) return { ok: true, ids: null }
  // 36 chars + a comma per id, with headroom for spaces: bounds the work before anything is split.
  if (raw.length > MAX_PACK_DETACHMENTS * 40) return { ok: false }
  const seen = new Set<string>()
  let includeNone = false
  for (const token of raw.split(',')) {
    const t = token.trim()
    if (!t) continue
    if (opts.allowNone && t.toLowerCase() === NONE_DETACHMENT_TOKEN) { includeNone = true; continue }
    if (!isUuid(t)) return { ok: false }
    seen.add(t.toLowerCase())
  }
  const total = seen.size + (includeNone ? 1 : 0)
  if (total === 0 || total > MAX_PACK_DETACHMENTS) return { ok: false }
  return includeNone ? { ok: true, ids: [...seen], includeNone: true } : { ok: true, ids: [...seen] }
}

/** The fixed body of the 400 both pack routes answer for a bad `?det=` (no echo of the input). */
export const DET_SELECTION_ERROR = 'Invalid detachment selection.'

/** The fixed body of the 400 both pack routes answer for `?layout=list` without a `?det=` selection: a compiled list over every detachment has
 *  no sensible title and is the heaviest render in the app, so it is refused rather than guessed. */
export const LIST_NEEDS_SELECTION_ERROR = 'The one-list PDF needs a detachment selection.'
