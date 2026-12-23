'use client'

// Admin renewal-verification queue: pending table (oldest first by default,
// sortable, client-paginated — the queue is small enough to load whole),
// inline scan preview (signed URL — img for images, iframe for PDF),
// one-click approve / reject-with-reason, bulk approve, and a server-sorted +
// server-paginated decided history. Desktop tables + md:hidden mobile cards
// (the GuardDocGrid dual-layout pattern); touch targets ≥44px on mobile.

import { useRef, useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useUrlParams } from '@/lib/use-url-params'
import DocSelectControl from '@/components/doc201/DocSelectControl'
import { DocFilterChips } from '@/components/doc201/DocFilterChips'
import { DOC201_TYPEVIEW_STORAGE_KEY, filterViewForSelection, filterViewSelection, storedViewForSelection } from '@/lib/doc201/doc-filter-views'
import { parseDocSelection, sameDocSelection, serializeDocSelection, type Doc201DocSelection } from '@/lib/doc201/doc-selection'
import { RENEWAL_SA_OVER_CAP_NOTICE } from './filter-resolve'
import Link from 'next/link'
import { MoreHorizontal } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { getDocumentSignedUrl } from '@/lib/employees/documents'
import { approveRenewal, rejectRenewal, bulkApproveRenewals, reopenRenewal } from './actions'
import { loadRenewalAddressDetail, decideRenewalAddress } from './address-actions'
import RenewalAddressFields, {
  addressDecisionReady, addressFormFromDetail, EMPTY_ADDRESS_VALUE, type AddressReviewState,
} from './RenewalAddressFields'
import {
  ADDRESS_BULK_CHECK_LABEL, ADDRESS_CHANGED, approverCheckLabel, isAddressDocType, selectionKey,
  type AddressDecisionInput, type AddressOutcome, type ApproverCheckInput,
} from '@/lib/doc201/renewal-address'
import type { ManagedOption } from '@/lib/option-lists/types'
import type { RenewalQueueRow } from './queries'
import { fmtDate } from './format'
import { applyFilterOverrides } from '../filter-params'
import RenewalCorrectionFields from './RenewalCorrectionFields'
import { RENEWAL_AGING_THRESHOLD_DAYS } from '@/lib/doc201/renewal'
import { SortButton } from '@/components/tables/SortableTh'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import MobileSortControl from '@/components/admin/queue-page/MobileSortControl'
import type { ColumnDef as QueueColumnDef } from '@/components/admin/queue-page/types'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { MetricHint } from '@/components/ui/MetricHint'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'
import type { SortState } from '@/lib/queue-page/sort'
import { TAP_MD, TAP_ICON_MD, TAP_ICON_ALWAYS, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import SubmissionPromiseLine from '@/components/doc201/SubmissionPromiseLine'
import ScanPreviewDialog, { isPdfMime } from '@/components/doc201/ScanPreviewDialog'

// `nowMs` is server-computed (Date.now()) and threaded down — reading the
// device clock here during render could disagree with the SSR pass and fail
// hydration (#418).
function ageDays(iso: string, nowMs: number): number {
  return Math.floor((nowMs - new Date(iso).getTime()) / 86_400_000)
}

// Server actions here are wrapped in withRateLimit, which — unlike the
// portal's submitDoc201Renewal (which unwraps to a plain `{ error: string }`)
// — can also resolve to the raw rateLimitError shape:
// `{ error: 'rate_limit_exceeded', message, retryAfter }`. Prefer the human
// `message` when present so a rate-limited click doesn't surface the literal
// error code to the admin.
function errMessage(res: { error: string; message?: string }): string {
  return res.message ?? res.error
}

// Presets are what admins overwhelmingly click, and for self-submitted rows
// the GUARD reads the text verbatim — so each preset is a full sentence in
// the guard's voice (what's wrong + what to do), behind a short pill label.
// Still editable in the textarea after clicking.
const REJECT_PRESETS: { label: string; text: string; /** See DATE_ONLY_PRESET. */ dateOnly?: true }[] = [
  { label: 'Blurry / unreadable', text: 'The photo is blurry or unreadable — please take a clearer photo in good light and resubmit.' },
  { label: 'Wrong document', text: 'The file you sent is not this document — please check it and resubmit the correct one.' },
  { label: 'Date mismatch', text: 'The expiry date you typed does not match the date on the document — please check the document and resubmit.', dateOnly: true },
]

/**
 * "Date mismatch" means the DOCUMENT is fine and only the typed date is wrong
 * — which is now fixable in place instead of bounced back. This was by far the
 * most-used reason before Edit existed (30 of 33 rejections in the first three
 * days, and 27 of those 30 guards never resubmitted — i.e. 27 valid documents
 * went unrenewed because of a typo), so the dialog nudges toward Edit rather
 * than silently letting the old habit continue. It is a nudge, never a block:
 * a genuinely unreadable date is still a legitimate rejection.
 */
const DATE_ONLY_PRESET = REJECT_PRESETS.find((p) => p.dateOnly)!

const OUTCOME_CHIPS: Record<string, { label: string; tone: 'success' | 'danger' | 'neutral' | 'info' }> = {
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
  confirmed_by_import: { label: 'Confirmed by import', tone: 'info' },
}

function OutcomeChip({ status }: { status: string }) {
  const chip = OUTCOME_CHIPS[status] ?? { label: status, tone: 'neutral' as const }
  return <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
}

/** The pressed-pill group look (the Tabs look of ExpiredHistoryTable): the group box and one pill, pressed or not (the button adds its own TAP_MD). */
const PILL_GROUP = 'flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground'
const pillClass = (pressed: boolean) => cn(
  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
  pressed ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
)

/** The guard's name as a link to the profile; the table cell also shows the code under it (the phone card shows it on its own line). */
function GuardCell({ row, withCode = true }: { row: RenewalQueueRow; withCode?: boolean }) {
  return (
    <span className="flex flex-col leading-tight min-w-0">
      <Link href={`/dashboard/admin/human-resources/employees/${row.employeeId}`} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium text-link hover:underline')}>
        {row.guardName}
      </Link>
      {withCode && row.guardCode && <span className="break-words font-mono text-xs text-muted-foreground">{row.guardCode}</span>}
    </span>
  )
}

function SelfSubmittedChip() {
  return <StatusChip tone="info">Self-submitted</StatusChip>
}

function PromiseLine({ row, today, canEdit }: { row: RenewalQueueRow; today: string; canEdit: boolean }) {
  return (
    <SubmissionPromiseLine
      today={today} canEdit={canEdit}
      info={{
        submissionId: row.id, guardName: row.guardName, docLabel: row.docLabel, promisedBy: row.hardCopyPromisedBy,
        kind: row.hardCopyPromiseKind, collectedOn: row.hardCopyCollectedOn, promiserRole: row.hardCopyPromiserRole,
      }}
    />
  )
}

function AgeLine({ iso, nowMs }: { iso: string; nowMs: number }) {
  const age = ageDays(iso, nowMs)
  return (
    <span className={cn('text-xs', age > RENEWAL_AGING_THRESHOLD_DAYS ? 'font-medium text-warning-fg' : 'text-muted-foreground')}>
      waiting {age === 0 ? '<1' : age}d
    </span>
  )
}

/**
 * Flags a proposed expiry that doesn't look like a real renewal, so the
 * reviewer sees it beside the date instead of having to do the arithmetic.
 *
 * Both flags are computed server-side (see queries.ts) and are DISTINCT
 * questions, so both can show at once:
 *   • `dateWarning` — was this plausible WHEN FILED? The same rule the submit
 *     dialog already warns on, anchored at the submission date. The 2026-08-18
 *     audit found every bad submission proposed the day after filing (the date
 *     input's own `min`), and 9 of the 51 then-pending would trip this.
 *   • `lapsedBeforeReview` — has the proposed date passed WHILE IT QUEUED?
 *     Approving one writes a record that is expired on arrival.
 *
 * Advisory only — nothing here blocks approving. A genuinely short-dated
 * document (a re-issued clearance about to lapse again) is legitimate, and the
 * reviewer holds the scan.
 */
function LapsedChip() {
  return (
    <span title="The proposed expiry has already passed. Approving this writes a record that is expired immediately, so the guard stays on every chase list.">
      <StatusChip tone="danger">Already expired</StatusChip>
    </span>
  )
}

/** A claim whose approval never finished (#2745): nothing was applied, and Approve / Reject take the row over. */
function StuckChip() {
  return (
    <span title="An earlier approval of this renewal started but never finished, so nothing was applied. Approve it again to finish, or reject it.">
      <StatusChip tone="danger" icon="attention">Stuck — approve again or reject</StatusChip>
    </span>
  )
}

function DateWarningChip({ warning }: { warning: NonNullable<RenewalQueueRow['dateWarning']> }) {
  return (
    <span title={warning.message}>
      <StatusChip tone="warning" icon="attention">{warning.kind === 'not_later' ? 'Not an extension' : 'Very short validity'}</StatusChip>
    </span>
  )
}

function DateFlags({ row }: { row: RenewalQueueRow }) {
  if (!row.dateWarning && !row.lapsedBeforeReview && !row.stuckClaim) return null
  return (
    <div className="mt-1 flex flex-col items-start gap-1">
      {row.stuckClaim && <StuckChip />}
      {row.lapsedBeforeReview && <LapsedChip />}
      {row.dateWarning && <DateWarningChip warning={row.dateWarning} />}
    </div>
  )
}

/** The phone card's chips for one row, most severe first. The front shows the first two (the design system's limit); the rest go to Details. */
function rowChips(row: RenewalQueueRow): React.ReactNode[] {
  const chips: React.ReactNode[] = []
  if (row.stuckClaim) chips.push(<StuckChip key="stuck" />)
  if (row.lapsedBeforeReview) chips.push(<LapsedChip key="lapsed" />)
  if (row.dateWarning) chips.push(<DateWarningChip key="warning" warning={row.dateWarning} />)
  if (row.address?.check === 'different' && row.status === 'pending') chips.push(<StatusChip key="address" tone="warning" icon="attention">New address proposed</StatusChip>)
  if (row.selfSubmitted) chips.push(<SelfSubmittedChip key="self" />)
  return chips
}

// The admin typed a different expiry than the submitter proposed.
const wasCorrected = (row: RenewalQueueRow) => !!row.approvedExpiry && row.approvedExpiry !== row.proposedExpiry
function CorrectedChip({ row }: { row: RenewalQueueRow }) {
  const recorded = row.approvedExpiry ?? row.proposedExpiry
  return (
    <span title={`The submitter proposed ${fmtDate(row.proposedExpiry)}; the admin recorded ${fmtDate(recorded)}.`}>
      <StatusChip tone="warning" icon="attention">Corrected</StatusChip>
    </span>
  )
}
/**
 * The `old → new` pair on a DECIDED row.
 *
 * For an approval the "new" value is `approvedExpiry` — the date actually
 * written to the record — NOT `proposedExpiry`, which is only what the
 * submitter typed. Rendering the proposed date here made a corrected approval
 * report the wrong date on the one surface meant to answer "what did we
 * record?", so a correction was invisible after the fact.
 *
 * When the two differ, the submitted value is kept visible (struck through)
 * behind a "Corrected" badge, so the history shows both the claim and the
 * decision rather than quietly replacing one with the other.
 */
// `chip` false on the phone card: its Corrected chip is in the ordered chip list (the front keeps two) and the fact line keeps the dates only.
function DecidedExpiry({ row, chip = true }: { row: RenewalQueueRow; chip?: boolean }) {
  const recorded = row.approvedExpiry ?? row.proposedExpiry
  const corrected = wasCorrected(row)
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="tabular-nums">{fmtDate(row.oldExpiry)} → {fmtDate(recorded)}</span>
      {corrected && (
        <>
          <span className="tabular-nums text-muted-foreground line-through">{fmtDate(row.proposedExpiry)}</span>
          {chip && <CorrectedChip row={row} />}
        </>
      )}
    </span>
  )
}

