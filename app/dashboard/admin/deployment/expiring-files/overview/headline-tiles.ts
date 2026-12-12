// app/dashboard/admin/deployment/expiring-files/overview/headline-tiles.ts
//
// Pure view-models of the four headline tiles at the top of Overview ("check how many expired and follow up the expired"): the numbers, their
// units, the links and the "unavailable" mapping, with no React, server or clock imports. The streamed slots (OverviewSections) feed them the
// request-cached loaders' results; the tile component and the jump-nav counts render what they return, so a tile and its chip cannot disagree.
//
// Two rules hold for every tile:
//  - A failed or missing read is `value: null`, rendered as the fixed word "unavailable". It is NEVER 0 / "none": a read that failed says nothing
//    about the backlog, and "0 expired" would be the one wrong answer that looks like good news.
//  - The headline is company-wide (only the Monthly history table honours `?detachment=`), and every number counts DOCUMENTS except tile b, which
//    counts detachments.
import { addDaysPHT, formatShortDatePHT, monthBoundsPHT } from '@/lib/datetime/pht'
import type { Doc201BacklogTarget } from '@/lib/doc201/backlog-target'
import { packHref } from '@/lib/doc201/chase-downloads'
import type { ExpiredHistoryData } from '@/lib/doc201/expired-history'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import type { ExpiringStrip } from '@/lib/doc201/strip'
import { expiringLicenceHref, expiringRecordsHref, linkedKeys, overdueLicenceHref, overdueRecordsHref } from './due-by-month-links'
import type { HardCopyDetachmentRow } from './hard-copy-card'
import type { DropOnViewChange } from './KeepParamsLink'
import type { RankedByDetachment } from './queries'

const RECORDS = '/dashboard/admin/deployment/expiring-files'

/** The fixed text a tile (or a jump-nav chip) shows when its read failed. Never a number. */
export const HEADLINE_UNAVAILABLE = 'unavailable'

/** How a figure's change reads: more expired documents is worse (red), fewer is better (green). */
export type HeadlineTone = 'worse' | 'better' | 'neutral'

export interface HeadlineTileModel {
  /** Stable key (test ids, React keys). */
  id: 'expired' | 'detachments' | 'expiring' | 'hard-copies'
  label: string
  /** Where the whole tile goes. */
  href: string
  /** The big figure, already formatted; null = unavailable. */
  value: string | null
  /** What the figure counts ("documents" / "detachments"). */
  unit: string
  /** One secondary line under the figure (change, worst site, past-due count); null = none. Never set while unavailable. */
  detail: string | null
  detailTone: HeadlineTone
  /** A second, smaller line (the backlog target). Only present when there is something to say. */
  note: string | null
  /** Says when the list the tile opens is SHORTER than the figure ("opens 4,100 (documents only)": the security licence is counted from the
   *  employee record and has no records list, as in the Renewals due by month calendar). Null = the list is exactly the figure. */
  linkNote: string | null
  /** The licence part of the figure as its own link to the Licences list ("Licence: 3 →"), beside the tile link (a link cannot sit inside one).
   *  Set exactly when linkNote is: the same licence count that explains the gap opens the list that holds it. Plain data (href + strings). */
  licenceLink: { href: string; label: string; ariaLabel: string } | null
  /** True = the tile's href is applied ON TOP of the page's current URL params (a same-page switch of a card that keeps its own state), instead of
   *  replacing the URL: the detachment scope, selections and the card's paging all stay. */
  keepParams: boolean
  /** With keepParams: current params the link drops when it changes the card's view (the replaced view's own page / filters), so a new tab gets
   *  the URL a click ends on; already on that view, nothing is dropped. */
  dropParams?: DropOnViewChange
  /** The "Print pack" action of the detachments tile: the all-detachments chase pack. Only when there is a backlog to chase. */
  pack: { label: string; href: string } | null
}

const fmt = (n: number): string => n.toLocaleString('en-PH')

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Dec 2026" from "2026-12" — a fixed table, so server and client can never disagree (no runtime-zone formatting). */
export const monthYearLabel = (month: string): string => `${MONTH_ABBR[Number(month.slice(5, 7)) - 1] ?? month} ${month.slice(0, 4)}`

/** The last day of a 'YYYY-MM' month as a PHT date key ('2026-10' -> '2026-10-31'). */
export const monthEndOf = (month: string): string => addDaysPHT(monthBoundsPHT(month).to, -1)

