'use client'
import { Fragment, useState, useTransition, useRef, useEffect, useMemo, type ReactNode } from 'react'
import Link from 'next/link'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Info, Phone, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { confirmAwolCase, dismissAwolCandidate, bulkConfirmAwolCases, bulkDismissAwolCandidates } from './actions'
import { RepeatAwolBadge } from '@/components/awol/RepeatAwolBadge'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import AddressEditDialog from '@/components/awol/AddressEditDialog'
import LastDutyDateDialog from '@/components/awol/LastDutyDateDialog'
import { addressCompleteness } from '@/lib/awol/address-complete'
import type { AwolTabHint } from '@/lib/awol/links'
import { rbtdStatusShortLabel } from '@/lib/movements/links'
import { diffDaysPHT } from '@/lib/datetime/pht'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { PhoneNumber } from '@/components/PhoneNumber'
import { copyAppLink } from '@/components/CopyLinkButton'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { canConfirmHold, type DmcGatePolicy } from '@/lib/awol/dmc-gate'
import {
  BUCKET_ORDER, isBulkDismissable,
  type FilingBucket, type FilingSignal,
} from '@/lib/awol/resumed-filing'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'

const PAGE_SIZE = 50

type Row = {
  id: string
  employeeId: string
  name: string
  guardCode: string
  detachment: string
  /** Optional — not yet threaded through by every caller. Guard with `?.`/`&&`
   *  before use; the DMC-hold deep-link falls back to the plain pill when absent. */
  detachmentId?: string | null
  lastDuty: string | null
  holdState: 'eligible' | 'dmc_hold' | 'no_attendance' | 'needs_attention'
  periodCode: string | null
  priorCount: number
  /** 'no_show' | 'overdue_leave' | 'status_without_case' — opaque display text. */
  detectionReason: string | null
  status: string | null
  contactNumber: string | null
  addressStreet: string | null
  addressBarangay: string | null
  addressCity: string | null
  addressPostal: string | null
  pendingRbtd: { id: string; reviewStatus: string } | null
  /** Unsigned DMC period codes when holdState === 'dmc_hold' (server-computed); null when the DMC reads failed. */
  missingPeriods?: string[] | null
  /** Resumed-filing triage, server-computed from the guard's DTR record; null when the attendance check failed
   *  (no label, no filter, never classed as resumed: a guessed label invites a wrong confirm). */
  filing: FilingSignal | null
  /** PHT day the CASE was opened (created_at) — the age anchor. */
  openedOn: string
}

type Reason = 'plain' | 'sick_leave' | 'emergency_leave'
const REASONS: { value: Reason; label: string }[] = [
  { value: 'plain', label: 'No leave' },
  { value: 'sick_leave', label: 'Sick leave' },
  { value: 'emergency_leave', label: 'Emergency leave' },
]

const FILTER_ALL = 'all' as const
type FilingFilter = typeof FILTER_ALL | FilingBucket

/** Row order WITHIN a hold-state group. The grouping itself never changes —
 *  it is the thing that tells you what is actionable. */
const SORTS = {
  last_duty: { label: 'Last duty (oldest first)', cmp: (a: Row, b: Row) => (a.lastDuty ?? '').localeCompare(b.lastDuty ?? '') },
  // The reason this exists: at 50 rows a page, the cases that have been open
  // longest — the real backlog — were buried wherever their last duty date
  // happened to fall.
  longest_open: { label: 'Longest open', cmp: (a: Row, b: Row) => a.openedOn.localeCompare(b.openedOn) },
  newest: { label: 'Newest first', cmp: (a: Row, b: Row) => b.openedOn.localeCompare(a.openedOn) },
  name: { label: 'Name (A-Z)', cmp: (a: Row, b: Row) => a.name.localeCompare(b.name) },
} as const
type SortKey = keyof typeof SORTS

/** On-screen words for the attendance buckets. BUCKET_LABEL (lib/awol/resumed-filing.ts) keeps its old words: the candidates CSV
 *  export and the bulk-dismiss audit text read it. `resumed` is deliberately a success tone, not a warning: the guard is filing
 *  attendance, which is good news about the guard and only a problem about the queue. */
const FILING_LABEL: Record<FilingBucket, string> = {
  resumed: 'Back on DTR',
  silent: 'No DTR since flagged',
  never_filed: 'Never filed DTR',
}
const FILING_TONE: Record<FilingBucket, StatusTone> = { resumed: 'success', silent: 'danger', never_filed: 'neutral' }

const FILTER_HINT: Record<FilingBucket, string> = {
  resumed: 'Filed DTR after the case was opened — almost certainly back at work. Select and dismiss.',
  silent: 'Filed up to the day this was flagged and nothing since. This is the live AWOL exposure.',
  never_filed: 'No attendance on record at all — usually assigned but never started, so a notice may be the wrong instrument.',
}

const TAB_LABEL: Record<AwolTabHint['tab'], string> = {
  review: 'Review', active: 'Active', resolved: 'Resolved',
}

const HOLD_LABEL: Record<Row['holdState'], string> = {
  eligible: 'Ready',
  dmc_hold: 'Waiting for signed DMC',
  no_attendance: 'No last duty date',
  needs_attention: 'Check detachment: no payroll period',
}

const GROUP_ORDER: Row['holdState'][] = ['eligible', 'dmc_hold', 'needs_attention', 'no_attendance']

const WARN_ALERT = 'flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong'
const WARN_TEXT = 'min-w-0 flex-1 break-words text-warning-fg-strong'
const FIELD_SELECT = 'block w-full rounded-md border border-input bg-background px-2 text-base md:text-sm'

// Humanize a DB address field key to a readable label
function humanizeAddrKey(key: string): string {
  return key.replace(/^address_/, '').replace(/_/g, ' ')
}

// Human label for a raw employees.status key (the AWOL pipeline values all
// exist in MOVEMENT_LABEL; anything else falls back to de-snake-cased text).
function statusLabel(s: string | null): string {
  return s ? (MOVEMENT_LABEL[s] ?? s.replace(/_/g, ' ')) : '—'
}

/** The main button's label wraps and the tap target stays 44 px. */
const MAIN_WRAP = cn(TAP_ALWAYS, 'h-auto whitespace-normal py-2 text-center')
/** Below `sm` the card's action row (ListCard: main | Action ··· | Details) wraps and the main button takes its own full-width row above
 *  Action / Details: next to them it had ~85 px at 390 px and ~15 px at 320 px. Tablet and desktop keep the one row. Reaches into ListCard's
 *  row by the `data-main-action` mark, so the shared component is untouched. */