// Scan column: "View" opens the inline preview dialog; "Download" mints a download-flavored signed URL (Content-Disposition: attachment, set
// server-side) and opens it — the browser saves the file instead of navigating. Shared by both tables; the phone card has them in "Action ···".
function ScanActions({
  row, onView, onDownload, busy,
}: {
  row: RenewalQueueRow
  onView: (row: RenewalQueueRow) => void
  onDownload: (row: RenewalQueueRow) => void
  busy: { id: string; kind: 'view' | 'download' } | null
}) {
  const viewing = busy?.id === row.id && busy.kind === 'view'
  const downloading = busy?.id === row.id && busy.kind === 'download'
  return (
    // Stacked (View over Download): side by side they cost ~60px the pending table's action column needs at 1280.
    <div className="flex flex-col items-start">
      <button type="button" onClick={() => onView(row)} disabled={!!busy && busy.id === row.id}
        className={cn(TAP_MD, 'text-sm font-medium text-link hover:underline')}>
        {viewing ? 'Opening…' : 'View'}
      </button>
      <button type="button" onClick={() => onDownload(row)} disabled={!!busy && busy.id === row.id}
        className={cn(TAP_MD, 'text-sm font-medium text-link hover:underline')}>
        {downloading ? 'Preparing…' : 'Download'}
      </button>
    </div>
  )
}

// The address check as LABELS (never an address): on a pending row, whether the uploader said the document shows the address on file.
function AddressBadge({ row, notesOnly = false }: { row: RenewalQueueRow; /** The phone card shows the "New address proposed" chip on its top row, so its Details keep only the note lines. */ notesOnly?: boolean }) {
  const a = row.address
  if (!a || row.status !== 'pending') return null
  const note = a.check === 'same' || a.check === 'unavailable' || a.changedSinceUpload
  if (notesOnly && !note) return null
  return (
    <div className="mt-0.5 flex flex-col items-start gap-0.5">
      {!notesOnly && a.check === 'different' && <StatusChip tone="warning" icon="attention">New address proposed</StatusChip>}
      {a.check === 'same' && <span className="text-xs text-muted-foreground">Guard confirmed the address on file</span>}
      {a.check === 'unavailable' && <span className="text-xs text-danger-fg">Address check unavailable — try again in a minute</span>}
      {a.changedSinceUpload && <span className="text-xs text-warning-fg">Address on file changed since upload</span>}
    </div>
  )
}

// History: what became of the address question. Waiting rows carry the Decide button (editors only).
function AddressCell({ row, canEdit, onDecide, disabled }: { row: RenewalQueueRow; canEdit: boolean; onDecide: (row: RenewalQueueRow) => void; disabled: boolean }) {
  const a = row.address
  // The approver's own check comes first: a legacy or `same` row (no proposal) can still carry a correction waiting for Decide.
  const c = row.approverCheck
  if (c) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-muted-foreground">{approverCheckLabel(c.kind, row.decidedByName, formatPhtDateTime(c.checkedAt, 'medium'))}</span>
        {c.kind === 'corrected' && c.waiting && (
          <>
            <StatusChip tone="warning">Waiting</StatusChip>
            {canEdit && <Button size="xs" variant="outline" className={TAP_MD} disabled={disabled} onClick={() => onDecide(row)}>Decide</Button>}
          </>
        )}
        {c.kind === 'corrected' && c.decision === 'kept_old' && <span className="text-xs text-muted-foreground">· old address kept</span>}
      </span>
    )
  }
  if (!a) return <span className="text-muted-foreground">—</span>
  if (a.check === 'unavailable') return <span className="text-xs text-danger-fg">Unavailable</span>
  if (a.check === 'same') return <span className="text-xs text-muted-foreground">Confirmed same</span>
  if (a.decision === 'applied') return <StatusChip tone="success">Applied</StatusChip>
  if (a.decision === 'kept_old') return <span className="text-xs text-muted-foreground">Kept old</span>
  if (row.status === 'rejected' || row.status === 'withdrawn') return <span className="text-xs text-muted-foreground">Not applied</span>
  if (a.waiting) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <StatusChip tone="warning">Waiting</StatusChip>
        {canEdit && <Button size="xs" variant="outline" className={TAP_MD} disabled={disabled} onClick={() => onDecide(row)}>Decide</Button>}
      </span>
    )
  }
  return <span className="text-muted-foreground">—</span>
}

function addressNote(a: AddressOutcome | undefined): string {
  switch (a) {
    case 'applied': return ' The new address was saved.'
    case 'kept_old': return ' The old address was kept.'
    case 'changed': return ` ${ADDRESS_CHANGED} The renewal itself is approved; decide the address from History.`
    case 'city_not_listed': return ' The city is not in the managed list, so the address was not saved: decide it from History.'
    case 'already_decided': return ' The address had already been decided (by you or someone else), so this choice was not saved.'
    case 'not_decidable': return ' The address can no longer be decided (it was already handled or the renewal changed).'
    case 'waiting': return ' The address decision could not be saved: it is waiting in History, use Decide.'
    default: return ''
  }
}

/** A sortable header of either list's table: the shared sort button + aria-sort, and the same label for the phone card's Details. Sort is applied by the SERVER (`?psort=` / `?rsort=` key:dir): both lists are server-paginated, so a client sort would only reorder the current page. */
function sortCol(label: string, key: string, sort: SortState, onToggle: (k: string) => void, sortable = true) {
  // `sortable` false: the list is read in a fixed order (the addresses-to-check RPC takes no sort), so the header is a plain label.
  if (!sortable) return { label, cardLabel: label }
  const active = sort?.key === key
  return {
    label: <SortButton label={label} active={active} dir={active ? sort!.dir : null} onSort={() => onToggle(key)} />,
    thAriaSort: (active ? (sort!.dir === 'desc' ? 'descending' : 'ascending') : 'none') as 'ascending' | 'descending' | 'none',
    cardLabel: label,
  }
}

/** The phone's Sort select, on the same keys as the headers; only `id`, `label` and `sortable` are read. */
const sortOption = (key: string, label: string, kind: 'text' | 'date', dirLabels?: { asc: string; desc: string }): QueueColumnDef<unknown> =>
  ({ id: key, label, render: () => null, sortable: { key, kind, ...(dirLabels ? { dirLabels } : {}) } })
const PENDING_SORT_COLUMNS: QueueColumnDef<unknown>[] = [
  sortOption('guard', 'Guard', 'text'), sortOption('detachment', 'Detachment', 'text'), sortOption('document', 'Document', 'text'),
  sortOption('expiry', 'Expiry', 'date'), sortOption('submitted', 'Submitted', 'date', { asc: 'Oldest first', desc: 'Newest first' }),
]
const DECIDED_SORT_COLUMNS: QueueColumnDef<unknown>[] = [
  sortOption('guard', 'Guard', 'text'), sortOption('detachment', 'Detachment', 'text'), sortOption('document', 'Document', 'text'),
  sortOption('expiry', 'Expiry', 'date'), sortOption('outcome', 'Outcome', 'text'), sortOption('decided', 'Decided', 'date', { asc: 'Oldest first', desc: 'Newest first' }),
]

/** A row's tick: the 44-px box is the wrapping label, not the glyph. No aria-label when a visible label already names it. */
function Tick({ checked, onChange, label }: { checked: boolean; onChange: () => void; label?: string }) {
  return (
    <label className={cn(TAP_ICON_MD, 'inline-flex shrink-0 cursor-pointer items-center justify-center')}>
      {/* tap-ok: native checkbox; the wrapping <label> carries TAP_ICON_MD and forwards the tap */}
      <input type="checkbox" className="size-4" checked={checked} onChange={onChange} aria-label={label} />
    </label>
  )
}

export type RenewalFilterValues = {
  /** The document selection as the Overview's `?types=` string ('' = every document). */
  docTypes: string
  /** A document filter is in effect (a selection, or a legacy `?rdoc=` key the picker cannot draw). */
  docActive: boolean
  /** The label of a legacy `?rdoc=` document the picker cannot draw ('' = none): the lists are narrowed to it while the picker reads "All". */
  legacyDocLabel?: string
  detachmentId: string
  detachmentLabel: string
  /** The active `?rsagroup=` (a known key only; '' = none) and the SA groups on offer. */
  saGroup?: string
  saGroupOptions?: Array<{ key: string; label: string }>
  /** The SA read failed (the SA picker and filter are dropped) / the picked group is too big to filter. */
  saGroupsError?: boolean
  saGroupOverCap?: boolean
}

const DEFAULT_PENDING_PAGE_SIZE = 15
/** Shown instead of approving a waiting row whose revision the page could not read (the approval would skip the changed-since-opened check). */
const REVISION_UNREAD_TEXT = 'This renewal\'s version could not be read, so it was not approved. Refresh the page and try again.'