/** "+12", "−5" (a real minus, as the movement summary writes it), "0". */
const signed = (n: number): string => (n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(Math.abs(n))}` : '0')

const unavailable = (m: Omit<HeadlineTileModel, 'value' | 'detail' | 'detailTone' | 'note' | 'linkNote' | 'licenceLink' | 'keepParams' | 'pack'>): HeadlineTileModel => ({
  ...m, value: null, detail: null, detailTone: 'neutral', note: null, linkNote: null, licenceLink: null, keepParams: false, pack: null,
})

/** "opens 4,100 (documents only)" when the figure counts licences the records list cannot show, else null (the calendar's wording, DueByMonthSection). */
const documentsOnlyNote = (total: number, licences: number): string | null => (licences > 0 ? `opens ${fmt(total - licences)} (documents only)` : null)

/** The "Licence: N →" link of a tile whose figure includes N licences (null at 0). `what` finishes the aria-label ("with an expired licence" / "due within 30 days"). */
const licenceLinkOf = (href: string, licences: number, what: string): HeadlineTileModel['licenceLink'] =>
  licences > 0
    ? { href, label: `Licence: ${fmt(licences)} →`, ariaLabel: `Licence: ${fmt(licences)} guard${licences === 1 ? '' : 's'} ${what}, open the Licences list` }
    : null

/** Tile a's destination: the records the figure counts. The history's current month is "expired before today, no renewal in review, the record
 *  documents + the licence", so the link is the calendar's Overdue link (pending=0, docs = every record document) and the licence is the note. */
const EXPIRED_RECORDS_HREF = overdueRecordsHref(linkedKeys('all')) ?? '?tab=records&window=expired'

// ------------------------------------------------------------------------------------------------------------- a. expired now

/** Tile a. The company-wide expired backlog as of today (the current month's Total of the monthly history) and its change against the previous
 *  month-end ("+12 since Oct 31"). With no previous month on the axis there is no change figure, only the number. The backlog target shows ONLY
 *  when one is set (the owner's company-wide goal; a scoped history never feeds this tile). */
/** `ranked` (the By detachment read, already loaded for tile b) adds how many guards hold the expired documents: the sum of each row's
 *  guardsAffected, Unassigned included (a guard has one detachment, so no guard is counted twice). A failed or missing read drops the count. */
export function expiredTile(history: ExpiredHistoryData | null, target: Doc201BacklogTarget | null, ranked: RankedByDetachment | null = null): HeadlineTileModel {
  const guards = ranked?.ok ? ranked.rows.reduce((sum, r) => sum + r.guardsAffected, 0) : null
  const unit = guards == null ? 'documents' : `documents · ${fmt(guards)} guard${guards === 1 ? '' : 's'}`
  const base = { id: 'expired', label: 'Expired documents now', href: EXPIRED_RECORDS_HREF, unit } as const
  const n = history?.months.length ?? 0
  const now = history && n > 0 ? history.totals[n - 1] : undefined
  if (!history || now == null || !Number.isFinite(now)) return unavailable(base)
  const licences = history.rows.find((r) => r.docKey === DOC201_LESC_KEY)?.counts[n - 1] ?? 0

  const before = n >= 2 ? history.totals[n - 2] : undefined
  const delta = before != null && Number.isFinite(before) ? now - before : null
  const since = n >= 2 ? formatShortDatePHT(monthEndOf(history.months[n - 2])) : null
  return {
    ...base,
    value: fmt(now),
    detail: delta == null || since == null ? null : delta === 0 ? `No change since ${since}` : `${signed(delta)} since ${since}`,
    detailTone: delta == null || delta === 0 ? 'neutral' : delta > 0 ? 'worse' : 'better',
    note: target ? `Target ${fmt(target.value)} by ${monthYearLabel(target.month)}` : null,
    linkNote: documentsOnlyNote(now, licences),
    // The history's current-month licence arm = expired before today, renewals in review left out: the calendar's Overdue licence list.
    licenceLink: licenceLinkOf(overdueLicenceHref(), licences, 'with an expired licence'),
    keepParams: false,
    pack: null,
  }
}

// ---------------------------------------------------------------------------------------------------- b. detachments with expired

/** Tile b. How many detachments have at least one expired document, and the worst one (most expired documents; the RPC's order breaks a tie).
 *  The RPC's "Unassigned" row (guards with no detachment, `detachmentId` null) is not a detachment: it is neither counted nor named the worst site.
 *  The pack still covers it, so the offer stays whenever ANY row has expired documents.
 *  `{ ok: false }` (or a read that threw, passed as null) is "unavailable" — never "0 detachments". */
export function detachmentsTile(ranked: RankedByDetachment | null): HeadlineTileModel {
  const base = { id: 'detachments', label: 'Detachments with expired', href: '#by-detachment', unit: 'detachments' } as const
  if (!ranked || !ranked.ok) return unavailable(base)
  const withExpired = ranked.rows.filter((r) => r.expiredDocs > 0)
  const sites = withExpired.filter((r) => r.detachmentId != null)
  let worst = sites[0] ?? null
  for (const r of sites) if (worst && r.expiredDocs > worst.expiredDocs) worst = r
  return {
    ...base,
    value: fmt(sites.length),
    detail: worst ? `Worst: ${worst.detachmentName} (${fmt(worst.expiredDocs)} documents)` : null,
    detailTone: 'neutral',
    note: null,
    linkNote: null,
    licenceLink: null,
    keepParams: false,
    pack: withExpired.length > 0 ? { label: 'Print pack', href: packHref('pdf') } : null,
  }
}

// ------------------------------------------------------------------------------------------------------------ c. expiring in 30 days

/** Tile c. Documents due within the next 30 days (the Expiring soon strip's ≤30d chip: same object, same number). The strip counts licences from
 *  the employee record too, which the records list cannot show, so the tile says how many records it opens when that differs. */
export function expiringTile(strip: ExpiringStrip | null): HeadlineTileModel {
  // The strip's own ≤30d chip link (one helper): the record documents only, so the list holds exactly the "opens N" records.
  const base = { id: 'expiring', label: 'Expiring in 30 days', href: expiringRecordsHref(30), unit: 'documents' } as const
  const total = strip?.[30]?.total
  if (total == null || !Number.isFinite(total)) return unavailable(base)
  const licences = strip?.[30]?.byType[DOC201_LESC_KEY] ?? 0
  return { ...base, value: fmt(total), detail: null, detailTone: 'neutral', note: null, linkNote: documentsOnlyNote(total, licences),
    // The strip's licence read: today..today + 30 inclusive, renewals in review kept = the list's window=30 with pending=1.
    licenceLink: licenceLinkOf(expiringLicenceHref(30), licences, 'due within 30 days'), keepParams: false, pack: null }
}

// ----------------------------------------------------------------------------------------------------------------- d. hard copies

/** The Overview Hard copies card with its "Past due date" view open (that card's own `copyview` param). Applied ON TOP of the current URL on a
 *  same-page click (keepParams), so scope / selection / paging survive and the mounted card switches in place; absolute for a new tab. */
export const HARD_COPIES_PAST_DUE_HREF = `${RECORDS}?tab=overview&copyview=overdue#hard-copies`