const MAIN_OWN_ROW = 'max-sm:[&>div:has([data-main-action])]:flex-wrap max-sm:[&>div:has([data-main-action])>div:first-child]:basis-full'

const dmcHref = (r: Row) => `/dashboard/admin/manhour/dmc?det=${r.detachmentId}`
const detachmentHref = (r: Row) => `/dashboard/admin/clients/detachments/${r.detachmentId}`

type DlgKind = 'confirm' | 'dismiss' | 'address' | 'lastDuty'
type Main =
  | { kind: DlgKind; label: string }
  | { kind: 'link'; label: string; href: string }

/** The row's next step, first match wins (editors only). Resumed / back-to-duty come before Confirm because confirming those wastes a letter. */
function mainFor(r: Row, canEdit: boolean, policy: DmcGatePolicy): Main | null {
  if (!canEdit) return null
  if (r.lastDuty === null) return { kind: 'lastDuty', label: 'Set last duty date' }
  // Dismiss leads only for a RECENT resumption: a guard who filed a few days and went quiet again is genuinely absent (isBulkDismissable),
  // so a stale resumed row keeps Dismiss in the menu and falls through to the Confirm rung.
  if ((r.filing && isBulkDismissable(r.filing)) || r.pendingRbtd) return { kind: 'dismiss', label: 'Dismiss — not AWOL…' }
  if (canConfirmHold(r.holdState, policy) && r.detachmentId) return { kind: 'confirm', label: 'Confirm AWOL…' }
  if (r.holdState === 'dmc_hold' && r.detachmentId) return { kind: 'link', label: 'Open DMC page', href: dmcHref(r) }
  if (r.holdState === 'needs_attention' && r.detachmentId) return { kind: 'link', label: 'Open detachment', href: detachmentHref(r) }
  return null
}

/** Why Confirm is unavailable for this row, one line under the card. */
function disabledReasonFor(r: Row, policy: DmcGatePolicy): string | null {
  if (canConfirmHold(r.holdState, policy) && r.detachmentId && r.lastDuty !== null) return null
  if (r.lastDuty === null) return 'No last duty date yet'
  if (r.holdState === 'dmc_hold') {
    if (r.missingPeriods === null) return "Couldn't check which DMCs are missing"
    return r.missingPeriods?.length ? `Waiting for signed DMC: ${r.missingPeriods.join(', ')}` : HOLD_LABEL.dmc_hold
  }
  return r.holdState === 'needs_attention' ? HOLD_LABEL.needs_attention : null
}

