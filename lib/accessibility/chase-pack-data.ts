// What the Accessibility chase-pack routes share: the `?det=` / `?layout=` / `?paper=` parse and the pack's data, built from the SAME chase guards
// the on-screen table counts, so the PDF, the Excel and the table cannot disagree. Pure: no server imports.

import {
  DET_SELECTION_ERROR, LIST_NEEDS_SELECTION_ERROR, parseDetParam, parseLayoutParam,
  type PackLayout,
} from '@/lib/doc201/chase-downloads'
import { parsePaperParam, type PaperSize } from '@/lib/doc201/pdf/paper'
import { formatTimestampDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { noAccountReasonText, NO_DETACHMENT_KEY, type ChaseBucket, type ChaseGuard } from './chase'
import { cycleEndsAt, neverSubmittedHint } from './overdue'
import type { SignInState } from './loader'
import type { AccessibilityChasePdfData } from './pdf/AccessibilityChasePdf'

export type ChasePackParams =
  | { ok: true; keys: string[] | null; layout: PackLayout; paper: PaperSize }
  | { ok: false; error: string }

/** Parse the pack's query string. `det` = detachment ids and/or `none`; absent = every detachment. A bad `det`, or the one-list layout without a
 *  selection, is a fixed 400 text (never an echo of the input). The keys keep the link's order (the order staff ticked or sorted them in, #2585),
 *  `none` included, duplicates dropped. */
export function parseChasePackParams(sp: URLSearchParams): ChasePackParams {
  const det = parseDetParam(sp.get('det'), { allowNone: true })
  if (!det.ok) return { ok: false, error: DET_SELECTION_ERROR }
  // parseDetParam has checked every token (an id or `none`), so the link's tokens in order are exactly its ids plus `none`
  const keys = det.ids === null ? null
    : [...new Set((sp.get('det') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))]
  const layout = parseLayoutParam(sp.get('layout'))
  if (layout === 'list' && keys === null) return { ok: false, error: LIST_NEEDS_SELECTION_ERROR }
  return { ok: true, keys, layout, paper: parsePaperParam(sp.get('paper')) }
}

const BUCKET_ORDER: Record<ChaseBucket, number> = { no_account: 0, never: 1, expired: 2 }
export const BUCKET_LABEL: Record<ChaseBucket, string> = { no_account: 'No account', never: 'Never submitted', expired: 'Expired' }

const NONE_TEXT = '—'

/** The pack's short Reason (the dates now have their own columns). A Never submitted guard's reason is WHY (the By guard list's hint); a guard
 *  with no sign-in state handed in reads "Sign-in unknown", never "hasn't logged in". */
function packReason(g: ChaseGuard, signIns: Map<string, SignInState> | undefined): string {
  if (g.bucket === 'no_account') return noAccountReasonText(g.reason)
  if (g.bucket === 'expired') return 'Expired'
  return neverSubmittedHint(signIns?.get(g.employeeId) ?? { lastSignInAt: null, lastSeenAt: null, lastSignInUnknown: true })
}

/** Last confirmed / Expired cells of one guard. Only an expired guard has an Expired date: the day its 15-day cycle ran out
 *  (cycleEndsAt, the same rule isOverdue / daysOverdue use) plus how long ago that was (g.daysOverdue, which is at least 1, so a
 *  cycle that ran out earlier TODAY prints "today" instead of "1 day ago" beside today's date). */
function packDates(g: ChaseGuard, today: string): { lastConfirmed: string; expiredOn: string; expiredAgo: string } {
  const fmt = (iso: string) => formatTimestampDatePHT(iso, { month: 'short' })
  const lastConfirmed = g.lastConfirmedAt ? fmt(g.lastConfirmedAt) : NONE_TEXT
  const ends = g.bucket === 'expired' ? cycleEndsAt(g.lastConfirmedAt) : null
  if (!ends || g.daysOverdue == null) return { lastConfirmed, expiredOn: NONE_TEXT, expiredAgo: '' }
  const expiredAgo = phtDateOf(ends) === today ? 'today' : `${g.daysOverdue} day${g.daysOverdue === 1 ? '' : 's'} ago`
  return { lastConfirmed, expiredOn: fmt(ends), expiredAgo }
}

/** The pack's detachments in the order of `opts.order` (the link's keys, #2585), else the table's rank order, each with its guards (No account,
 *  then Never submitted, then Expired; name within), and detachments with nothing to chase dropped. */
export function buildChasePackData(
  chase: { guards: ChaseGuard[]; rows: Array<{ key: string; detachmentName: string; noAccount: number; never: number; expired: number }> },
  opts: { generatedOn: string; today: string; paper: PaperSize; signIns?: Map<string, SignInState>; order?: readonly string[] | null },
): AccessibilityChasePdfData {
  const rank = opts.order ? new Map(opts.order.map((k, i) => [k, i])) : null
  const rows = rank
    ? [...chase.rows].sort((a, b) => (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER))
    : chase.rows
  const byKey = new Map<string, ChaseGuard[]>()
  for (const g of chase.guards) {
    const key = g.detachmentId ?? NO_DETACHMENT_KEY
    const list = byKey.get(key)
    if (list) list.push(g)
    else byKey.set(key, [g])
  }
  const detachments = rows.flatMap((r) => {
    const guards = [...(byKey.get(r.key) ?? [])].sort((a, b) =>
      BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket]
      || (a.guardName ?? '').toLowerCase().localeCompare((b.guardName ?? '').toLowerCase()))
    if (guards.length === 0) return []
    return [{
      name: r.detachmentName,
      counts: { noAccount: r.noAccount, never: r.never, expired: r.expired },
      guards: guards.map((g) => ({
        name: g.guardName ?? '',
        code: g.guardCode ?? '',
        reason: packReason(g, opts.signIns),
        status: BUCKET_LABEL[g.bucket],
        ...packDates(g, opts.today),
      })),
    }]
  })
  return { generatedOn: opts.generatedOn, paper: opts.paper, detachments }
}

/** Filename stem of both formats: `accessibility-chase-pack[-sel<N>][-legal][-list]-<date>` (the PDF adds `.pdf`, the workbook `.xlsx`). */
export function chasePackFilename(
  p: { keys: string[] | null; layout: PackLayout; paper: PaperSize }, today: string, kind: 'pdf' | 'xlsx',
): string {
  const sel = p.keys ? `-sel${p.keys.length}` : ''
  const legal = kind === 'pdf' && p.paper === 'LEGAL' ? '-legal' : ''
  const list = kind === 'pdf' && p.layout === 'list' ? '-list' : ''
  return `accessibility-chase-pack${sel}${legal}${list}-${today}.${kind}`
}