/** The params the Hard copies card itself resets or clears when its view changes (HardCopiesSection syncUrl: page back to 1, the Outstanding
 *  view's filter / detachment / sort removed), dropped by the tile link so its URL matches where a plain click ends. */
export const HARD_COPY_VIEW_SCOPED_PARAMS: DropOnViewChange = { whenChanged: 'copyview', params: ['copypage', 'copyfilter', 'copydet', 'copyosort'] }

/** Tile d. Documents on file whose paper original HR does not hold yet, and how many are past the date the guard was asked to bring them
 *  ("Past due date": the owner's wording, never "promise").
 *  The tile opens the Past due date list, so `pastDue` is THAT list's own row count (the count RPC of the same filter, both lanes), not the card's
 *  current-lane overdue column: a pending renewal with an overdue paper promise is in the list and must be in the number. Null `card` = the card's
 *  read failed (tile unavailable); null `pastDue` = the count read failed (the line says "unavailable", never 0). */
export function hardCopiesTile(card: readonly HardCopyDetachmentRow[] | null, pastDue: number | null): HeadlineTileModel {
  const base = { id: 'hard-copies', label: 'Hard copies owed', href: HARD_COPIES_PAST_DUE_HREF, unit: 'documents' } as const
  if (!card) return { ...unavailable(base), keepParams: true, dropParams: HARD_COPY_VIEW_SCOPED_PARAMS }
  const owed = card.reduce((s, d) => s + d.hardMissing, 0)
  const known = pastDue != null && Number.isFinite(pastDue)
  return {
    ...base,
    value: fmt(owed),
    detail: known ? `${fmt(pastDue)} past due date` : `Past due date: ${HEADLINE_UNAVAILABLE}`,
    detailTone: known && pastDue > 0 ? 'worse' : 'neutral',
    note: null,
    linkNote: null,
    licenceLink: null,
    keepParams: true,
    dropParams: HARD_COPY_VIEW_SCOPED_PARAMS,
    pack: null,
  }
}

// ------------------------------------------------------------------------------------------------------------------ jump-nav counts

/** The count on a jump-nav chip: the tile's own figure, or null (no badge at all) when the read failed. Never "0" for a failure. */
export const navCount = (tile: HeadlineTileModel): string | null => tile.value