export default function ReviewConfirmClient({
  rows,
  focusEmployeeId = null,
  tabHint = null,
  dmcGatePolicy,
  today,
  canEdit,
  sideChecksFailed = [],
}: {
  rows: Row[]
  focusEmployeeId?: string | null
  /** Where this guard's case actually lives when it's no longer on this tab
   *  (stale deep-link rescue) — computed server-side. */
  tabHint?: AwolTabHint | null
  dmcGatePolicy: DmcGatePolicy
  /** PHT today ('YYYY-MM-DD'), server-computed — caps the last-duty-date picker. */
  today: string
  /** Deployment edit right (page: canEditSection(access, 'deployment')). Hides
   *  confirm / dismiss / edit-address / set-date / selection for view-only admins; every
   *  action behind them already refuses via requireAdminSectionEdit. */
  canEdit: boolean
  /** Side checks that failed to read (attendance, earlier cases, DMCs, back-to-duty requests): their flags may be missing. */
  sideChecksFailed?: string[]
}) {
  // Triage filter. Counts come off the FULL candidate set (not the filtered
  // view) so the strip keeps reading as a breakdown of the whole queue rather
  // than collapsing to "N of N" the moment you pick a tab. With no attendance
  // result at all (the check failed) there is no strip and no filter.
  const filingKnown = rows.some((r) => r.filing)
  const [pickedFilter, setFilingFilter] = useState<FilingFilter>(FILTER_ALL)
  const filingFilter = filingKnown ? pickedFilter : FILTER_ALL
  // Name / guard-code search. 180 candidates paginated 50 at a time means
  // "has [name removed] been cleared yet?" was four page-clicks and a scan; this makes
  // it one. Matches the same two fields the CSV export carries, so what you
  // search is what you can hand someone.
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const [sortKey, setSortKey] = useState<SortKey>('last_duty')
  const filingCounts = useMemo(() => {
    const c = new Map<FilingBucket, number>()
    for (const r of rows) if (r.filing) c.set(r.filing.bucket, (c.get(r.filing.bucket) ?? 0) + 1)
    return c
  }, [rows])

  const { shownRows, groupCounts, flatRows } = useMemo(() => {
    const focused = focusEmployeeId ? rows.filter((r) => r.employeeId === focusEmployeeId) : rows
    const byBucket = filingFilter === FILTER_ALL ? focused : focused.filter((r) => r.filing?.bucket === filingFilter)
    const shown = q
      ? byBucket.filter((r) => r.name.toLowerCase().includes(q) || r.guardCode.toLowerCase().includes(q))
      : byBucket
    const counts = new Map<Row['holdState'], number>()
    const flat: Row[] = []
    for (const g of GROUP_ORDER) {
      // Sorted WITHIN the group, never across it: the hold-state grouping is
      // what tells you which rows are actionable at all, so a sort that
      // reordered groups would trade the more important signal for the lesser.
      const items = shown.filter((r) => r.holdState === g).sort(SORTS[sortKey].cmp)
      if (items.length === 0) continue
      counts.set(g, items.length)
      flat.push(...items)
    }
    return { shownRows: shown, groupCounts: counts, flatRows: flat }
  }, [rows, focusEmployeeId, filingFilter, q, sortKey])

  // Deep-linked single-guard view skips pagination entirely.
  const paginate = !focusEmployeeId
  const totalPages = Math.max(1, Math.ceil(flatRows.length / PAGE_SIZE))
  // The page number is scoped to the active filter+search. Narrowing 180 rows
  // to 12 while standing on page 3 used to land you on a clamped page with no
  // sense of having moved; keying the state to the filter makes any change to
  // the result set start at the top. Derived at render, not reset in an
  // effect, so there is no frame where the old page paints against new rows.
  const filterKey = `${filingFilter}|${q}|${sortKey}`
  const [pageState, setPageState] = useState<{ key: string; page: number }>({ key: filterKey, page: 1 })
  const page = pageState.key === filterKey ? pageState.page : 1
  const setPage = (p: number) => setPageState({ key: filterKey, page: p })
  // Clamp at render time (not in a post-paint effect) so a list that shrinks
  // — e.g. after a confirm/dismiss refresh — never paints a blank
  // frame between "page out of range" and the effect catching up.
  const currentPage = Math.min(page, totalPages)
  const listTopRef = useRef<HTMLDivElement | null>(null)
  const goToPage = (p: number) => {
    setPage(p)
    // A 50-row page turn from the bottom pager otherwise leaves you at the
    // bottom of the NEXT page, looking at its last rows.
    listTopRef.current?.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start',
    })
  }

  const pageRows = paginate ? flatRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE) : flatRows

  // Deep link: bring the linked case into view.
  useEffect(() => {
    if (!focusEmployeeId) return
    const el = listTopRef.current?.querySelector('[aria-current="true"]')
    el?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' })
  }, [focusEmployeeId])

  const safeRefresh = useSafeRefresh()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [showBulkDialog, setShowBulkDialog] = useState(false)
  const [showBulkDismiss, setShowBulkDismiss] = useState(false)

  // Row-opened dialogs: ONE instance each for the whole list, driven by this state (never one per row).
  type OpenDlg = { kind: DlgKind; row: Row }
  const [dlg, setDlg] = useState<OpenDlg | null>(null)
  // Closes only the very opening (the state object) that was handed it: the shared dialogs, and runRowAction below, close after an awaited
  // save, by which time the reviewer may have opened another guard's dialog, or the same guard's again, which "clear whatever is open"
  // (or a kind + row match) would discard with its typed input.
  const closeDlg = (opened: OpenDlg | null) => (open: boolean) => {
    if (!open && opened) setDlg((cur) => (cur === opened ? null : cur))
  }
  // A failed confirm / dismiss, shown in the box that is still open for that row.
  const [dlgErr, setDlgErr] = useState<{ rowId: string; text: string } | null>(null)
  const [confirmReason, setConfirmReason] = useState<Reason>('plain')
  // One busy guard for every row action. The ref answers synchronously; the state only paints. Only the row that took the guard releases it,
  // so a late answer for an earlier row never frees (or clears the error of) the row now being worked.
  const busyRef = useRef<string | null>(null)
  const [busyRowId, setBusyRowId] = useState<string | null>(null)
  const [, startRowTransition] = useTransition()
  // Guards still AWOL (Unverified) after a dismiss: the corrective-movement note outlives the row that was just removed.
  const [unverified, setUnverified] = useState<{ employeeId: string; name: string }[]>([])

  const openDlg = (kind: DlgKind, row: Row) => {
    setDlgErr(null)
    setConfirmReason('plain')
    setDlg({ kind, row })
  }

  function runRowAction(opened: OpenDlg, area: string, verb: string, done: string, call: () => Promise<{ ok: true; data?: { awolUnverified?: boolean } } | { ok: false; error: string }>) {
    if (busyRef.current) return
    const row = opened.row
    busyRef.current = row.id
    setBusyRowId(row.id)
    setDlgErr(null)
    startRowTransition(async () => {
      try {
        const res = await call()
        // The server answered; the action revalidates nothing, so the refresh below is the one repaint (and covers any refresh owed).
        const owed = noteServerReached()
        if (!res.ok) {
          setDlgErr({ rowId: row.id, text: res.error })
          if (owed) await safeRefresh()
          return
        }
        closeDlg(opened)(false)
        if (res.data?.awolUnverified) setUnverified((u) => [...u, { employeeId: row.employeeId, name: row.name }])
        await safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have changed
        // the case with only the response lost: fixed text in the open box, one breadcrumb, one probed refresh (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', area)
        setDlgErr({ rowId: row.id, text: actionFailureText(e, maybeDoneText(verb, done)) })
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        if (busyRef.current === row.id) { busyRef.current = null; setBusyRowId(null) }
      }
    })
  }
  const onConfirm = (opened: OpenDlg, reason: Reason) =>
    runRowAction(opened, 'awol-review:confirm', 'Confirm', 'confirmed', () => confirmAwolCase({ caseId: opened.row.id, reason }))
  const onDismiss = (opened: OpenDlg, reason: string) =>
    runRowAction(opened, 'awol-review:dismiss', 'Dismiss', 'dismissed', () => dismissAwolCandidate(opened.row.id, reason))

  // Selection is no longer confirm-shaped. Confirming needs a passable hold
  // state and a detachment; DISMISSING needs neither (dismissAwolCandidate only
  // requires the case to be open and unconfirmed), so a checkbox restricted to
  // confirmable rows would lock the owner out of clearing exactly the stale
  // dmc_hold rows this feature exists to clear. Every row is selectable; the
  // TOOLBAR decides which bulk actions that selection supports.
  const canConfirmRow = (r: Row) => canConfirmHold(r.holdState, dmcGatePolicy) && !!r.detachmentId
  const selectable = canEdit && !focusEmployeeId
  const allSelected = flatRows.length > 0 && flatRows.every((r) => selected.has(r.id))

  const toggleRow = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(flatRows.map((r) => r.id)))
  }
  // Selection survives a filter change, so resolve it against ALL rows — not
  // flatRows — or switching tabs would silently drop ids from the payload while
  // the count kept claiming them.
  const selectedRows = rows.filter((r) => selected.has(r.id))
  const selectedWithDmcHold = selectedRows.filter((r) => r.holdState === 'dmc_hold').length
  const selectedConfirmable = selectedRows.filter(canConfirmRow)
  // Mirrors the server's rule exactly (same pure helper) so the button count and
  // the toast can't disagree. The server still re-derives from a fresh read.
  const selectedDismissable = selectedRows.filter((r) => r.filing && isBulkDismissable(r.filing))
  // Chasing a batch by phone is the step between "these 12 look absent" and
  // "file the notice", and it was a per-row copy or a re-typed CSV. Tab-
  // separated so it pastes as two columns into Sheets and stays usable as
  // plain text in a chat.
  const selectedWithPhone = selectedRows.filter((r) => !!r.contactNumber)
  const copyNumbers = async () => {
    const text = selectedWithPhone.map((r) => `${r.name}\t${r.contactNumber}`).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      const missing = selected.size - selectedWithPhone.length
      toast.success(
        `Copied ${selectedWithPhone.length} number${selectedWithPhone.length === 1 ? '' : 's'}`,
        // Silence about the skipped rows would let you chase 10 of 12 and
        // never learn the other 2 had no number on file.
        missing > 0 ? { description: `${missing} selected ${missing === 1 ? 'guard has' : 'guards have'} no contact number on file.` } : undefined,
      )
    } catch {
      toast.error("Couldn't copy to the clipboard")
    }
  }

  const filtering = !!q || filingFilter !== FILTER_ALL
  const pills: { key: FilingFilter; label: string; count: number }[] = [
    { key: FILTER_ALL, label: 'All', count: rows.length },
    ...BUCKET_ORDER.map((b) => ({ key: b, label: FILING_LABEL[b], count: filingCounts.get(b) ?? 0 })),
  ]
  const rowsBusy = busyRowId !== null

  return (
    // The bottom pad is reserved only while the floating bar is up, so the
    // last row and the pager stay reachable underneath it.
    <div className={`space-y-4 ${selected.size > 0 ? 'pb-24' : ''}`}>
      {dmcGatePolicy === 'warn_only' && (
        <Alert className={WARN_ALERT}>
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className={WARN_TEXT}>
            <span className="font-semibold">DMC gate is in warn-only mode</span> — cases with
            unsigned DMCs can be confirmed. Every such confirm records the missing periods.
          </AlertDescription>
          <Button variant="outline" asChild className={TAP_MD}>
            <Link href="/dashboard/admin/deployment/awol-notices/settings" className={TAP_MD}>Manage in Settings</Link>
          </Button>
        </Alert>
      )}

      {/* A side check that could not be read: the list still shows, its flags may be missing */}
      {sideChecksFailed.length > 0 && (
        <Alert className={WARN_ALERT}>
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className={WARN_TEXT}>
            Couldn&apos;t check: {sideChecksFailed.join(', ')}. Those flags may be missing.
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
            Retry
          </Button>
        </Alert>
      )}

      {unverified.map((u) => (
        <Alert key={u.employeeId} className={WARN_ALERT}>
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className={WARN_TEXT}>
            <span className="font-semibold">Note:</span> {u.name} is still AWOL (Unverified) from
            the leave sweep — file a corrective movement to restore their status.
          </AlertDescription>
          <Button variant="outline" asChild className={TAP_MD}>
            <Link href={`/dashboard/admin/deployment/guard-movement?new=${u.employeeId}`} className={TAP_MD}>File corrective movement →</Link>
          </Button>
        </Alert>
      ))}

      {/* Triage filter — splits the queue by what the DTR record says. The
          detection sweep opens cases but only a status CHANGE closes them, so
          guards who quietly went back to filing pile up here forever and bury
          the real exposure. */}
      {!focusEmployeeId && rows.length > 0 && filingKnown && (
        <div className="space-y-1.5">
          <div role="group" aria-label="Filter candidates by attendance" className="flex w-fit max-w-full flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
            {pills.map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => setFilingFilter(pill.key === filingFilter ? FILTER_ALL : pill.key)}
                aria-pressed={filingFilter === pill.key}
                disabled={pill.count === 0 && filingFilter !== pill.key}
                className={cn(
                  TAP_MD,
                  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-40',
                  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  filingFilter === pill.key ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                {pill.label}
                <span className="ml-1.5 tabular-nums opacity-70">{pill.count}</span>
              </button>
            ))}
          </div>
          {filingFilter !== FILTER_ALL && (
            <p className="text-xs text-muted-foreground">{FILTER_HINT[filingFilter]}</p>
          )}
        </div>
      )}

      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          {!focusEmployeeId && rows.length > 0 && (
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name or guard code"
              aria-label="Search candidates by name or guard code"
              className={cn('w-full sm:w-56', TAP_MD)}
            />
          )}
          {!focusEmployeeId && rows.length > 0 && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="sr-only sm:not-sr-only">Sort</span>
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as SortKey)}
                aria-label="Sort candidates within each group"
                className={cn(FIELD_SELECT, 'w-auto', TAP_SELECT_MD)}
              >
                {(Object.keys(SORTS) as SortKey[]).map((k) => (
                  <option key={k} value={k}>{SORTS[k].label}</option>
                ))}
              </select>
            </label>
          )}
          {flatRows.length > 0 && selectable && (
            <label className={cn('flex cursor-pointer items-center gap-2 text-xs text-muted-foreground', TAP_MD)}>
              {/* tap-ok: the wrapping <label> is the 44px target below md */}
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAll}
                className="rounded border-input"
              />
              {/* "in view" used to mean "all 180 matching" while 50 were on
                  screen. Name the number it actually selects. */}
              Select all {flatRows.length} matching
            </label>
          )}
        </div>
        <ExportCsvButton
          exportPath="/dashboard/admin/deployment/awol-notices/export"
          label="Export candidates CSV"
        />
      </div>

      {/* Deep-link banner */}
      {focusEmployeeId && (
        <Alert className="flex flex-wrap items-center gap-3 border-info-fg/30 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">Showing the case linked from a movement.</AlertDescription>
          <Button variant="outline" asChild className={TAP_MD}>
            <Link href="/dashboard/admin/deployment/awol-notices" className={TAP_MD}>Show all</Link>
          </Button>
        </Alert>
      )}

      {pageRows.length > 0 && (
        <div className="space-y-2" ref={listTopRef}>
          {pageRows.map((r, i) => {
            const showHeader = i === 0 || r.holdState !== pageRows[i - 1].holdState
            const focus = r.employeeId === focusEmployeeId
            return (
              <Fragment key={r.id}>
                {showHeader && (
                  <h2 className="mb-1 mt-4 text-sm font-semibold text-muted-foreground first:mt-0">
                    {HOLD_LABEL[r.holdState]}{' '}
                    {/* The group total is the honest number, but printing it
                        alone above 50 of 118 rows reads as a count of what is
                        underneath. Say both whenever they differ. */}
                    <span className="font-normal">
                      ({(() => {
                        const total = groupCounts.get(r.holdState) ?? 0
                        const here = pageRows.filter((p) => p.holdState === r.holdState).length
                        return here < total ? `${here} of ${total}` : `${total}`
                      })()})
                    </span>
                  </h2>
                )}
                <div aria-current={focus ? 'true' : undefined} className="flex items-start gap-1">
                  {selectable && (
                    <label className={cn(TAP_ICON_ALWAYS, 'flex shrink-0 cursor-pointer items-center justify-center')}>
                      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                      <input
                        type="checkbox"
                        checked={selected.has(r.id)}
                        onChange={() => toggleRow(r.id)}
                        aria-label={`Select ${r.name}`}
                        className="rounded border-input"
                      />
                    </label>
                  )}
                  <div className="min-w-0 flex-1">
                    <CaseCard
                      row={r}
                      focus={focus}
                      dmcGatePolicy={dmcGatePolicy}
                      today={today}
                      canEdit={canEdit}
                      busy={rowsBusy}
                      onOpen={openDlg}
                    />
                  </div>
                </div>
              </Fragment>
            )
          })}
        </div>
      )}

      {paginate && flatRows.length > PAGE_SIZE && (
        <div className="overflow-hidden rounded-lg border">
          <PaginationFooter
            page={currentPage}
            perPage={PAGE_SIZE}
            total={flatRows.length}
            prevHref={currentPage > 1 ? `p${currentPage - 1}` : null}
            nextHref={currentPage < totalPages ? `p${currentPage + 1}` : null}
            perPageOptions={[PAGE_SIZE]}
            onPerPageChange={() => {}}
            onPageSelect={goToPage}
            onNavigate={(href) => goToPage(Number(href.slice(1)))}
          />
        </div>
      )}

      {shownRows.length === 0 && (
        <div className="rounded-lg border bg-card">
          {!focusEmployeeId && filtering ? (
            // Distinguishing these matters: "No candidates right now" under an
            // active search reads as an empty QUEUE, which is the opposite of
            // the truth and stops the reader looking.
            <EmptyState
              kind="no-match"
              message="No candidates match this filter."
              onClearFilters={() => { setQuery(''); setFilingFilter(FILTER_ALL) }}
            />
          ) : (
            <EmptyState
              kind="nothing-yet"
              message={focusEmployeeId ? (
                <>
                  No unconfirmed AWOL case for this guard.
                  {tabHint && (
                    <>
                      {' '}Their case is on the <span className="font-medium">{TAB_LABEL[tabHint.tab]}</span> tab.{' '}
                      {/* tap-ok: inline link mid-sentence in the empty-state paragraph */}
                      <Link href={tabHint.href} className="font-medium text-link underline">View it →</Link>
                    </>
                  )}
                </>
              ) : 'No AWOL candidates right now.'}
            />
          )}
        </div>
      )}

      {/* Floating selection bar — matches components/admin/queue-page/
          BulkActionBar's positioning. The actions themselves stay local: this
          page's two bulk dialogs carry domain evidence the generic bar has no
          slot for (the per-row DTR date that justifies each dismissal, and the
          leave-reason dropdown a confirm needs), and routing them through the
          shared bar's generic reason textarea would drop exactly the evidence
          that makes a 39-case dismissal safe to press. */}
      {selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pointer-events-none">
          <div className="pointer-events-auto w-full max-w-3xl rounded-lg border bg-card px-3 py-2.5 shadow-lg">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-sm font-medium">{selected.size} selected</span>
              <div className="flex items-center gap-2 flex-wrap">
                {/* Confirm stays gated on every selected row being confirmable —
                    a partial bulk confirm would file movements for some and
                    silently skip others. */}
                {canEdit && selectedConfirmable.length === selected.size && (
                  <Button type="button" onClick={() => setShowBulkDialog(true)} className={TAP_MD}>
                    Confirm {selected.size} selected…
                  </Button>
                )}
                {canEdit && selectedDismissable.length > 0 && (
                  <Button type="button" variant="outline" onClick={() => setShowBulkDismiss(true)} className={TAP_MD}>
                    Dismiss {selectedDismissable.length} resumed…
                  </Button>
                )}
                {selectedWithPhone.length > 0 && (
                  <Button type="button" variant="outline" onClick={copyNumbers} className={TAP_MD}>
                    Copy {selectedWithPhone.length} number{selectedWithPhone.length === 1 ? '' : 's'}
                  </Button>
                )}
                <Button type="button" variant="ghost" onClick={() => setSelected(new Set())} className={TAP_MD}>
                  Clear
                </Button>
              </div>
            </div>
            {canEdit && selectedConfirmable.length !== selected.size && (
              <p className="mt-1.5 text-xs text-muted-foreground">
                {selected.size - selectedConfirmable.length} of {selected.size} can&apos;t be confirmed
                {dmcGatePolicy === 'strict' ? ' (on hold)' : ''} — dismiss or clear the hold first.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Row dialogs — one instance each, for whichever row opened it */}
      {dlg?.kind === 'address' && (
        <AddressEditDialog
          open
          onOpenChange={closeDlg(dlg)}
          employeeId={dlg.row.employeeId}
          guardName={dlg.row.name}
          initial={{
            street: dlg.row.addressStreet ?? '',
            barangay: dlg.row.addressBarangay ?? '',
            city: dlg.row.addressCity ?? '',
            postalCode: dlg.row.addressPostal ?? '',
          }}
          onSaved={() => { void safeRefresh() }}
        />
      )}
      {dlg?.kind === 'lastDuty' && (
        <LastDutyDateDialog
          open
          onOpenChange={closeDlg(dlg)}
          caseId={dlg.row.id}
          guardName={dlg.row.name}
          initial={dlg.row.lastDuty ?? ''}
          max={today}
          onSaved={() => { void safeRefresh() }}
        />
      )}
      {dlg?.kind === 'dismiss' && (
        <DismissCaseDialog
          key={dlg.row.id}
          open
          onOpenChange={closeDlg(dlg)}
          row={dlg.row}
          pending={busyRowId === dlg.row.id}
          error={dlgErr?.rowId === dlg.row.id ? dlgErr.text : null}
          onSubmit={(reason) => onDismiss(dlg, reason)}
        />
      )}
      <ConfirmActionDialog
        open={dlg?.kind === 'confirm'}
        onOpenChange={closeDlg(dlg)}
        title={dlg ? `Confirm AWOL for ${dlg.row.name}?` : ''}
        description="Files an AWOL Confirmed movement and starts the notice sequence. Supervisors are notified per site."
        confirmLabel="Confirm AWOL"
        pendingLabel="Confirming…"
        pending={!!dlg && busyRowId === dlg.row.id}
        onConfirm={() => { if (dlg) onConfirm(dlg, confirmReason) }}
      >
        {dlg && (
          <div className="space-y-3">
            <label className="block text-sm">
              <span className="text-muted-foreground">Reason</span>
              <select
                value={confirmReason}
                onChange={(e) => setConfirmReason(e.target.value as Reason)}
                className={cn(FIELD_SELECT, 'mt-1', TAP_SELECT_MD)}
              >
                {REASONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            {dlg.row.holdState === 'dmc_hold' && (
              <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong">
                <span className="font-semibold">Confirming without a signed DMC.</span>{' '}
                {dlg.row.missingPeriods === null
                  ? "Couldn't check which DMCs are missing; they are recorded when you confirm."
                  : `${dlg.row.name} has unsigned DMC${dlg.row.missingPeriods?.length === 1 ? '' : 's'} for ${dlg.row.missingPeriods?.length ? dlg.row.missingPeriods.join(', ') : 'the covering period'}.`}{' '}
                The warn-only policy allows this; the missing periods will be recorded on the confirm.
              </p>
            )}
            {dlgErr?.rowId === dlg.row.id && <p role="alert" className="text-xs text-danger-fg">{dlgErr.text}</p>}
          </div>
        )}
      </ConfirmActionDialog>

      <BulkConfirmDialog
        open={showBulkDialog}
        onOpenChange={setShowBulkDialog}
        count={selected.size}
        dmcHoldCount={selectedWithDmcHold}
        onDone={() => {
          setSelected(new Set())
          void safeRefresh()
        }}
        caseIds={Array.from(selected)}
      />

      <BulkDismissDialog
        open={showBulkDismiss}
        onOpenChange={setShowBulkDismiss}
        rows={selectedDismissable}
        notDismissable={selected.size - selectedDismissable.length}
        onDone={() => {
          setSelected(new Set())
          void safeRefresh()
        }}
      />
    </div>
  )
}

/**
 * Single-case dismissal. Replaces a `window.prompt`, which could not render
 * the backfill warning as anything but plain text, validated the reason only
 * after the box had already closed, and on iOS is a system sheet with no
 * relation to the page it interrupts.
 *
 * The reason is required (≥3 chars, same rule the server enforces) and the
 * submit button stays disabled until it is met, so the failure is visible
 * before the click rather than as an error afterwards.
 */
function DismissCaseDialog({ open, onOpenChange, row, pending, error, onSubmit }: {
  open: boolean
  onOpenChange: (v: boolean) => void
  row: Row
  pending: boolean
  error: string | null
  onSubmit: (reason: string) => void
}) {
  const [reason, setReason] = useState('')
  const trimmed = reason.trim()
  const tooShort = trimmed.length < 3
  const willRedetect = row.detectionReason === 'status_without_case'

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (pending) return
        onOpenChange(v)
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Dismiss {row.name} — not AWOL</DialogTitle>
          <DialogDescription>
            Closes this candidate without filing a movement or sending a notice. The reason is
            recorded on the case.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {willRedetect && (
            <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong">
              This guard&rsquo;s status is still <span className="font-semibold">{statusLabel(row.status)}</span>.
              The case will be re-detected tomorrow unless the status is corrected with a movement.
            </p>
          )}
          <label className="block text-sm">
            <span className="text-muted-foreground">Reason for dismissing</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              autoFocus
              placeholder="e.g. resigned in person on 12 Aug, clearance signed"
              className="mt-1 block w-full rounded-md border border-input bg-background px-2 py-1.5 text-base sm:text-sm min-h-[44px]"
            />
          </label>
          {tooShort && trimmed.length > 0 && (
            <p className="text-xs text-muted-foreground">At least 3 characters.</p>
          )}
          {pending && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground">Dismissing…</p>
          )}
          {error && <p role="alert" className="text-xs text-danger-fg">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending} className={TAP_MD}>
            Cancel
          </Button>
          <Button type="button" onClick={() => onSubmit(trimmed)} disabled={pending || tooShort} className={TAP_MD}>
            {pending ? 'Dismissing…' : 'Dismiss case'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BulkDismissDialog({ open, onOpenChange, rows, notDismissable, onDone }: {
  open: boolean
  onOpenChange: (v: boolean) => void
  rows: Row[]
  /** Selected rows the rule won't dismiss — surfaced so the owner isn't left
   *  wondering why the number in the dialog is smaller than their selection. */
  notDismissable: number
  onDone: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const count = rows.length

  const submit = () => {
    setErr(null)
    start(async () => {
      try {
        const res = await bulkDismissAwolCandidates(rows.map((r) => r.id))
        // The server answered. The action revalidates nothing: an ok result is repainted by onDone (the caller's probed refresh), a returned
        // error runs only a refresh an earlier rejected attempt left owed.
        const owed = noteServerReached()
        if (!res.ok) { setErr(res.error); if (owed) void safeRefresh(); return }
        const { dismissed, skipped, failed } = res.data
        const parts = [`${dismissed} dismissed`]
        if (skipped.length) parts.push(`${skipped.length} skipped`)
        if (failed.length) parts.push(`${failed.length} failed`)
        const detail = [
          ...skipped.slice(0, 3).map((s) => `${s.key}: ${s.reason}`),
          ...failed.slice(0, 3).map((f) => `${f.key}: ${f.error}`),
        ].join(' · ')
        ;(failed.length ? toast.warning : toast.success)(`Bulk dismiss: ${parts.join(', ')}.`, detail ? { description: detail } : undefined)
        onOpenChange(false)
        onDone()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have dismissed
        // some cases with only the response lost: fixed text in the open dialog, one breadcrumb, one probed refresh (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-review:bulk-dismiss')
        setErr(actionFailureText(e, maybeDoneText('Bulk dismiss', 'applied')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!pending) onOpenChange(v) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Dismiss {count} resumed candidate{count === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            These guards have filed DTR since their case was opened, so they are not AWOL.
            Dismissing closes each case as <span className="font-medium">cleared</span> and writes an
            audit row quoting the attendance date. No movement is filed and no notice goes out.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <ul className="max-h-56 overflow-y-auto rounded-md border divide-y text-xs">
            {rows.map((r) => (
              <li key={r.id} className="flex items-baseline justify-between gap-3 px-2.5 py-1.5">
                <span>
                  {r.name} <span className="text-muted-foreground">{r.guardCode}</span>
                </span>
                <span className="shrink-0 tabular-nums text-success-fg">
                  DTR {r.filing?.lastPresent}
                </span>
              </li>
            ))}
          </ul>
          {notDismissable > 0 && (
            <p className="rounded-md border bg-muted px-3 py-2 text-xs text-muted-foreground">
              <span className="font-semibold">{notDismissable}</span> other selected
              {notDismissable === 1 ? ' row is' : ' rows are'} not covered — they have no attendance
              since the case was opened, or resumed too long ago to auto-dismiss. Dismiss those individually
              after checking them.
            </p>
          )}
          {pending && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
              Dismissing {count} case{count === 1 ? '' : 's'}…
            </p>
          )}
          {err && <p role="alert" className="text-xs text-danger-fg">{err}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending} className={TAP_MD}>
            Cancel
          </Button>
          <Button type="button" onClick={submit} disabled={pending || count === 0} className={TAP_MD}>
            {pending ? 'Dismissing…' : `Dismiss ${count} case${count === 1 ? '' : 's'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function BulkConfirmDialog({
  open,
  onOpenChange,
  count,
  dmcHoldCount,
  caseIds,
  onDone,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  count: number
  dmcHoldCount: number
  caseIds: string[]
  onDone: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [reason, setReason] = useState<Reason>('plain')
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)

  const submit = () => {
    setErr(null)
    start(async () => {
      try {
        const res = await bulkConfirmAwolCases(caseIds, reason)
        const owed = noteServerReached() // as in BulkDismissDialog: ok is repainted by onDone, a returned error refreshes only when one is owed
        if (!res.ok) { setErr(res.error); if (owed) void safeRefresh(); return }
        const { confirmed, skipped, failed } = res.data
        const parts = [`${confirmed} confirmed`]
        if (skipped.length) parts.push(`${skipped.length} skipped`)
        if (failed.length) parts.push(`${failed.length} failed`)
        const detail = [...skipped.slice(0, 3).map((s) => `${s.key}: ${s.reason}`), ...failed.slice(0, 3).map((f) => `${f.key}: ${f.error}`)].join(' · ')
        ;(failed.length ? toast.warning : toast.success)(`Bulk confirm: ${parts.join(', ')}.`, detail ? { description: detail } : undefined)
        onOpenChange(false)
        onDone()
      } catch (e) {
        // As in BulkDismissDialog: fixed text, one breadcrumb, one probed refresh (the files may have been confirmed), none when signed out.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-review:bulk-confirm')
        setErr(actionFailureText(e, maybeDoneText('Bulk confirm', 'applied')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!pending) onOpenChange(v) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirm {count} AWOL case{count === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            Files an AWOL Confirmed movement for every selected guard and starts their notice
            sequence. Supervisors are notified per site.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-sm">
            <span className="text-muted-foreground">Reason (applies to all selected)</span>
            <select
              value={reason}
              onChange={(e) => setReason(e.target.value as Reason)}
              className={cn(FIELD_SELECT, 'mt-1', TAP_SELECT_MD)}
            >
              {REASONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          {dmcHoldCount > 0 && (
            <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg-strong">
              <span className="font-semibold">{dmcHoldCount} of {count}</span> selected case{dmcHoldCount === 1 ? ' has' : 's have'} unsigned
              DMCs (warn-only policy active). The missing periods will be recorded on each confirm.
            </p>
          )}
          {pending && (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
              Confirming {count} case{count === 1 ? '' : 's'} — this can take a minute…
            </p>
          )}
          {err && <p role="alert" className="text-xs text-danger-fg">{err}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending} className={TAP_MD}>
            Cancel
          </Button>
          <Button type="button" onClick={submit} disabled={pending || count === 0} className={TAP_MD}>
            {pending ? 'Confirming…' : `Confirm ${count} case${count === 1 ? '' : 's'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The attendance verdict, as words.
 *
 * This is the whole point of the feature: an admin looking at a 3-month-old
 * candidate has no way to tell, from the row alone, whether the guard is
 * genuinely gone or has been clocking in the whole time. The date is always
 * shown — "Back on DTR" with no date would be an assertion the reader can't
 * check, and the date is what they'd go looking for next.
 */
function filingExplanation(filing: FilingSignal): string {
  if (filing.bucket === 'resumed') {
    return isBulkDismissable(filing)
      ? `Filed DTR on ${filing.lastPresent}, ${filing.daysAfterDetection} day(s) after this case was opened. The case was never closed because no status movement was filed.`
      : `Filed DTR on ${filing.lastPresent}, ${filing.daysAfterDetection} day(s) after this case was opened — but that was ${filing.daysSinceLastPresent} day(s) ago, so they may be absent again. Excluded from bulk dismiss; review individually.`
  }
  if (filing.bucket === 'silent') {
    return `Last DTR present day was ${filing.lastPresent}, on or before the day this case was opened. ${filing.daysSinceLastPresent} day(s) with no attendance — this is live AWOL exposure.`
  }
  return 'No DTR present record at all, ever. Usually a guard who was assigned but never started — check the assignment before sending a notice.'
}

function filingChipText(filing: FilingSignal): { text: string; stale: boolean } {
  if (filing.bucket === 'resumed') {
    return { text: `${FILING_LABEL.resumed} — DTR ${filing.lastPresent}`, stale: !isBulkDismissable(filing) }
  }
  if (filing.bucket === 'silent') {
    return { text: `${FILING_LABEL.silent} · last ${filing.lastPresent}`, stale: false }
  }
  return { text: FILING_LABEL.never_filed, stale: false }
}

/** One ordered chip list per case: the card itself shows the first two, the rest go to Details. */
function rowChips(row: Row, addrMailable: boolean): ReactNode[] {
  const chips: ReactNode[] = []
  if (row.filing) {
    const { text, stale } = filingChipText(row.filing)
    chips.push(<StatusChip key="filing" tone={FILING_TONE[row.filing.bucket]}>{text}{stale && ' · stale'}</StatusChip>)
  }
  if (row.priorCount >= 1) chips.push(<RepeatAwolBadge key="repeat" priorCount={row.priorCount} />)
  if (row.pendingRbtd) {
    chips.push(
      <Link
        key="rbtd"
        href={`/dashboard/admin/deployment/guard-movement/${row.pendingRbtd.id}`}
        title="This guard has already filed to return to duty — confirming now likely wastes a letter, and the case will auto-close when the request is approved."
        className={cn(TAP_ALWAYS, 'inline-flex items-center')}
      >
        <StatusChip tone="warning" icon="attention">Back-to-duty request</StatusChip>
      </Link>,
    )
  }
  if (row.detectionReason === 'status_without_case') {
    chips.push(
      <span key="adopted" title="Added by the no-case check — this guard's status was set without a case, so no letters were ever tracked. Sequence restarts at the 1st notice.">
        <StatusChip tone="info">Added by the no-case check</StatusChip>
      </span>,
    )
  }
  if (!addrMailable) chips.push(<StatusChip key="addr" tone="warning" icon="attention">No mailing address</StatusChip>)
  return chips
}

function CaseCard({ row, focus, dmcGatePolicy, today, canEdit, busy, onOpen }: {
  row: Row
  focus: boolean
  dmcGatePolicy: DmcGatePolicy
  /** PHT today ('YYYY-MM-DD'), server-computed. */
  today: string
  /** Deployment edit right: false hides every mutating control on the row. */
  canEdit: boolean
  /** A row action is in flight: the controls that call the server wait. */
  busy: boolean
  onOpen: (kind: DlgKind, row: Row) => void
}) {
  const daysOpen = diffDaysPHT(row.openedOn, today)
  const addr = addressCompleteness({
    address_street: row.addressStreet,
    address_barangay: row.addressBarangay,
    address_city: row.addressCity,
    address_postal_code: row.addressPostal,
  })
  const main = mainFor(row, canEdit, dmcGatePolicy)
  const chips = rowChips(row, addr.mailable)
  const onHold = row.holdState === 'dmc_hold' || row.holdState === 'needs_attention'
  const reason = disabledReasonFor(row, dmcGatePolicy)

  const mainButton = main && (
    main.kind === 'link' ? (
      <Button asChild className={MAIN_WRAP}>
        <Link href={main.href} aria-label={`${main.label} for ${row.name}`} data-main-action className={MAIN_WRAP}>{main.label}</Link>
      </Button>
    ) : (
      <Button
        type="button"
        aria-label={`${main.label} for ${row.name}`}
        data-main-action
        disabled={busy}
        onClick={() => onOpen(main.kind as DlgKind, row)}
        className={MAIN_WRAP}
      >
        {main.label}
      </Button>
    )
  )

  const item = (kind: DlgKind) => (e: Event) => { e.preventDefault(); onOpen(kind, row) }
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" aria-label={`Action ··· for ${row.name}`} className={TAP_ALWAYS}>
          Action ···
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {canEdit && canConfirmHold(row.holdState, dmcGatePolicy) && row.detachmentId && row.lastDuty !== null && (
          <DropdownMenuItem disabled={busy} onSelect={item('confirm')}>Confirm AWOL…</DropdownMenuItem>
        )}
        {canEdit && <DropdownMenuItem disabled={busy} onSelect={item('dismiss')}>Dismiss — not AWOL…</DropdownMenuItem>}
        {canEdit && <DropdownMenuItem onSelect={item('address')}>Edit mailing address</DropdownMenuItem>}
        {canEdit && row.lastDuty === null && <DropdownMenuItem onSelect={item('lastDuty')}>Set last duty date</DropdownMenuItem>}
        {canEdit && onHold && row.detachmentId && (
          <DropdownMenuItem asChild>
            <Link href={row.holdState === 'dmc_hold' ? dmcHref(row) : detachmentHref(row)} className={TAP_ALWAYS}>
              {row.holdState === 'dmc_hold' ? 'Open DMC page' : 'Open detachment'}
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => copyAppLink(`/dashboard/admin/deployment/awol-notices?employeeId=${row.employeeId}`, 'Case link')}>
          Copy case link
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const missingAddr = addr.missing.map(humanizeAddrKey).join(', ')
  return (
    <ListCard
      className={cn(MAIN_OWN_ROW, focus && 'bg-info-bg ring-2 ring-info-fg/40')}
      name={row.name}
      code={row.guardCode}
      nameAction={row.contactNumber ? (
        <a
          href={`tel:${row.contactNumber.replace(/[^\d+]/g, '')}`}
          aria-label={`Call ${row.name}`}
          className={cn(TAP_ICON_ALWAYS, 'inline-flex shrink-0 items-center justify-center rounded-md border text-link')}
        >
          <Phone className="size-4" aria-hidden="true" />
        </a>
      ) : undefined}
      chips={chips.length === 0 ? [] : chips.length === 1 ? [chips[0]] : [chips[0], chips[1]]}
      fact={(
        <>
          {row.detachment} · Last duty {row.lastDuty ?? '—'} · Open{' '}
          {/* Age of the CASE, not of the absence — this is what "Longest open" sorts on, and without it the sort reorders rows for
              reasons the reader can't see. Bolded past 60 days: at that point the notice sequence should long since have finished. */}
          <span className={daysOpen >= 60 ? 'font-semibold text-foreground' : undefined} title={`Case opened ${row.openedOn}`}>
            {daysOpen} day{daysOpen === 1 ? '' : 's'}
          </span>
        </>
      )}
      mainAction={mainButton || undefined}
      menu={menu}
      disabledReason={reason}
      details={[
        ...(chips.length > 2 ? [{ id: 'flags', label: 'More flags', value: <span className="flex flex-wrap items-center gap-2">{chips.slice(2)}</span> }] : []),
        ...(row.filing ? [{ id: 'attendance', label: 'Attendance', value: filingExplanation(row.filing) }] : []),
        ...(row.contactNumber ? [{ id: 'phone', label: 'Phone', value: <PhoneNumber value={row.contactNumber} compact className={TAP_MD} /> }] : []),
        {
          id: 'address',
          label: 'Mailing address',
          value: addr.mailable && addr.missing.length === 0
            ? [row.addressStreet, row.addressBarangay, row.addressCity, row.addressPostal].filter(Boolean).join(', ')
            : (
              <span className="text-warning-fg-strong">
                Incomplete: {missingAddr || 'no address on file'}
              </span>
            ),
        },
        { id: 'status', label: 'Status', value: statusLabel(row.status) },
        // Every held row names its unsigned periods here, whatever the policy or the viewer's edit right (the reason line and the Confirm box
        // do not always show them).
        ...(row.holdState === 'dmc_hold' ? [{
          id: 'missing-dmc',
          label: 'Unsigned DMC periods',
          value: row.missingPeriods === null ? "Couldn't check" : row.missingPeriods?.length ? row.missingPeriods.join(', ') : 'None found',
        }] : []),
        { id: 'period', label: 'Period', value: row.periodCode },
        { id: 'opened', label: 'Case opened on', value: row.openedOn },
        ...(row.pendingRbtd ? [{ id: 'rbtd', label: 'Back-to-duty request', value: rbtdStatusShortLabel(row.pendingRbtd.reviewStatus) }] : []),
      ]}
    />
  )
}