export default function RenewalsQueueClient({
  pending, pendingTotal, pendingLoadFailed = false, pendingPage = 0, pendingPageSize = DEFAULT_PENDING_PAGE_SIZE, pendingSort = null, pendingSizeInUrl = false, decidedSizeInUrl = false,
  decided, decidedTotal, decidedPage, decidedPageSize, decidedPageSizeOptions, decidedSort, canEdit, filterGuard, filterDetachment = false, filters, nowMs, today,
  waitingCount = null, waitingMode = false, historyLoadFailed = false, cityOptions = [], cityDegraded = false, canAddCity = false,
}: {
  /** The current server page of the pending queue. */
  pending: RenewalQueueRow[]
  /** Every pending renewal the filters match (the pager's total); omit when `pending` is the whole list. */
  pendingTotal?: number
  /** The waiting list could not be read: the section says so (with Retry) instead of printing an empty list. */
  pendingLoadFailed?: boolean
  /** 0-based page shown (the server clamps a stale one). */
  pendingPage?: number
  pendingPageSize?: number
  pendingSort?: SortState
  /** The URL carries an explicit page size (so the remembered one is not restored over it). */
  pendingSizeInUrl?: boolean
  decidedSizeInUrl?: boolean
  /** The tab's own Document / Detachment / SA group filter values; omit to hide the filter row. */
  filters?: RenewalFilterValues
  decided: RenewalQueueRow[]
  decidedTotal: number
  decidedPage: number
  decidedPageSize: number
  decidedPageSizeOptions: number[]
  decidedSort: SortState
  canEdit: boolean
  /** Addresses to check (editors only; null = unknown, the count is left out). */
  waitingCount?: number | null
  /** The history list is showing the addresses to check (`?raddr=waiting`). */
  waitingMode?: boolean
  /** The History list (or, in the waiting view, the addresses to check) could not be read: the section says so, with Retry, instead of printing an empty list. */
  historyLoadFailed?: boolean
  /** The managed city list for the address review's city picker (existing values only). */
  cityOptions?: ManagedOption[]
  cityDegraded?: boolean
  /** The approver may add a city to the managed list from the picker (an unlisted printed city). */
  canAddCity?: boolean
  /** Per-guard deep-link filter (?remp=) — chip + "Show all" render when set. */
  filterGuard?: { id: string; name: string } | null
  /** The cross-tab ?detachment= filter is active: it narrows the waiting list, so an empty list is a no-match state that Clear filters can undo. */
  filterDetachment?: boolean
  /** Server render instant (Date.now()) — the "waiting Nd" age badge must not
   *  read the device clock during render, or the server HTML and the device
   *  clock can disagree and fail hydration (#418). */
  nowMs: number
  /** Server PHT day (YYYY-MM-DD): the hard-copy promise line judges overdue against it, never the device clock. */
  today: string
}) {
  const safeRefresh = useSafeRefresh()
  const { hrefWith, readParams, writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  // Row id -> the revision the row had when it was ticked: a refresh that moves a row's revision (another reviewer rejected / reopened it) drops its tick.
  const [selected, setSelected] = useState<Map<string, number | null>>(new Map())
  const [preview, setPreview] = useState<{ row: RenewalQueueRow; url: string; isPdf: boolean } | null>(null)
  const [editing, setEditing] = useState<RenewalQueueRow | null>(null)
  const [reviewExpiry, setReviewExpiry] = useState('')
  const [reviewNumber, setReviewNumber] = useState('')
  // Which row the review values above belong to. Seeding is row-SCOPED so an
  // admin who types a date in the Edit dialog and then opens the scan to
  // check it doesn't lose the edit on the way — but a different row always
  // starts from what was actually submitted.
  const [reviewFor, setReviewFor] = useState<string | null>(null)
  /** Remaining row ids in an expired-renewal walk; empty when not stepping. */
  const [stepQueue, setStepQueue] = useState<string[]>([])
  /** Size of the walk when it started, so the "N of M" counter stays stable. */
  const [stepTotal, setStepTotal] = useState(0)
  const [rejecting, setRejecting] = useState<RenewalQueueRow | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [reopening, setReopening] = useState<RenewalQueueRow | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  // Which row's scan is opening or downloading (drives its button label and the Action menu's busy state).
  // `token` is the busy owner: each scan request takes its own, and only the request that still owns the state may clear it. A row id is not enough:
  // Review A, B, A again leaves two requests for row A, and the first one's late answer would otherwise clear the second's Opening….
  const [scanBusy, setScanBusy] = useState<{ id: string; kind: 'view' | 'download'; token: number } | null>(null)
  const scanBusySeq = useRef(0)
  // Which scan-open request is the latest: opening a scan (Review / View) or another row's Edit / Decide bumps it, so a slower scan answer that lands
  // after that must not seed or open anything (it would put one guard's expiry and number into another row's open dialog).
  const scanRequest = useRef(0)
  const reviewSeq = useRef(0)
  // The address review of ONE submission at a time, keyed by its id: opening another row drops it, so nothing (a ticked scan check included)
  // carries over to the next guard.
  const [addr, setAddr] = useState<AddressReviewState | null>(null)
  const [deciding, setDeciding] = useState<RenewalQueueRow | null>(null)
  // The bulk address tick (R-P2-8): the KEY of the effective selection it was given for. It reads as ticked only while that key is still the current one,
  // so any change of the submitted set (a toggle, a page, filter or sort change, a refresh that adds or drops a row) unticks it with no handler.
  const [bulkCheckFor, setBulkCheckFor] = useState<string | null>(null)
  // ── Pending: server-side sort + pagination (see queries.ts: no cap, so the 501st renewal is reachable) ──
  const pendingCount = pendingTotal ?? pending.length
  const pendingPages = Math.max(1, Math.ceil(pendingCount / pendingPageSize))

  const toggle = (id: string) => {
    setBulkCheckFor(null)
    setSelected((s) => {
      const n = new Map(s)
      const rev = pending.find((r) => r.id === id)?.rev ?? null
      // A saved tick at an older revision shows unticked: the click ticks the row at its current revision, it does not delete the stale entry.
      if (n.has(id) && n.get(id) === rev) n.delete(id); else n.set(id, rev)
      return n
    })
  }
  const isSelected = (r: RenewalQueueRow) => selected.has(r.id) && selected.get(r.id) === (r.rev ?? null)
  // "Select all" spans the pending rows on this page (bulk approve takes at most 100 ids, and a page is at most 100): the queue is paged on
  // the server now, so rows on other pages are not loaded to tick.
  // The selection can outlive its page (a filter, sort or page change brings new rows): only ticked rows still on screen count and are sent.
  const selectedIds = pending.filter(isSelected).map((r) => r.id)
  const allSelected = pending.length > 0 && selectedIds.length === pending.length
  const toggleAll = () => { setBulkCheckFor(null); setSelected(allSelected ? new Map() : new Map(pending.map((r) => [r.id, r.rev ?? null] as const))) }
  const clearSelection = () => { setBulkCheckFor(null); setSelected(new Map()) }

  function seedReview(row: RenewalQueueRow) {
    if (reviewFor === row.id) return
    setReviewExpiry(row.proposedExpiry)
    setReviewNumber(row.documentNumber ?? '')
    setReviewFor(row.id)
  }

  // A pending row needs the address step when it proposes a different address (the uploader's) or is an address document with no proposal (the
  // approver's own check). A decided row is waiting when a proposal OR the approver's typed correction awaits Decide.
  const needsAddress = (row: RenewalQueueRow) => row.status === 'pending'
    && (row.address?.check === 'different' || isAddressDocType(row.docKey))
  const isWaiting = (row: RenewalQueueRow) => row.status !== 'pending' && (!!row.address?.waiting || !!row.approverCheck?.waiting)
  const addrFor = (row: RenewalQueueRow) => (addr?.submissionId === row.id ? addr : null)
  // `forReview`: a late callback (a city add that answers after the reviewer moved on, even to this same submission reopened) is dropped unless that very opening of the review is still the held one.
  const patchAddr = (
    patch: Partial<AddressReviewState> | ((cur: AddressReviewState) => Partial<AddressReviewState>), forReview: number,
  ) => setAddr((cur) => {
    if (!cur || cur.reviewToken !== forReview) return cur
    return { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }
  })
  // The city picker is saving a new city: Approve / Save decision wait (else the previous city could be sent before the add lands).
  const [cityBusy, setCityBusy] = useState(false)

  /** (Re)load a row's address detail and reset the choice, the form and the scan tick. `ifHeld`: only when the held state is still this row's. */
  function loadAddress(row: RenewalQueueRow, opts: { ifHeld?: boolean } = {}) {
    const reviewToken = ++reviewSeq.current
    setAddr((cur) => {
      if (opts.ifHeld && cur?.submissionId !== row.id) return cur
      // The same row keeps what it learnt about its scan (still open on screen or not); the tick never survives a reload.
      return {
        submissionId: row.id, reviewToken, detail: { status: 'loading' }, choice: null, value: EMPTY_ADDRESS_VALUE,
        scan: cur?.submissionId === row.id ? cur.scan : 'unopened', scanChecked: false, matchTick: false,
      }
    })
    void (async () => {
      let detail: AddressReviewState['detail']
      try {
        const res = await loadRenewalAddressDetail({ submissionId: row.id })
        if (noteServerReached()) void safeRefresh()
        detail = 'error' in res ? { status: 'error', text: errMessage(res) } : { status: 'ready', data: res.data }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:address-detail')
        detail = { status: 'error', text: actionFailureText(e, loadFailedText('the address')) }
      }
      // A late answer for a row that is no longer the open one is dropped.
      setAddr((cur) => (cur && cur.submissionId === row.id && cur.detail.status === 'loading'
        ? { ...cur, detail, value: detail.status === 'ready' ? addressFormFromDetail(detail.data, cityOptions) : cur.value }
        : cur))
    })()
  }

  /** Open (or keep) the address review for a row that has an address to decide; any other row drops the one held. */
  function ensureAddress(row: RenewalQueueRow) {
    if (addr?.submissionId === row.id && addr.detail.status !== 'error') return
    if (canEdit && (needsAddress(row) || isWaiting(row))) loadAddress(row)
    else setAddr(null)
  }

  /** A genuine dismissal of the review (Cancel, Escape, the preview's close): nothing the reviewer ticked or typed outlives it. Hand-offs between the Edit
   *  dialog and the preview do NOT call this. */
  function dismissReview() { setAddr(null) }

  function markScan(id: string, scan: AddressReviewState['scan']) {
    setAddr((cur) => (cur && cur.submissionId === id
      ? { ...cur, scan, scanChecked: scan === 'opened' ? cur.scanChecked : false, matchTick: scan === 'opened' ? cur.matchTick : false }
      : cur))
  }

  function addressInputFor(row: RenewalQueueRow): AddressDecisionInput | undefined {
    const a = addrFor(row)
    if (!a || a.detail.status !== 'ready' || a.detail.data.mode === 'check' || !a.choice) return undefined
    return a.choice === 'kept_old'
      ? { decision: 'kept_old' }
      : { decision: 'applied', value: a.value, expected: a.detail.data.onFile, scanChecked: a.scanChecked }
  }
  /** The approver's own check (`check` mode only), sent only once the window is ready: the tick, or the address typed. */
  function addressCheckInputFor(row: RenewalQueueRow): ApproverCheckInput | undefined {
    const a = addrFor(row)
    if (!a || a.detail.status !== 'ready' || a.detail.data.mode !== 'check' || !addressDecisionReady(a)) return undefined
    const expected = a.detail.data.onFile
    return a.matchTick
      ? { kind: 'matches', expected, scanChecked: true }
      : { kind: 'corrected', value: a.value, expected, scanChecked: true }
  }
  const addressBlocksApprove = (row: RenewalQueueRow) => needsAddress(row) && !addressDecisionReady(addrFor(row))

  function openEdit(row: RenewalQueueRow) {
    scanRequest.current += 1
    seedReview(row)
    ensureAddress(row)
    setEditing(row)
  }

  // ── Expired-renewal stepper ───────────────────────────────────────────────────
  // Bulk approve deliberately can't carry corrections (it would have to invent
  // dates), so a batch of expired renewals would otherwise mean opening each one by
  // hand. This walks them instead: Edit the first, and on approve/skip advance
  // straight to the next without returning to the table.
  const lapsedPending = pending.filter((r) => r.lapsedBeforeReview)

  function startStepper() {
    const queue = lapsedPending.map((r) => r.id)
    if (queue.length === 0) return
    setStepTotal(queue.length)
    setStepQueue(queue)
    openEdit(lapsedPending[0])
  }

  function stopStepper() { setStepQueue([]); setStepTotal(0) }

  /** Advance past `row`, opening the next still-pending row in the walk. */
  function advanceStepper(row: RenewalQueueRow) {
    if (stepQueue.length === 0) return false
    const at = stepQueue.indexOf(row.id)
    // Not in the walk at all — bail rather than `slice(0)`, which would
    // re-open the FIRST row and loop the admin round the queue forever.
    if (at === -1) { stopStepper(); return false }
    const rest = stepQueue.slice(at + 1)
    // `pending` is the freshly-rendered list, so a row decided by someone else
    // mid-walk simply isn't there any more and gets skipped.
    const next = rest.map((id) => pending.find((r) => r.id === id)).find(Boolean)
    if (!next) { stopStepper(); return false }
    setStepQueue(rest)
    openEdit(next)
    return true
  }

  // Position counts off the total captured when the walk STARTED. Deriving it
  // from the live `lapsedPending` instead would renumber every time a row is
  // approved out of that list — "2 of 5" would become "1 of 4" mid-walk.
  const stepPosition = editing && stepQueue.length > 0
    ? { at: stepTotal - stepQueue.length + 1, of: stepTotal }
    : null

  async function onPreview(row: RenewalQueueRow) {
    const request = ++scanRequest.current
    ensureAddress(row)
    const busyToken = ++scanBusySeq.current
    setScanBusy({ id: row.id, kind: 'view', token: busyToken })
    try {
      const res = await getDocumentSignedUrl(row.employeeId, row.filePath)
      if (noteServerReached()) void safeRefresh() // a read wrote nothing: only a refresh an earlier rejected call owed
      if (!res.ok || !res.data) { setMessage('Could not open the scan.'); markScan(row.id, 'unavailable'); return }
      if (request !== scanRequest.current) return // superseded: another row's scan or dialog was opened meanwhile
      setPreview({ row, url: res.data.url, isPdf: isPdfMime(row.mimeType) })
      seedReview(row)
      // "Opened" is reported by the dialog once the content is verified (onContentLoad), never by getting a URL.
    } catch (e) {
      // A read: no refresh. Read-failure wording (the signed-out note for a signed-out rejection).
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'renewals:view-scan')
      markScan(row.id, 'unavailable')
      setMessage(actionFailureText(e, loadFailedText('the scan')))
    } finally { setScanBusy((cur) => (cur?.token === busyToken ? null : cur)) } // clears only its own busy state: a superseded answer must not clear a newer request's Opening… (same row or not)
  }

  async function onDownload(row: RenewalQueueRow) {
    const busyToken = ++scanBusySeq.current
    setScanBusy({ id: row.id, kind: 'download', token: busyToken })
    try {
      const res = await getDocumentSignedUrl(row.employeeId, row.filePath, { download: row.fileName ?? true })
      if (noteServerReached()) void safeRefresh() // as in onPreview
      if (!res.ok || !res.data) { setMessage('Could not download the scan.'); return }
      globalThis.open(res.data.url, '_blank', 'noopener,noreferrer')
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'renewals:download-scan')
      setMessage(actionFailureText(e, loadFailedText('the scan')))
    } finally { setScanBusy((cur) => (cur?.token === busyToken ? null : cur)) } // as in onPreview: never clears a newer request's busy state
  }

  function onApprove(row: RenewalQueueRow, corrected?: string, correctedNum?: string, address?: AddressDecisionInput, addressCheck?: ApproverCheckInput) {
    // Fail closed: a waiting row whose revision the page could not read is never approved without it (that would skip the changed-since-opened check).
    const expectedRev = row.rev
    if (expectedRev == null) { setMessage(REVISION_UNREAD_TEXT); return }
    // A number is only SENT when it actually differs from what was submitted:
    // omitting the field is the action's "don't touch it" signal, while
    // sending a blank string means "clear it".
    const submittedNumber = row.documentNumber ?? ''
    const numberChanged = correctedNum !== undefined && correctedNum.trim() !== submittedNumber.trim()
    startTransition(async () => {
      try {
        const res = await approveRenewal({
          submissionId: row.id,
          ...(corrected && corrected !== row.proposedExpiry ? { correctedExpiry: corrected } : {}),
          ...(numberChanged ? { correctedNumber: correctedNum } : {}),
          ...(address ? { address } : {}),
          ...(addressCheck ? { addressCheck } : {}),
          expectedRev,
        })
        // The server answered. approveRenewal revalidates on every ok path (approved and already-current), so that is the one repaint owner: an ok
        // needs no client refresh (which also covers a refresh an earlier rejection left owed). A returned error revalidates nothing, and the
        // usual one ("already decided", "not in the future anymore") means the row on screen is stale, so it still repaints through the probe.
        noteServerReached()
        if ('error' in res) {
          setMessage(errMessage(res))
          // The guard's address changed under the reviewer: the held detail carries the stale baseline, so reload it and make them choose again.
          // Any other refusal closes the review: its ticks do not wait for a retry.
          if (res.error === ADDRESS_CHANGED) loadAddress(row, { ifHeld: true })
          else setAddr((cur) => (cur && cur.submissionId === row.id ? null : cur))
          await safeRefresh()
          return
        }
        // decided — a later Edit re-seeds from the submission. Only when it is still this row's: "Approve & next" may already hold the next row's edits.
        setReviewFor((cur) => (cur === row.id ? null : cur))
        // "Approve & next" has already opened the next row: drop the held address only when it is still this submission's.
        setAddr((cur) => (cur && cur.submissionId === row.id ? null : cur))
        setMessage((res.outcome === 'already_current'
          ? 'Record already carried this date — submission closed as confirmed.'
          : `Approved — ${row.guardName}'s ${row.docLabel} now expires ${fmtDate(corrected ?? row.proposedExpiry)}.`) + addressNote('address' in res ? res.address : undefined))
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have approved the
        // renewal with only the response lost: fixed text, one breadcrumb, one probed refresh (none when signed out).
        setAddr((cur) => (cur && cur.submissionId === row.id ? null : cur))
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:approve')
        setMessage(actionFailureText(e, maybeDoneText('Approve', 'approved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  function onReject() {
    if (!rejecting) return
    const row = rejecting
    startTransition(async () => {
      try {
        const res = await rejectRenewal({ submissionId: row.id, reason: rejectReason })
        const owed = noteServerReached() // rejectRenewal revalidates on its ok path: no client refresh there (it covers an owed one too)
        if ('error' in res) { setMessage(errMessage(res)); if (owed) await safeRefresh(); return }
        setRejecting(null); setRejectReason(''); setReviewFor(null)
        setMessage(`Rejected — ${row.guardName} returns to the Expired list.`)
      } catch (e) {
        // As onApprove; the reject dialog stays open with its typed reason.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:reject')
        setMessage(actionFailureText(e, maybeDoneText('Reject', 'rejected')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  function onReopen() {
    if (!reopening) return
    const row = reopening
    startTransition(async () => {
      try {
        const res = await reopenRenewal({ submissionId: row.id })
        const owed = noteServerReached() // reopenRenewal revalidates on its ok path: no client refresh there
        if ('error' in res) { setMessage(errMessage(res)); if (owed) await safeRefresh(); return }
        setReopening(null)
        setMessage(`Reopened — ${row.guardName}'s ${row.docLabel} is back in the Pending queue.`)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:reopen')
        setMessage(actionFailureText(e, maybeDoneText('Reopen', 'reopened')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  function openDecide(row: RenewalQueueRow) {
    scanRequest.current += 1
    ensureAddress(row)
    setDeciding(row)
  }
  // Reject and Reopen also supersede a scan still opening (see scanRequest).
  function openReject(row: RenewalQueueRow) {
    scanRequest.current += 1
    setRejecting(row)
    setRejectReason('')
  }
  function openReopen(row: RenewalQueueRow) {
    scanRequest.current += 1
    setReopening(row)
  }

  function onDecide(row: RenewalQueueRow) {
    const input = addressInputFor(row)
    if (!input) return
    startTransition(async () => {
      try {
        const res = await decideRenewalAddress({ submissionId: row.id, ...input })
        const owed = noteServerReached() // decideRenewalAddress revalidates on its ok path
        if ('error' in res) {
          setMessage(errMessage(res))
          if (res.error === ADDRESS_CHANGED) loadAddress(row, { ifHeld: true })
          if (owed) await safeRefresh()
          return
        }
        setDeciding(null); setPreview(null); setAddr((cur) => (cur && cur.submissionId === row.id ? null : cur))
        setMessage(`${row.guardName}'s address decision is saved.${addressNote(res.address)}`)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:decide-address')
        setMessage(actionFailureText(e, maybeDoneText('Decide', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // Bulk: an address document with no proposal needs the approver's confirmation that the address was checked on EVERY selected document. The tick is
  // bound to the exact effective selection (selectedIds: ticked rows still on screen) it was given for.
  const bulkNeedsCheck = pending.some((r) => isSelected(r) && needsAddress(r) && r.address?.check !== 'different')
  // The tick is bound to the selection AND each row's revision and address stamp: a refresh that brings a new one unticks it, so Approve can only send the
  // stamps that were on screen when the reviewer ticked.
  const bulkKey = selectionKey(pending.filter(isSelected).map((r) => `${r.id}:${r.rev ?? ''}:${r.addressStamp ?? ''}`))
  const bulkTicked = bulkCheckFor !== null && bulkCheckFor === bulkKey

  function onBulkApprove() {
    const ids = selectedIds
    // As onApprove: one selected row without a readable revision stops the whole batch (nothing is sent).
    if (ids.some((id) => pending.find((r) => r.id === id)?.rev == null)) { setMessage(REVISION_UNREAD_TEXT); return }
    startTransition(async () => {
      try {
        const res = await bulkApproveRenewals({ submissionIds: ids, expectedRevs: ids.map((id) => ({ id, rev: selected.get(id) ?? null })), ...(bulkNeedsCheck && bulkTicked ? { addressCheckedFor: ids.map((id) => ({ id, stamp: pending.find((r) => r.id === id)?.addressStamp ?? null })) } : {}) })
        const owed = noteServerReached()
        if ('error' in res) { setMessage(errMessage(res)); if (owed) await safeRefresh(); return }
        clearSelection()
        setMessage(`Bulk approve: ${res.approved} approved, ${res.alreadyCurrent} already current, ${res.failed.length} failed.`
          + (res.needSingleApproval > 0 ? ` ${res.needSingleApproval} need a single approval (address change).` : ''))
        // bulkApproveRenewals revalidates only through an inner approve that succeeded: when none did (nothing selected, or every one failed) there
        // was no revalidate, so this repaint is the one that shows the failures' fresh state.
        if (res.approved + res.alreadyCurrent === 0) await safeRefresh()
      } catch (e) {
        // Some of the batch may have been approved with only the response lost: fixed text, one breadcrumb, one probed refresh (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'renewals:bulk-approve')
        setMessage(actionFailureText(e, maybeDoneText('Bulk approve', 'applied')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // No ?psort= means the server's default order: oldest submitted first. The header and the first click treat it as that.
  const shownPendingSort: SortState = pendingSort ?? { key: 'submitted', dir: 'asc' }
  // ── Both lists: server-side sort + pagination, one set of URL params each (pending: ppage / pperpage / psort; history: rpage / rperpage / rsort) ──
  // `tab=renewals` looks redundant (this component only renders on that tab) but it's what makes a shared/bookmarked pagination/sort link land
  // back on the Renewals tab instead of Overview. Pages in the URL are 0-based; every write that changes WHAT is listed resets its page to 0.
  const decidedPages = Math.max(1, Math.ceil(decidedTotal / decidedPageSize))
  type ListKeys = { page: 'ppage' | 'rpage'; perPage: 'pperpage' | 'rperpage'; sort: 'psort' | 'rsort' }
  const PENDING_KEYS: ListKeys = { page: 'ppage', perPage: 'pperpage', sort: 'psort' }
  const DECIDED_KEYS: ListKeys = { page: 'rpage', perPage: 'rperpage', sort: 'rsort' }
  const pageHref = (k: ListKeys, p: number) => hrefWith((sp) => { sp.set('tab', 'renewals'); sp.set(k.page, String(p)) })
  const pendingPrevHref = pendingPage > 0 ? pageHref(PENDING_KEYS, pendingPage - 1) : null
  const pendingNextHref = pendingPage + 1 < pendingPages ? pageHref(PENDING_KEYS, pendingPage + 1) : null
  const decidedPrevHref = decidedPage > 0 ? pageHref(DECIDED_KEYS, decidedPage - 1) : null
  const decidedNextHref = decidedPage + 1 < decidedPages ? pageHref(DECIDED_KEYS, decidedPage + 1) : null

  function changePerPage(k: ListKeys, value: number, push = true) {
    // A size the admin picks starts the list over; the automatic restore (push = false) keeps the page in the link (the server clamps it).
    writeParams((sp) => { sp.set('tab', 'renewals'); sp.set(k.perPage, String(value)); if (push) sp.set(k.page, '0') }, { push })
  }
  const onPendingPerPageChange = (n: number) => changePerPage(PENDING_KEYS, n)
  const onDecidedPerPageChange = (n: number) => changePerPage(DECIDED_KEYS, n)
  // Each pager remembers its size (restored on the next visit that does not name one in the URL; a restore replaces the URL rather than adding a step).
  useRememberedPageSize('ef.renewalsPending.perPage', pendingSizeInUrl, pendingPageSize, (n) => changePerPage(PENDING_KEYS, n, false), { options: TABLE_PER_PAGE_OPTIONS })
  useRememberedPageSize('ef.renewalsHistory.perPage', decidedSizeInUrl, decidedPageSize, (n) => changePerPage(DECIDED_KEYS, n, false), { options: TABLE_PER_PAGE_OPTIONS })

  function toggleSort(k: ListKeys, current: SortState, key: string) {
    const next = !current || current.key !== key
      ? `${key}:asc`
      : current.dir === 'asc' ? `${key}:desc` : null
    writeParams((sp) => {
      sp.set('tab', 'renewals')
      if (next) sp.set(k.sort, next); else sp.delete(k.sort)
      sp.set(k.page, '0')
    }, { push: true })
  }
  const togglePendingSort = (key: string) => toggleSort(PENDING_KEYS, shownPendingSort, key)
  const toggleDecidedSort = (key: string) => toggleSort(DECIDED_KEYS, decidedSort, key)

  // The picker's own copy of the document selection (see `docSelection` below): set by every document write, dropped when the server's selection changes.
  const [pickedDoc, setPickedDoc] = useState<Doc201DocSelection | null>(null)
  const [seenDocTypes, setSeenDocTypes] = useState(filters?.docTypes)
  if (seenDocTypes !== filters?.docTypes) { setSeenDocTypes(filters?.docTypes); setPickedDoc(null) }
  // The Document / Detachment / SA group filters narrow BOTH lists on the server; a filter change puts both pagers back on page 1 (a narrower list
  // can be shorter than the page the admin was on). Empty clears the param. `types` is the Overview's own param (a choice made there applies here);
  // writing it retires the legacy `rdoc`. The detachment and SA group pickers exclude each other (the detachment wins, as on Accessibility).
  function setFilter(overrides: { types?: string | null; rdoc?: string | null; rdet?: string | null; rsagroup?: string | null }) {
    writeParams((sp) => {
      sp.set('tab', 'renewals')
      if ('types' in overrides) sp.delete('rdoc')
      if (overrides.rdet) sp.delete('rsagroup')
      if (overrides.rsagroup) sp.delete('rdet')
      for (const [key, value] of Object.entries(overrides)) { if (value) sp.set(key, value); else sp.delete(key) }
      sp.delete('ppage'); sp.delete('rpage')
    }, { push: true })
    // The Overview and Missing tabs restore the remembered selection when `?types=` is absent, so "All docs" must be remembered too.
    if ('types' in overrides) rememberDocSelection(overrides.types)
  }
  // Repaints the picker at once (writeParams changes no React state) and remembers the choice for the Overview / Missing tabs.
  function rememberDocSelection(types: string | null | undefined) {
    const sel = parseDocSelection(types)
    setPickedDoc(sel)
    try { localStorage.setItem(DOC201_TYPEVIEW_STORAGE_KEY, storedViewForSelection(sel)) } catch { /* private mode / quota */ }
  }
  const filtersActive = !!filters && (filters.docActive || !!filters.detachmentId || !!filters.saGroup)
  // The picker shows `pickedDoc` (set by every document write, so it repaints and a second toggle made before the first navigation lands is built from
  // the first), dropped when the server's selection changes. Otherwise it reads the URL as it is BECOMING (readParams), not the lagging server props.
  // The same rule as the server resolver: a non-empty `?types=` wins, else the legacy `?rdoc=` (read from the server props).
  const urlParams = readParams()
  const typesParam = urlParams.get('types')
  const rdocParam = urlParams.get('rdoc')
  const docSelection = pickedDoc ?? parseDocSelection(typesParam || !rdocParam ? typesParam : filters?.docTypes)
  // A legacy document the picker cannot draw is narrowing the lists (until a document write retires it from the URL).
  const legacyDocKey = !!filters?.legacyDocLabel && !typesParam ? rdocParam : null
  // What "Reset" returns to: the selection (and legacy document) the page opened with, as on the Overview and Missing tabs.
  const [docBaseline] = useState(() => ({ sel: parseDocSelection(filters?.docTypes), rdoc: !!filters?.legacyDocLabel && !readParams().get('types') ? readParams().get('rdoc') : null }))
  // The phone's Sort select: the same `psort` / `rsort` state as the headers (null = the server's default order).
  const setSortFor = (k: ListKeys) => (key: string | null, dir: 'asc' | 'desc' | null) => writeParams((sp) => {
    sp.set('tab', 'renewals')
    if (key && dir) sp.set(k.sort, `${key}:${dir}`); else sp.delete(k.sort)
    sp.set(k.page, '0')
  }, { push: true })
  // "Clear filters" of the empty state: every narrowing of the waiting list, the guard deep link included; the tab stays.
  const clearFilters = () => {
    writeParams((sp) => {
      sp.set('tab', 'renewals')
      applyFilterOverrides(sp, { types: null, rdoc: null, rdet: null, rsagroup: null, guard: null, detachment: null })
    }, { push: true })
    rememberDocSelection(null)
  }

  // Review · Approve · Edit · Reject. "Review" is the row's one main button: it opens the scan preview, where the correction fields, the address
  // fields, Approve and Reject already live. "Action ···" keeps the quick ways (Approve, Edit, Reject, Download); every dialog stays owned by this page.
  // On a row whose proposed expiry already lapsed while it queued, a plain Approve is all but certain to be REFUSED by the server ("not in the
  // future anymore"), so its title points at Edit. Approve is never `disabled` there, though: if the biweekly importer or another admin already
  // carried that expiry forward, this same Approve closes the submission cleanly as confirmed_by_import — the server owns that decision, the UI
  // only redirects attention.
  const approveRow = (row: RenewalQueueRow) => (needsAddress(row) ? openEdit(row) : onApprove(row))
  const approveTitle = (row: RenewalQueueRow) => (needsAddress(row)
    ? (row.address?.check === 'different' ? 'This renewal proposes a different address: choose what to do with it first.' : 'Check the address on the document first.')
    : row.lapsedBeforeReview ? 'The proposed expiry has already passed — use Edit to correct the date first, unless a later import already carried this expiry forward.' : undefined)
  const viewingScan = (row: RenewalQueueRow) => scanBusy?.id === row.id && scanBusy.kind === 'view'
  const reviewButton = (row: RenewalQueueRow) => (
    <Button size="sm" className={TAP_MD} disabled={!!scanBusy && scanBusy.id === row.id} onClick={() => void onPreview(row)}>
      {viewingScan(row) ? 'Opening…' : 'Review'}
    </Button>
  )
  // The "Action ···" menu (the ExpiringFilesClient pattern), shared by both lists: its trigger shows the scan's busy state, `items` are the row's own entries.
  const actionsMenu = (row: RenewalQueueRow, items: React.ReactNode) => {
    const scanLabel = scanBusy?.id === row.id ? (scanBusy.kind === 'view' ? 'Opening…' : 'Preparing…') : null
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" className={cn(TAP_ICON_ALWAYS, 'gap-1 px-3')} disabled={!!scanLabel} aria-busy={!!scanLabel}
            aria-label={scanLabel ? undefined : `Action ··· for ${row.guardName}, ${row.docLabel}`}>
            {scanLabel ?? 'Action'}
            {!scanLabel && <MoreHorizontal className="size-4" aria-hidden="true" />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">{items}</DropdownMenuContent>
      </DropdownMenu>
    )
  }
  const actionsMenuFor = (row: RenewalQueueRow) => actionsMenu(row, (
    <>
      <DropdownMenuItem disabled={isPending} title={approveTitle(row)} onSelect={() => approveRow(row)}>Approve</DropdownMenuItem>
      <DropdownMenuItem disabled={isPending} onSelect={() => openEdit(row)}>Edit</DropdownMenuItem>
      <DropdownMenuItem disabled={isPending} onSelect={() => openReject(row)}>Reject</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void onDownload(row)}>Download</DropdownMenuItem>
    </>
  ))

  // History: the one main action a decided row most needs (Decide address, else Reopen on a rejected row, else View scan); the rest go in "Action ···".
  // A viewer (no edit right) only has the scan.
  type DecidedMain = 'decide' | 'reopen' | 'view'
  const decidedMainOf = (row: RenewalQueueRow): DecidedMain => (canEdit && isWaiting(row) ? 'decide' : canEdit && row.status === 'rejected' ? 'reopen' : 'view')
  const decidedMainFor = (row: RenewalQueueRow) => {
    switch (decidedMainOf(row)) {
      case 'decide': return <Button size="sm" variant="outline" className={TAP_MD} disabled={isPending} onClick={() => openDecide(row)}>Decide address</Button>
      case 'reopen': return <Button size="sm" variant="outline" className={TAP_MD} disabled={isPending} onClick={() => openReopen(row)}>Reopen</Button>
      case 'view': return (
        <Button size="sm" variant="outline" className={TAP_MD} disabled={!!scanBusy && scanBusy.id === row.id} onClick={() => void onPreview(row)}>
          {viewingScan(row) ? 'Opening…' : 'View scan'}
        </Button>
      )
    }
  }
  const decidedMenuFor = (row: RenewalQueueRow) => {
    const main = decidedMainOf(row)
    return actionsMenu(row, (
      <>
        {canEdit && isWaiting(row) && main !== 'decide' && <DropdownMenuItem disabled={isPending} onSelect={() => openDecide(row)}>Decide address</DropdownMenuItem>}
        {canEdit && row.status === 'rejected' && main !== 'reopen' && <DropdownMenuItem disabled={isPending} onSelect={() => openReopen(row)}>Reopen</DropdownMenuItem>}
        {main !== 'view' && <DropdownMenuItem onSelect={() => void onPreview(row)}>View scan</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => void onDownload(row)}>Download</DropdownMenuItem>
      </>
    ))
  }

  // The waiting list's columns: the table keeps them all (today's order, labels and server sort keys); the phone card takes name / code / chips /
  // fact / main action / menu from the tagged ones and the rest into Details. Approve, Edit, Reject, the scan: the same handlers as before.
  const bySubmitter = (row: RenewalQueueRow) => (row.submittedByName ? <>by {row.submittedByName}</> : null)
  const pendingColumns: RTColumn<RenewalQueueRow>[] = [
    ...(canEdit ? [{
      id: 'select', cardLabel: '', thClassName: 'w-8',
      label: <Tick checked={allSelected} onChange={toggleAll} label={`Select all ${pending.length} renewals waiting on this page`} />,
      render: (r: RenewalQueueRow) => <Tick checked={isSelected(r)} onChange={() => toggle(r.id)} label={`Select ${r.guardName} ${r.docLabel}`} />,
    } satisfies RTColumn<RenewalQueueRow>] : []),
    {
      id: 'guard', ...sortCol('Guard', 'guard', shownPendingSort, togglePendingSort), card: 'name',
      render: (r) => <GuardCell row={r} />,
      // The phone card's tick sits beside the name (its code is on the next line).
      cardRender: (r) => (
        <span className="flex items-center gap-1">
          {canEdit && <Tick checked={isSelected(r)} onChange={() => toggle(r.id)} label={`Select ${r.guardName} ${r.docLabel}`} />}
          <GuardCell row={r} withCode={false} />
        </span>
      ),
    },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    { id: 'detachment', ...sortCol('Detachment', 'detachment', shownPendingSort, togglePendingSort), render: (r) => <span className="text-foreground">{r.detachmentName ?? '—'}</span> },
    {
      id: 'document', ...sortCol('Document', 'document', shownPendingSort, togglePendingSort), cardLabel: 'Document number',
      render: (r) => (
        <>
          {r.docLabel}
          {r.documentNumber && <div className="font-mono text-xs text-muted-foreground">{r.documentNumber}</div>}
        </>
      ),
      // The document name is on the card's fact line; Details keep only its number.
      cardRender: (r) => (r.documentNumber ? <span className="font-mono">{r.documentNumber}</span> : null),
    },
    {
      id: 'expiry', ...sortCol('Old → New expiry', 'expiry', shownPendingSort, togglePendingSort), card: 'fact', tdClassName: 'whitespace-nowrap tabular-nums',
      render: (r) => (
        <>
          <span className="text-muted-foreground">{fmtDate(r.oldExpiry)}</span>
          <span className="text-muted-foreground"> → </span>
          <span className="font-medium text-success-fg">{fmtDate(r.proposedExpiry)}</span>
          <DateFlags row={r} />
          <AddressBadge row={r} />
        </>
      ),
      cardRender: (r) => <span className="tabular-nums">{r.docLabel} · {fmtDate(r.oldExpiry)} → {fmtDate(r.proposedExpiry)}</span>,
    },
    // Card-only: the row's first two chips on the front (one ordered list, see rowChips) and, as a third chip column that spills into Details,
    // any further chips plus the address note lines.
    { id: 'chip-1', label: 'Flag', card: 'chip', tableHidden: true, render: (r) => rowChips(r)[0] ?? null },
    { id: 'chip-2', label: 'Flag', card: 'chip', tableHidden: true, render: (r) => rowChips(r)[1] ?? null },
    {
      id: 'address-notes', label: 'More flags and address check', card: 'chip', tableHidden: true,
      render: (r) => {
        const more = rowChips(r).slice(2)
        const a = r.address
        // AddressBadge renders nothing without a note line; return null then so Details shows the dash, not an empty value.
        const hasNote = !!a && r.status === 'pending' && (a.check === 'same' || a.check === 'unavailable' || a.changedSinceUpload)
        if (more.length === 0 && !hasNote) return null
        const notes = <AddressBadge row={r} notesOnly />
        return more.length > 0 ? <div className="flex flex-col items-start gap-1"><span className="flex flex-wrap items-center gap-1">{more}</span>{notes}</div> : notes
      },
    },
    {
      id: 'submitted', ...sortCol('Submitted', 'submitted', shownPendingSort, togglePendingSort), tdClassName: 'min-w-36',
      render: (row) => (
        <>
          <PhtDateTime value={row.submittedAt} preset="medium" />
          {row.submittedByName && (
            <div className="text-xs text-muted-foreground">
              {bySubmitter(row)}
              {row.selfSubmitted && <span className="ml-1"><SelfSubmittedChip /></span>}
            </div>
          )}
          <div><AgeLine iso={row.submittedAt} nowMs={nowMs} /></div>
          <PromiseLine row={row} today={today} canEdit={canEdit} />
        </>
      ),
      cardRender: (row) => (
        <div className="space-y-0.5">
          <div><PhtDateTime value={row.submittedAt} preset="medium" />{row.submittedByName && <> · {bySubmitter(row)}</>}</div>
          <div><AgeLine iso={row.submittedAt} nowMs={nowMs} /></div>
          <PromiseLine row={row} today={today} canEdit={canEdit} />
        </div>
      ),
    },
    {
      // An editor's phone card has Review (the scan preview) and Download in its actions; a viewer has no actions, so the scan stays in Details.
      id: 'scan', label: 'Scan', cardLabel: canEdit ? '' : 'Scan',
      render: (r) => <ScanActions row={r} onView={onPreview} onDownload={onDownload} busy={scanBusy} />,
    },
    // Actions stay in reach when the table scrolls sideways (pinned right, owner 2026-12-05); editors only (the server refuses the rest anyway).
    ...(canEdit ? [
      { id: 'approve', label: 'Actions', card: 'mainAction', pinEnd: '7rem', render: reviewButton } satisfies RTColumn<RenewalQueueRow>,
      { id: 'menu', label: <span className="sr-only">More actions</span>, card: 'menu', align: 'right', pinEnd: '7rem', render: actionsMenuFor } satisfies RTColumn<RenewalQueueRow>,
    ] : []),
  ]

  // History: the phone card's chips for one row (outcome first); the front shows the first two, the rest spill into Details.
  const decidedChips = (row: RenewalQueueRow): React.ReactNode[] => {
    const chips: React.ReactNode[] = [<OutcomeChip key="outcome" status={row.status} />]
    if (isWaiting(row)) chips.push(<StatusChip key="waiting" tone="warning">Address waiting</StatusChip>)
    if (wasCorrected(row)) chips.push(<CorrectedChip key="corrected" row={row} />)
    if (row.selfSubmitted) chips.push(<SelfSubmittedChip key="self" />)
    return chips
  }
  // The History list's columns: the table keeps today's order, labels and server sort keys; the phone card takes its front from the tagged ones.
  const decidedColumns: RTColumn<RenewalQueueRow>[] = [
    {
      id: 'guard', ...sortCol('Guard', 'guard', decidedSort, toggleDecidedSort, !waitingMode), card: 'name',
      render: (r) => (
        <>
          <GuardCell row={r} />
          {r.submittedByName && <div className="text-xs text-muted-foreground">submitted by {r.submittedByName}{r.selfSubmitted && <span className="ml-1"><SelfSubmittedChip /></span>}</div>}
        </>
      ),
      cardRender: (r) => <GuardCell row={r} withCode={false} />,
    },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    { id: 'chip-1', label: 'Outcome', card: 'chip', tableHidden: true, render: (r) => decidedChips(r)[0] ?? null },
    { id: 'chip-2', label: 'Flag', card: 'chip', tableHidden: true, render: (r) => decidedChips(r)[1] ?? null },
    { id: 'detachment', ...sortCol('Detachment', 'detachment', decidedSort, toggleDecidedSort, !waitingMode), render: (r) => <span className="text-foreground">{r.detachmentName ?? '—'}</span> },
    // Card-only, after the two chips: any chip beyond the front two (its own Details label), then who submitted it.
    {
      id: 'more-flags', label: 'More flags', card: 'chip', tableHidden: true, hideWhenEmpty: true,
      render: (r) => {
        const more = decidedChips(r).slice(2)
        return more.length > 0 ? <span className="inline-flex flex-wrap items-center gap-1">{more}</span> : null
      },
    },
    { id: 'submitted-by', label: 'Submitted by', card: 'chip', tableHidden: true, render: (r) => r.submittedByName ?? null },
    // The document name is on the card's fact line: the column is left out of Details.
    { id: 'document', ...sortCol('Document', 'document', decidedSort, toggleDecidedSort, !waitingMode), cardLabel: '', render: (r) => r.docLabel },
    {
      id: 'expiry', ...sortCol('Old → New expiry', 'expiry', decidedSort, toggleDecidedSort, !waitingMode), card: 'fact', tdClassName: 'min-w-36',
      render: (r) => <DecidedExpiry row={r} />,
      cardRender: (r) => <span>{r.docLabel} · <DecidedExpiry row={r} chip={false} /></span>,
    },
    {
      // The outcome chip is on the card front: Details keep the reason a rejection carries.
      id: 'outcome', ...sortCol('Outcome', 'outcome', decidedSort, toggleDecidedSort, !waitingMode), cardLabel: 'Reject reason',
      render: (r) => (
        <>
          <OutcomeChip status={r.status} />
          {r.rejectedReason && <div className="mt-0.5 text-xs text-danger-fg">{r.rejectedReason}</div>}
        </>
      ),
      cardRender: (r) => (r.rejectedReason ? <span className="text-danger-fg">{r.rejectedReason}</span> : null),
    },
    {
      id: 'decided', ...sortCol('Decided', 'decided', decidedSort, toggleDecidedSort, !waitingMode), tdClassName: 'min-w-36',
      render: (r) => (
        <>
          {r.decidedAt ? formatPhtDateTime(r.decidedAt, 'medium') : '—'}
          {/* Closes the accountability loop: the row already names the submitting supervisor, so it also names the admin who signed off. */}
          {r.decidedByName && <div className="text-xs text-muted-foreground">by {r.decidedByName}</div>}
        </>
      ),
      cardRender: (r) => (r.decidedAt ? <>{formatPhtDateTime(r.decidedAt, 'medium')}{r.decidedByName ? ` · by ${r.decidedByName}` : ''}</> : null),
    },
    {
      // The Decide button of an editor is the card's main action; the card's Details only name the state.
      id: 'address', label: 'Address', tdClassName: 'min-w-36',
      render: (r) => <AddressCell row={r} canEdit={canEdit} onDecide={openDecide} disabled={isPending} />,
      cardRender: (r) => (r.address || r.approverCheck ? <AddressCell row={r} canEdit={false} onDecide={openDecide} disabled={isPending} /> : null),
    },
    // The table's own scan links; the phone card has the scan in its actions.
    { id: 'scan', label: 'Scan', cardLabel: '', render: (r) => <ScanActions row={r} onView={onPreview} onDownload={onDownload} busy={scanBusy} /> },
    // An editor's actions stay in reach when the table scrolls sideways (pinned right); a viewer's are the phone card's only (the table has the scan links).
    { id: 'actions', label: 'Actions', card: 'mainAction', ...(canEdit ? { pinEnd: '9rem' } : { tableHidden: true }), render: decidedMainFor },
    { id: 'menu', label: <span className="sr-only">More actions</span>, card: 'menu', align: 'right', ...(canEdit ? { pinEnd: '7rem' } : { tableHidden: true }), render: decidedMenuFor },
  ]

  return (
    // Bottom padding keeps the last row reachable above the fixed bulk bar.
    <div className={`space-y-8 ${selectedIds.length > 0 ? 'pb-24' : ''}`}>
      {filterGuard && (
        <div className="flex items-center gap-2">
          <StatusChip tone="info">Showing only {filterGuard.name}</StatusChip>
          <Link
            href={hrefWith((sp) => { sp.set('tab', 'renewals'); applyFilterOverrides(sp, { guard: null }) })}
            className={cn(TAP_MD, 'inline-flex items-center text-xs text-link hover:underline')}
          >
            Show all
          </Link>
        </div>
      )}
      {message && (
        <Alert role="status" className="flex items-start gap-3 border-transparent bg-info-bg text-info-fg">
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">{message}</AlertDescription>
          <button type="button" aria-label="Dismiss message"
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-info-fg hover:text-foreground p-1 -m-1')} onClick={() => setMessage(null)}>✕</button>
        </Alert>
      )}

      {filters && (
        <div className="space-y-2 rounded-lg border bg-muted px-3 py-3" role="group" aria-label="Renewal filters">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-48">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">Document</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <DocFilterChips
                  view={legacyDocKey ? null : filterViewForSelection(docSelection)} ariaLabel="Filter renewals by document"
                  onSelect={(id) => setFilter({ types: serializeDocSelection(filterViewSelection(id)) })}
                />
                <DocSelectControl
                  selection={docSelection}
                  onChange={(next) => setFilter({ types: serializeDocSelection(next) })}
                  onReset={() => setFilter(docBaseline.rdoc ? { types: null, rdoc: docBaseline.rdoc } : { types: serializeDocSelection(docBaseline.sel) })}
                  resetDisabled={sameDocSelection(docSelection, docBaseline.sel) && legacyDocKey === docBaseline.rdoc}
                />
                {legacyDocKey && (
                  <span className="text-xs text-muted-foreground">Showing only {filters.legacyDocLabel} (from the link). Pick a document or Clear filters.</span>
                )}
              </div>
            </div>
            <div className="min-w-56 flex-1 sm:max-w-sm">
              <label className="mb-1 block text-xs font-medium text-muted-foreground">Detachment</label>
              <DetachmentPicker
                key={filters.detachmentId}
                name="renewals-detachment-filter"
                defaultValue={filters.detachmentId}
                defaultLabel={filters.detachmentLabel}
                searchOpts={{ activeOnly: false }}
                placeholder="All detachments"
                onChange={(d) => setFilter({ rdet: d?.id ?? null })}
              />
            </div>
            {(filters.saGroupOptions?.length ?? 0) > 0 && !filters.saGroupsError && (
              <div className="min-w-48">
                <label htmlFor="renewals-sa-filter" className="mb-1 block text-xs font-medium text-muted-foreground">SA group</label>
                <select
                  id="renewals-sa-filter" value={filters.saGroup ?? ''}
                  onChange={(e) => setFilter({ rsagroup: e.currentTarget.value || null })}
                  className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-2 text-base md:text-sm')}
                >
                  <option value="">All SA groups</option>
                  {filters.saGroupOptions!.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
              </div>
            )}
            {filtersActive && (
              <Button size="xs" variant="outline" className={TAP_MD} onClick={() => setFilter({ types: null, rdet: null, rsagroup: null })}>Clear filters</Button>
            )}
            <MetricHint
              label="Renewal filters"
              paragraphs={[
                'The Document, Detachment and SA group filters narrow the Awaiting verification list and the History list below. The Document choice is the same one the Overview uses: a pick made on either tab applies on the other.',
                'The Adoption funnel and its Coverage numbers above always cover all documents and all detachments: their data does not record either, so these filters do not change them.',
              ]}
            />
          </div>
          {filters.saGroupOverCap && <Alert><AlertDescription>{RENEWAL_SA_OVER_CAP_NOTICE}</AlertDescription></Alert>}
          {filters.saGroupsError && <Alert><AlertDescription>Couldn&apos;t check the SA groups, so any SA group filter was dropped. The lists cover every detachment the other filters allow.</AlertDescription></Alert>}
        </div>
      )}

      {/* Pending queue */}
      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            Awaiting verification {!pendingLoadFailed && <span className="font-normal text-muted-foreground">({pendingCount})</span>}
          </h2>
          {/* Only worth offering for a batch — one expired renewal is just Edit. */}
          {canEdit && lapsedPending.length > 1 && (
            <Button size="sm" variant="outline" className={TAP_MD} disabled={isPending}
              onClick={startStepper}>
              Review the {lapsedPending.length} renewals that already expired
            </Button>
          )}
        </div>
        {pendingLoadFailed ? (
          // A failed read is never "No renewals waiting": it says so and offers Retry (the list is read on the server, so Retry re-reads the page).
          <LoadFailedAlert what="the renewals waiting" />
        ) : pending.length === 0 ? (
          <div className="rounded-lg border">
            {filterGuard || filtersActive || filterDetachment ? (
              <EmptyState kind="no-match" onClearFilters={clearFilters}
                message={filterGuard ? `No renewals waiting for ${filterGuard.name}.` : 'No renewals waiting for these filters.'} />
            ) : (
              <EmptyState kind="nothing-yet" message={<>No renewals waiting. Supervisors submit them from the portal&apos;s 201 Files tab.</>} />
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <ResponsiveTable
              columns={pendingColumns} rows={pending} rowKey={(r) => r.id} cardVariant="list"
              cardsHeader={(
                // Wraps: the tick label stays one line and the Sort select drops under it on a narrow phone.
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  {canEdit && (
                    <label className={cn(TAP_MD, 'inline-flex items-center gap-2 whitespace-nowrap text-xs text-foreground')}>
                      {/* tap-ok: the wrapping <label> carries TAP_MD and is the real target; a tap on it is forwarded to this checkbox. */}
                      <input type="checkbox" checked={allSelected} onChange={toggleAll} />
                      Select all {pending.length} on this page
                    </label>
                  )}
                  <MobileSortControl columns={PENDING_SORT_COLUMNS} sort={shownPendingSort} onSortCommit={setSortFor(PENDING_KEYS)} />
                </div>
              )}
            />
            <div className="overflow-hidden rounded-md border">
              <PaginationFooter
                page={pendingPage + 1}
                perPage={pendingPageSize}
                total={pendingCount}
                prevHref={pendingPrevHref}
                nextHref={pendingNextHref}
                perPageOptions={TABLE_PER_PAGE_OPTIONS}
                onPerPageChange={onPendingPerPageChange}
                alwaysShow
              />
            </div>
          </div>
        )}
      </section>

      {/* Decided history */}
      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {waitingMode ? 'Addresses to check' : 'History'} {!historyLoadFailed && <span className="font-normal text-muted-foreground">({decidedTotal})</span>}
          </h2>
          {canEdit && (waitingMode || (waitingCount !== null && waitingCount > 0)) && (
            <div role="group" aria-label="History view" className={cn(PILL_GROUP, 'flex-nowrap')}>
              <button type="button" aria-pressed={waitingMode} className={cn(TAP_MD, pillClass(waitingMode))}
                onClick={() => writeParams((sp) => {
                  sp.set('tab', 'renewals')
                  if (waitingMode) sp.delete('raddr'); else sp.set('raddr', 'waiting')
                  sp.delete('rpage')
                }, { push: true })}>
                {waitingCount === null ? 'Show all history' : `${waitingCount} address${waitingCount === 1 ? '' : 'es'} to check${waitingMode ? ' — show all history' : ''}`}
              </button>
            </div>
          )}
        </div>
        {waitingMode && !historyLoadFailed && (
          // The RPC behind this list takes no filters, so the Document / Detachment / SA group / guard filters above do not narrow it.
          <p className="mb-2 text-xs text-muted-foreground">All guards and documents, newest decision first — the filters above don’t narrow this list.</p>
        )}
        {historyLoadFailed ? (
          // A failed read is never "No decided submissions yet": it says so and offers Retry (the list is read on the server, so Retry re-reads the requested page).
          <LoadFailedAlert what={waitingMode ? 'the addresses to check' : 'the renewal history'} />
        ) : decided.length === 0 ? (
          <div className="rounded-lg border">
            {waitingMode ? (
              <EmptyState kind="nothing-yet" message="No addresses to check." />
            ) : filterGuard || filtersActive || filterDetachment ? (
              <EmptyState kind="no-match" onClearFilters={clearFilters} message="No decided submissions for these filters." />
            ) : (
              <EmptyState kind="nothing-yet" message="No decided submissions yet." />
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <ResponsiveTable
              columns={decidedColumns} rows={decided} rowKey={(r) => r.id} cardVariant="list"
              // The addresses-to-check list is read in a fixed order (its RPC takes no sort): no Sort control there.
              cardsHeader={waitingMode ? undefined : (
                <div className="flex justify-end">
                  <MobileSortControl columns={DECIDED_SORT_COLUMNS} sort={decidedSort} onSortCommit={setSortFor(DECIDED_KEYS)} />
                </div>
              )}
            />
            <div className="overflow-hidden rounded-md border">
              <PaginationFooter
                page={decidedPage + 1}
                perPage={decidedPageSize}
                total={decidedTotal}
                prevHref={decidedPrevHref}
                nextHref={decidedNextHref}
                perPageOptions={decidedPageSizeOptions}
                onPerPageChange={onDecidedPerPageChange}
                alwaysShow
              />
            </div>
          </div>
        )}
      </section>

      {/* Bulk bar (MarkReturnedBar shape) — safe-area padding for gesture-bar phones */}
      {canEdit && selectedIds.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pointer-events-none">
          <div className="pointer-events-auto bg-card shadow-lg border rounded-3xl px-4 py-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-sm">
            <span role="status" aria-live="polite">{selectedIds.length} selected</span>
            {bulkNeedsCheck && (
              <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm">
                {/* tap-ok: native checkbox inside a min-h-[44px] label that forwards the tap */}
                <input type="checkbox" className="size-4" checked={bulkTicked}
                  onChange={(e) => setBulkCheckFor(e.target.checked ? bulkKey : null)} />
                {ADDRESS_BULK_CHECK_LABEL}
              </label>
            )}
            <Button type="button" className={cn(TAP_MD, 'rounded-full px-4')} disabled={isPending || (bulkNeedsCheck && !bulkTicked)} onClick={onBulkApprove}>
              {isPending ? 'Approving…' : 'Approve selected'}
            </Button>
            <Button type="button" variant="ghost" className={cn(TAP_MD, 'rounded-full text-muted-foreground')} onClick={clearSelection}>Clear</Button>
          </div>
        </div>
      )}

      {/* Inline scan preview (ArchiveTable pattern) — the shared dialog; the correction fields and Approve / Reject ride in its actions slot */}
      <ScanPreviewDialog
        preview={preview ? { url: preview.url, isPdf: preview.isPdf, title: preview.row.fileName ?? preview.row.docLabel } : null}
        onClose={() => { setPreview(null); stopStepper(); dismissReview() }}
        onContentLoad={() => { if (preview) markScan(preview.row.id, 'opened') }}
        onContentError={() => { if (preview) markScan(preview.row.id, 'unavailable') }}
        onDownload={preview ? () => onDownload(preview.row) : undefined}
        downloading={!!preview && scanBusy?.id === preview.row.id && scanBusy.kind === 'download'}
        actions={preview && canEdit && isWaiting(preview.row) && addrFor(preview.row) ? (
          <div className="border-t px-4 py-2.5 flex flex-wrap items-start gap-3 max-h-[45dvh] overflow-y-auto">
            <div className="min-w-0 flex-1">
              <RenewalAddressFields idPrefix="review-addr" state={addrFor(preview.row)!} onChange={patchAddr} onCityBusyChange={setCityBusy} onRetry={() => loadAddress(preview.row)}
                cityOptions={cityOptions} cityDegraded={cityDegraded} canAddCity={canAddCity} applyLabel="Apply the new address" keepLabel="Keep the old address" />
            </div>
            <div className="flex items-center gap-2 ml-auto">
              <Button size="sm" variant="success" className={TAP_MD} disabled={isPending || cityBusy || !addressDecisionReady(addrFor(preview.row))}
                onClick={() => onDecide(preview.row)}>
                {isPending ? 'Saving…' : 'Save decision'}
              </Button>
            </div>
          </div>
        ) : preview && canEdit && preview.row.status === 'pending' ? (
          <div className="border-t px-4 py-2.5 flex flex-wrap items-start gap-3 max-h-[45dvh] overflow-y-auto">
            <div className="min-w-0 flex-1 flex flex-col gap-3">
              <RenewalCorrectionFields
                row={preview.row} idPrefix="review"
                expiry={reviewExpiry} onExpiryChange={setReviewExpiry}
                docNumber={reviewNumber} onDocNumberChange={setReviewNumber}
              />
              {needsAddress(preview.row) && addrFor(preview.row) && (
                <RenewalAddressFields idPrefix="review-addr" state={addrFor(preview.row)!} onChange={patchAddr} onCityBusyChange={setCityBusy} onRetry={() => loadAddress(preview.row)}
                  cityOptions={cityOptions} cityDegraded={cityDegraded} canAddCity={canAddCity} applyLabel="Approve with the new address" keepLabel="Approve, keep the old address" />
              )}
            </div>
            <div className="flex items-center gap-2 ml-auto">
              <Button size="sm" variant="success" className={TAP_MD} disabled={isPending || cityBusy || !reviewExpiry || addressBlocksApprove(preview.row)}
                onClick={() => {
                  const p = preview
                  setPreview(null)
                  onApprove(p.row, reviewExpiry, reviewNumber, addressInputFor(p.row), addressCheckInputFor(p.row))
                  // An address document's check needs the scan, so this is how an expired renewal in a walk gets approved: carry on to the next.
                  advanceStepper(p.row)
                }}>
                Approve
              </Button>
              <Button size="sm" variant="outline" className={TAP_MD} disabled={isPending}
                onClick={() => { const p = preview; setPreview(null); stopStepper(); dismissReview(); setRejecting(p.row); setRejectReason('') }}>
                Reject
              </Button>
            </div>
          </div>
        ) : null}
      />

      {/* Edit-before-approving dialog. Writes NOTHING until Approve — Cancel
          discards. "View scan" hands off to the preview dialog below rather
          than nesting a second Dialog inside this one; the typed values
          survive because seedReview is row-scoped. */}
      <Dialog open={!!editing} onOpenChange={(o) => { if (!o) { setEditing(null); dismissReview() } }}>
        <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Edit before approving
              {stepPosition && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  expired renewal {stepPosition.at} of {stepPosition.of}
                </span>
              )}
            </DialogTitle>
          </DialogHeader>
          {editing && (
            <>
              <div>
                <p className="text-sm font-medium text-foreground">{editing.guardName} — {editing.docLabel}</p>
                <p className="text-xs text-muted-foreground">
                  Submitted <PhtDateTime value={editing.submittedAt} preset="medium" />
                  {editing.submittedByName ? ` by ${editing.submittedByName}` : ''}
                </p>
                <DateFlags row={editing} />
                <AddressBadge row={editing} />
              </div>
              <RenewalCorrectionFields
                row={editing} idPrefix="edit"
                expiry={reviewExpiry} onExpiryChange={setReviewExpiry}
                docNumber={reviewNumber} onDocNumberChange={setReviewNumber}
              />
              {needsAddress(editing) && addrFor(editing) && (
                <RenewalAddressFields idPrefix="edit-addr" state={addrFor(editing)!} onChange={patchAddr} onCityBusyChange={setCityBusy} onRetry={() => loadAddress(editing)}
                  onOpenScan={() => { const row = editing; setEditing(null); void onPreview(row) }}
                  scanBusy={scanBusy?.id === editing.id && scanBusy.kind === 'view'}
                  cityOptions={cityOptions} cityDegraded={cityDegraded} canAddCity={canAddCity} applyLabel="Approve with the new address" keepLabel="Approve, keep the old address" />
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button variant="outline" className={TAP_MD}
                  disabled={scanBusy?.id === editing.id && scanBusy.kind === 'view'}
                  onClick={() => { const row = editing; setEditing(null); void onPreview(row) }}>
                  {scanBusy?.id === editing.id && scanBusy.kind === 'view' ? 'Opening…' : 'View scan'}
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" className={TAP_MD}
                    onClick={() => { setEditing(null); setStepQueue([]); dismissReview() }}>
                    {stepPosition ? 'Stop' : 'Cancel'}
                  </Button>
                  {stepPosition && (
                    <Button variant="outline" className={TAP_MD}
                      onClick={() => { const row = editing; setEditing(null); advanceStepper(row) }}>
                      Skip
                    </Button>
                  )}
                  <Button variant="success" className={TAP_MD} disabled={isPending || cityBusy || !reviewExpiry || addressBlocksApprove(editing)}
                    onClick={() => {
                      const row = editing
                      setEditing(null)
                      onApprove(row, reviewExpiry, reviewNumber, addressInputFor(row), addressCheckInputFor(row))
                      // Walk on straight away. `advanceStepper` reads the
                      // rows AFTER this one, which are still pending, so it
                      // doesn't matter that the refresh hasn't landed yet.
                      advanceStepper(row)
                    }}>
                    {stepPosition ? 'Approve & next' : 'Approve with these'}
                  </Button>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Decide a waiting address (approved or import-closed renewal whose different address no one decided yet) */}
      <Dialog open={!!deciding} onOpenChange={(o) => { if (!o) { setDeciding(null); dismissReview() } }}>
        <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Decide the new address</DialogTitle>
          </DialogHeader>
          {deciding && (
            <>
              <p className="text-sm font-medium text-foreground">{deciding.guardName} — {deciding.docLabel}</p>
              {addrFor(deciding) && (
                <RenewalAddressFields idPrefix="decide-addr" state={addrFor(deciding)!} onChange={patchAddr} onCityBusyChange={setCityBusy} onRetry={() => loadAddress(deciding)}
                  onOpenScan={() => { const row = deciding; setDeciding(null); void onPreview(row) }}
                  scanBusy={scanBusy?.id === deciding.id && scanBusy.kind === 'view'}
                  cityOptions={cityOptions} cityDegraded={cityDegraded} canAddCity={canAddCity} applyLabel="Apply the new address" keepLabel="Keep the old address" />
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" className={TAP_MD} onClick={() => { setDeciding(null); dismissReview() }}>Cancel</Button>
                <Button variant="success" className={TAP_MD} disabled={isPending || cityBusy || !addressDecisionReady(addrFor(deciding))} onClick={() => onDecide(deciding)}>
                  {isPending ? 'Saving…' : 'Save decision'}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Reject dialog */}
      <Dialog open={!!rejecting} onOpenChange={(o) => { if (!o) setRejecting(null) }}>
        <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Reject renewal</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {rejecting ? `${rejecting.guardName} — ${rejecting.docLabel}. ${rejecting.selfSubmitted
              ? 'The guard submitted this themself and will read your reason word-for-word — write it to them.'
              : 'The guard returns to the Expired list and the supervisor sees your reason.'}` : ''}
          </p>
          <div role="group" aria-label="Reason presets" className={PILL_GROUP}>
            {REJECT_PRESETS.map((p) => (
              <button key={p.label} type="button" aria-pressed={rejectReason === p.text} onClick={() => setRejectReason(p.text)} className={cn(TAP_MD, pillClass(rejectReason === p.text))}>
                {p.label}
              </button>
            ))}
          </div>
          {rejecting && rejectReason === DATE_ONLY_PRESET.text && (
            <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong">
              <AlertDescription className="text-xs text-warning-fg-strong">
                <p>
                  If the document itself is fine and only the date is wrong, <strong>Edit it instead</strong> —
                  the record gets the right date now and {rejecting.selfSubmitted ? 'the guard' : 'the supervisor'} doesn&apos;t have to resubmit.
                </p>
                <Button size="sm" variant="outline" className={cn(TAP_MD, 'mt-2')}
                  onClick={() => { const row = rejecting; setRejecting(null); setRejectReason(''); openEdit(row) }}>
                  Edit the date instead
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="reject-reason" className="sr-only">Rejection reason</Label>
            <Textarea
              id="reject-reason"
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              value={rejectReason} onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Reason (required)" rows={2}
              className={TAP_MD}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" className={TAP_MD} onClick={() => setRejecting(null)}>Cancel</Button>
            <Button variant="destructive" className={TAP_MD} disabled={isPending || !rejectReason.trim()} onClick={onReject}>
              {isPending ? 'Rejecting…' : 'Reject'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reopen dialog — undoes a rejection, mirrors the Reject dialog's
          confirm shape. No text input: nothing here needs the admin to type
          anything, just confirm what happens. */}
      <Dialog open={!!reopening} onOpenChange={(o) => { if (!o) setReopening(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reopen renewal</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {reopening ? `${reopening.guardName} — ${reopening.docLabel}. This returns the submission to the ` +
              'Pending queue for review — ' + (reopening.selfSubmitted ? "the guard's" : 'the supervisor\'s') +
              ' portal shows "Pending verification" again instead of the rejection. We still have the scan on ' +
              'file, so no new photo is needed.' : ''}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" className={TAP_MD} onClick={() => setReopening(null)}>Cancel</Button>
            <Button variant="success" className={TAP_MD} disabled={isPending} onClick={onReopen}>
              {isPending ? 'Reopening…' : 'Reopen'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
