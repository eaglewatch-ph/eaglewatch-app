'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import Link from 'next/link'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { Info, Loader2, TriangleAlert } from 'lucide-react'
import { useUrlDraft } from '@/lib/use-url-draft'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import DisciplineCaseChip from '@/components/awol/DisciplineCaseChip'
import MarkReturnedDialog from '@/components/awol/MarkReturnedDialog'
import FileDisciplineDialog from '@/components/awol/FileDisciplineDialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import type { AwolTabHint } from '@/lib/awol/links'
import { rbtdStatusShortLabel } from '@/lib/movements/links'
import { setNoticeDelivery, uploadNoticeProof, getNoticeProofUrl, cancelNoticeRemail } from '../actions'
import { getSignedLetterUrl } from '../batch/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useAwaitFreshRows } from '@/lib/ui/use-refresh-lock'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'
import ResolvedRowActions, {
  canFileDiscipline, RESOLVED_BASE_PATH, type OnRowAction, type RowActionKind,
} from './ResolvedRowActions'

/** A SENT notice on a closed case (plain data — this crosses the
 *  Server→Client boundary from page.tsx, so string keys only, no functions). */
export type ResolvedNoticeItem = {
  id: string
  sequence: number
  dateSent: string | null
  deliveryStatus: string | null
  returnedReason: string | null
  returnedResolution: string | null
  proofPath: string | null
  pdfPath: string | null
}

export type ResolvedRow = {
  id: string
  employeeId: string
  name: string
  guardCode: string
  detachment: string
  outcome: string | null
  confirmedAt: string | null
  lastDuty: string | null
  closedAt: string | null
  closingMovementLabel: string | null
  closingMovementDate: string | null
  rbtd: { id: string; reviewStatus: string } | null
  /** SENT notices for this case, sorted by sequence — drives the Delivery
   *  column chips and the per-notice menu actions. */
  noticeItems: ResolvedNoticeItem[]
  /** Linked IAS discipline case, if one has been filed for this AWOL case. */
  linkedIas: { id: string; blotterCaseNo: string } | null
}

const OUTCOME_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'returned', label: 'Returned to duty' },
  { value: 'cleared', label: 'Cleared' },
  { value: 'permanent', label: 'Permanent AWOL' },
]

const OUTCOME_LABEL: Record<string, string> = { returned: 'Returned to duty', cleared: 'Cleared', permanent: 'Permanent AWOL' }

const TAB_LABEL: Record<AwolTabHint['tab'], string> = {
  review: 'Review',
  active: 'Active',
  resolved: 'Resolved',
}

const ORDINALS = ['1st', '2nd', '3rd', '4th']
const ordinal = (n: number) => ORDINALS[n - 1] ?? `Notice ${n}`

/** The main button's label wraps and the tap target stays 44 px on a phone; in the table's pinned Actions cell the button shrinks and wraps
 *  instead of running past the cell into the Delivery column. */
const MAIN_WRAP = cn(TAP_MD, 'h-auto whitespace-normal py-2 text-center md:min-h-9 md:min-w-0 md:shrink md:py-1')
/** Below `sm` the card's action row (ListCard: main | Action ··· | Details) wraps and the main button takes its own full-width row above
 *  Action / Details, as on AWOL Review. Reaches into ListCard's row by the `data-main-action` mark, so the shared component is untouched. */
const MAIN_OWN_ROW = 'max-sm:[&>div:has([data-main-action])]:flex-wrap max-sm:[&>div:has([data-main-action])>div:first-child]:basis-full'

function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function OutcomeChip({ outcome }: { outcome: string | null }) {
  if (!outcome) return <span className="text-muted-foreground">—</span>
  const lower = outcome.toLowerCase()
  const tone: StatusTone = lower === 'returned' ? 'success' : lower === 'permanent' ? 'danger' : 'neutral'
  return <StatusChip tone={tone}>{OUTCOME_LABEL[lower] ?? outcome}</StatusChip>
}

/** Per-notice delivery state. A closed case's returned letter is terminal (never re-enters the follow-up queue), so it
 *  reads as a plain danger chip; a post-closure outcome can still be recorded against it from the menu. */
function deliveryState(notice: ResolvedNoticeItem): { tone: StatusTone; icon?: 'attention'; label: string } {
  if (notice.deliveryStatus === 'returned' && notice.returnedResolution === 'remail_queued') {
    // A rider was queued, then the case closed before the batch went out — the rider is inert on a closed case but still
    // blocks delivery edits until cancelled from the menu's "Cancel queued re-mail…".
    return { tone: 'warning', icon: 'attention', label: 'Returned — re-mail queued' }
  }
  if (notice.deliveryStatus === 'returned' && notice.returnedResolution == null) return { tone: 'danger', label: 'Returned — case closed' }
  if (notice.deliveryStatus === 'delivered') return { tone: 'success', label: 'Delivered' }
  if (notice.returnedResolution === 'acknowledged') return { tone: 'neutral', label: 'Stopped chasing' }
  if (notice.returnedResolution === 'remailed') return { tone: 'info', label: 'Re-mailed' }
  return { tone: 'info', label: 'Mailed' }
}

function NoticeDeliveryChip({ notice }: { notice: ResolvedNoticeItem }) {
  const d = deliveryState(notice)
  return <StatusChip tone={d.tone} icon={d.icon}>{ordinal(notice.sequence)}: {d.label}</StatusChip>
}

type MainAction = { kind: RowActionKind; label: string; noticeId?: string }

/** The row's next step, first match wins. Editors: the latest letter went out with no result → Mark delivered…; permanent AWOL with no
 *  discipline case → File discipline case…; else View letter. Viewers: View letter. Every step is an item the menu already offers
 *  under the same gate. */
function mainActionFor(row: ResolvedRow, canEdit: boolean, disciplineCheckFailed: boolean): MainAction | null {
  if (canEdit) {
    const latest = row.noticeItems[row.noticeItems.length - 1]
    if (latest && latest.deliveryStatus !== 'delivered' && latest.deliveryStatus !== 'returned') {
      return { kind: 'markDelivered', label: 'Mark delivered…', noticeId: latest.id }
    }
    if (canFileDiscipline(row, canEdit, disciplineCheckFailed)) return { kind: 'discipline', label: 'File discipline case…' }
  }
  const letter = [...row.noticeItems].reverse().find((n) => n.pdfPath)
  return letter ? { kind: 'viewLetter', label: 'View letter', noticeId: letter.id } : null
}

type Dlg = { kind: RowActionKind; row: ResolvedRow; noticeId: string | null }

export default function ResolvedNoticesClient({
  rows,
  total,
  page,
  pageSize,
  pageSizeOptions,
  initialQ,
  initialOutcome,
  exportPath,
  focusEmployeeId = null,
  tabHint = null,
  canEdit,
  sideChecksFailed = [],
}: {
  rows: ResolvedRow[]
  total: number
  page: number
  pageSize: number
  pageSizeOptions: number[]
  initialQ: string
  initialOutcome: string
  exportPath: string
  focusEmployeeId?: string | null
  tabHint?: AwolTabHint | null
  /** Deployment edit right: false keeps only the read items in the row menu. */
  canEdit: boolean
  /** Side checks that failed to read (back-to-duty requests, discipline cases): their flags may be missing. */
  sideChecksFailed?: string[]
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const safeRefresh = useSafeRefresh()

  // Drives the inline "Updating…" indicator while the server re-fetches after any filter or page change.
  const [isPending, startTransition] = useTransition()

  // Outcome tracks the committed URL value directly (no debounce needed).
  const [outcomeFilter, setOutcomeFilter] = useState(initialOutcome)

  // Row-opened dialogs: ONE instance each for the whole list, driven by this state (never one per row).
  const [dlg, setDlg] = useState<Dlg | null>(null)
  // Closes only the very opening (the state object) that was handed it: the shared dialogs close after an awaited save, by which time
  // another row's dialog may be open, and "clear whatever is open" would discard it with its typed input (#3376; same as ReviewConfirmClient).
  const closeDlg = (opened: Dlg | null) => (open: boolean) => {
    if (!open && opened) setDlg((cur) => (cur === opened ? null : cur))
  }
  // One busy guard for every row action (menu and main button). The ref answers synchronously; the state only paints.
  const busyRef = useRef<string | null>(null)
  const [busyRowId, setBusyRowId] = useState<string | null>(null)
  // The row action's transition: safeRefresh runs inside it, so rowPending spans the refreshed rows landing, not just the probe.
  const [rowPending, startRowTransition] = useTransition()
  // A save whose re-read found the server unreachable: the rows stay locked until fresh ones arrive.
  const { awaitingFresh, holdRefresh } = useAwaitFreshRows(rows)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const proofTargetRef = useRef<{ rowId: string; noticeId: string } | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const disciplineCheckFailed = sideChecksFailed.includes('discipline cases')

  useEffect(() => {
    if (!focusEmployeeId) return
    const all = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-focus-guard]') ?? [])
    const el = all.find((e) => e.offsetParent !== null) ?? all[0]
    if (!el) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
  }, [focusEmployeeId])

  // Sync local state when searchParams change externally (e.g. "Show all" link
  // navigates to a bare URL with no q/outcome params). `search` is NOT looped
  // in here — it's handled by its own useUrlDraft hook below, precisely
  // because blind adoption is the "eats keystrokes" bug (see
  // lib/use-url-draft.ts).
  useEffect(() => {
    setOutcomeFilter(searchParams.get('outcome') ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.toString()])

  // Build the new URL from current filter values. Any filter activity drops
  // employeeId (escapes deep-link focus mode) and resets page to 1.
  function writeNow(overrides: { q?: string; outcome?: string }) {
    const nextQ = overrides.q ?? searchField.draft
    const nextOutcome = overrides.outcome ?? outcomeFilter
    const sp = new URLSearchParams()
    if (nextQ.trim()) sp.set('q', nextQ.trim())
    if (nextOutcome) sp.set('outcome', nextOutcome)
    // Preserve pageSize but reset page to 1.
    const ps = searchParams.get('pageSize')
    if (ps) sp.set('pageSize', ps)
    const qs = sp.toString()
    startTransition(() => {
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
    })
  }

  // Search debounces its own commit and ignores its own echo coming back
  // down from the URL — see lib/use-url-draft.ts ("eats keystrokes" bug).
  const searchField = useUrlDraft(searchParams.get('q') ?? '', (value) => writeNow({ q: value }), { debounceMs: 250 })

  // Also marks searchField's CURRENT draft committed before firing —
  // writeNow bundles it into the same request, so searchField's own
  // echo-guard must be told that's what actually landed, or the next
  // legitimate echo mismatches it and gets wrongly adopted (see
  // lib/use-url-draft.ts on `markCommitted`).
  function handleOutcomeChange(v: string) {
    setOutcomeFilter(v)
    searchField.markCommitted(searchField.draft)
    writeNow({ outcome: v })
  }

  function clearFilters() {
    setOutcomeFilter('')
    searchField.setDraft('')
    searchField.markCommitted('')
    writeNow({ q: '', outcome: '' })
  }

  // Export reflects the current local search + outcome state.
  const exportParams = new URLSearchParams()
  if (searchField.draft.trim()) exportParams.set('q', searchField.draft.trim())
  if (outcomeFilter) exportParams.set('outcome', outcomeFilter)
  const exportQs = exportParams.toString()
  const exportHref = exportQs ? `${exportPath}?${exportQs}` : exportPath

  // Pagination is server-side and URL-driven: every href keeps the committed q, outcome, pageSize and employeeId.
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const from = (page - 1) * pageSize

  function buildHref(targetPage: number | null, size?: number): string {
    const sp = new URLSearchParams()
    if (initialQ) sp.set('q', initialQ)
    if (initialOutcome) sp.set('outcome', initialOutcome)
    const ps = size ? String(size) : searchParams.get('pageSize')
    if (ps) sp.set('pageSize', ps)
    const eid = searchParams.get('employeeId')
    if (eid) sp.set('employeeId', eid)
    if (targetPage) sp.set('page', String(targetPage))
    return `${RESOLVED_BASE_PATH}?${sp.toString()}`
  }
  const navigate = (href: string) => startTransition(() => router.push(href, { scroll: false }))

  // Whether the deep-link focus banner should show (no active filters typed).
  const hasFocusMode = !!focusEmployeeId && !searchField.draft && !outcomeFilter
  const onFocusRow = (r: ResolvedRow) => r.employeeId === focusEmployeeId

  /** Run one server call for a row; a second action (any row) waits until it settles. */
  function runRowAction(rowId: string, task: () => Promise<void>, opts: { readOnly?: boolean } = {}) {
    if (busyRef.current) return
    busyRef.current = rowId
    setBusyRowId(rowId)
    startRowTransition(async () => {
      try {
        await task()
      } catch (e) {
        // A rejected call (network drop, expired session) must not leave the transition: say so, leave a breadcrumb, keep the page.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-resolved:row-action')
        toast.error(actionFailureText(e, failedText('Action')))
        // The server may have committed although the response was lost: one re-read (never for a signed-out rejection).
        if (!isSignedOutRejection(e)) {
          if (opts.readOnly) await safeRefresh({ startTransition: startRowTransition })
          else await holdRefresh(() => safeRefresh({ startTransition: startRowTransition }))
        }
      } finally {
        // Only this row's own run clears the guard.
        if (busyRef.current === rowId) { busyRef.current = null; setBusyRowId(null) }
      }
    })
  }

  /** A dialog's own save is done: hold the rows locked from now, across the reachability probe and until the refreshed rows land. */
  function refreshLocked() {
    startRowTransition(async () => { await holdRefresh(() => safeRefresh({ startTransition: startRowTransition })) })
  }

  type Done = { ok: true } | { ok: false; error: string }
  function mutate(row: ResolvedRow, call: () => Promise<Done>) {
    runRowAction(row.id, async () => {
      const res = await call()
      if (!res.ok) { toast.error(res.error); return }
      // None of these actions revalidate: this refresh is the one repaint.
      await holdRefresh(() => safeRefresh({ startTransition: startRowTransition }))
    })
  }

  function openSigned(row: ResolvedRow, get: () => Promise<string | null>, failure: string, noun: 'letter' | 'proof') {
    runRowAction(row.id, async () => {
      // The tab opens inside the click, before the signing call: after the await the click's user-activation may be spent and the tab dropped.
      const tab = openPendingTab()
      try { tab.show(await get(), failure, noun) } finally { tab.cancel() }
    }, { readOnly: true }) // a URL lookup commits nothing: a failed one must not lock the rows
  }

  const handleRowAction: OnRowAction = (kind, row, noticeId) => {
    const notice = row.noticeItems.find((n) => n.id === noticeId)
    switch (kind) {
      case 'markDelivered': case 'return': case 'cancelRemail': case 'discipline':
        setDlg({ kind, row, noticeId: noticeId ?? null })
        return
      case 'upload':
        if (!noticeId || busyRef.current) return
        proofTargetRef.current = { rowId: row.id, noticeId }
        fileInputRef.current?.click()
        return
      case 'viewLetter':
        if (notice?.pdfPath) openSigned(row, () => getSignedLetterUrl(notice.pdfPath!), 'Could not retrieve the letter. Try again.', 'letter')
        return
      case 'viewProof':
        if (notice?.proofPath) openSigned(row, () => getNoticeProofUrl(notice.proofPath!), 'Could not retrieve the proof. Try again.', 'proof')
        return
    }
  }

  function handleProofChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    const target = proofTargetRef.current
    if (!file || !target) return
    e.target.value = '' // so the same file can be picked again
    proofTargetRef.current = null
    const row = rows.find((r) => r.id === target.rowId)
    if (!row) return
    mutate(row, () => {
      const fd = new FormData()
      fd.set('noticeId', target.noticeId)
      fd.set('file', file)
      return uploadNoticeProof(fd)
    })
  }

  const rowsBusy = busyRowId !== null || rowPending || awaitingFresh
  const dlgNotice = dlg ? dlg.row.noticeItems.find((n) => n.id === dlg.noticeId) : undefined
  const dlgOrdinal = dlgNotice ? ordinal(dlgNotice.sequence) : 'latest'

  /** The row's main button; the same one in the table's Actions cell and on the phone card. */
  const mainButton = (r: ResolvedRow) => {
    const main = mainActionFor(r, canEdit, disciplineCheckFailed)
    return main ? (
      <Button
        type="button"
        aria-label={`${main.label} for ${r.name}`}
        data-main-action
        disabled={rowsBusy}
        onClick={() => handleRowAction(main.kind, r, main.noticeId)}
        className={MAIN_WRAP}
      >
        {main.label}
      </Button>
    ) : null
  }
  const menu = (r: ResolvedRow) => (
    <ResolvedRowActions row={r} canEdit={canEdit} onAction={handleRowAction} busy={rowsBusy} disciplineCheckFailed={disciplineCheckFailed} />
  )

  const closedLine = (r: ResolvedRow) => `${r.detachment} · Closed ${r.closedAt ?? '—'}`
  const lastNotice = (r: ResolvedRow) => r.noticeItems[r.noticeItems.length - 1]

  // Every column the table had stays (today's order, "How far" and "Closing movement" in plain words); the phone card takes name / code /
  // chips / fact / main action / menu from the tagged ones and puts the rest in Details.
  const columns: RTColumn<ResolvedRow>[] = [
    {
      id: 'n', label: '#', cardLabel: '', thClassName: 'w-8 px-2', tdClassName: 'px-2',
      // Row number is cross-page: first row on page 2 with pageSize=25 = 26
      render: (_r, i) => <span className="tabular-nums text-muted-foreground">{from + i + 1}</span>,
    },
    {
      id: 'guard', label: 'Guard', card: 'name', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="text-sm font-medium"
              data-focus-guard={onFocusRow(r) ? '' : undefined}
              aria-current={onFocusRow(r) ? 'true' : undefined}
            >
              {r.name}
            </span>
            {r.linkedIas && <DisciplineCaseChip iasId={r.linkedIas.id} blotterCaseNo={r.linkedIas.blotterCaseNo} />}
          </div>
          <div className="text-xs text-muted-foreground">{r.guardCode}</div>
        </div>
      ),
      cardRender: (r) => (
        <span data-focus-guard={onFocusRow(r) ? '' : undefined} aria-current={onFocusRow(r) ? 'true' : undefined}>{r.name}</span>
      ),
    },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode || null },
    { id: 'outcome', label: 'Outcome', card: 'chip', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <OutcomeChip outcome={r.outcome} /> },
    // Card-only: the delivery of the last letter on the front; every letter is in the Delivery entry (Details) and the discipline case after it.
    {
      id: 'chip-2', label: 'Last letter', card: 'chip', tableHidden: true,
      render: (r) => { const n = lastNotice(r); return n ? <NoticeDeliveryChip notice={n} /> : null },
    },
    {
      id: 'discipline', label: 'Discipline case', card: 'chip', tableHidden: true,
      render: (r) => (r.linkedIas ? <DisciplineCaseChip iasId={r.linkedIas.id} blotterCaseNo={r.linkedIas.blotterCaseNo} /> : null),
    },
    {
      id: 'detachment', label: 'Detachment', card: 'fact', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <span className="text-sm">{r.detachment}</span>,
      cardRender: closedLine,
    },
    {
      id: 'maxNotice', label: 'Letters sent', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <span className="text-sm tabular-nums">{r.noticeItems.length === 0 ? '—' : r.noticeItems.length}</span>,
    },
    { id: 'confirmedAt', label: 'Confirmed on', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="text-sm tabular-nums">{r.confirmedAt ?? '—'}</span> },
    { id: 'lastDuty', label: 'Last duty', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="text-sm tabular-nums">{fmtDate(r.lastDuty)}</span> },
    { id: 'closedAt', label: 'Closed', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="text-sm tabular-nums">{r.closedAt ?? '—'}</span> },
    {
      id: 'closingMovement', label: 'Closed by', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex flex-col items-start gap-1">
          {r.closingMovementLabel ? (
            <span className="text-sm">
              {r.closingMovementLabel}
              {r.closingMovementDate ? <span className="text-xs text-muted-foreground"> · {fmtDate(r.closingMovementDate)}</span> : null}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
          {r.rbtd && (
            <Link
              href={`/dashboard/admin/deployment/guard-movement/${r.rbtd.id}`}
              className={cn('inline-flex items-center', TAP_MD)}
            >
              <StatusChip tone="info">→ {rbtdStatusShortLabel(r.rbtd.reviewStatus).replace(/^RBTD/, 'Back-to-duty request')}</StatusChip>
            </Link>
          )}
        </div>
      ),
    },
    {
      id: 'delivery', label: 'Delivery', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => r.noticeItems.length === 0 ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <div className="flex flex-col items-start gap-1">
          {r.noticeItems.map((n) => (
            <div key={n.id} className="space-y-0.5">
              <NoticeDeliveryChip notice={n} />
              {n.returnedReason && <div className="max-w-[16rem] break-words text-xs text-muted-foreground">Returned because: {n.returnedReason}</div>}
            </div>
          ))}
        </div>
      ),
    },
    // Pinned right when the table scrolls sideways; 16rem holds the widest pair ("File discipline case…" + gap + "Action ···").
    {
      id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '16rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <div className="flex min-w-0 items-center justify-end gap-2">{mainButton(r)}{menu(r)}</div>,
      cardRender: mainButton,
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: menu },
  ]

  const hasFilters = !!(searchField.draft || outcomeFilter)

  return (
    <div className="space-y-3">
      {/* Row dialogs — one instance each, for whichever row opened it */}
      {/* tap-ok: display:none input, opened by the menu item — never tapped directly */}
      <input ref={fileInputRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={handleProofChosen} />
      {dlg?.kind === 'return' && <MarkReturnedDialog open onOpenChange={closeDlg(dlg)} noticeId={dlg.noticeId} onSaved={refreshLocked} />}
      {dlg?.kind === 'discipline' && (
        <FileDisciplineDialog
          open
          onOpenChange={closeDlg(dlg)}
          caseId={dlg.row.id}
          guardName={dlg.row.name}
          detachmentName={dlg.row.detachment}
          sentCount={dlg.row.noticeItems.length}
          isPermanent={dlg.row.outcome === 'permanent'}
        />
      )}
      <ConfirmActionDialog
        open={dlg?.kind === 'markDelivered'}
        onOpenChange={closeDlg(dlg)}
        title={dlg ? `Mark the ${dlgOrdinal} notice to ${dlg.row.name} delivered?` : ''}
        description="This can't be changed back to “mailed” from the app."
        confirmLabel="Mark delivered"
        confirmDisabled={rowsBusy}
        onConfirm={() => {
          const d = dlg
          closeDlg(d)(false)
          if (d?.noticeId) { const id = d.noticeId; mutate(d.row, () => setNoticeDelivery({ noticeId: id, status: 'delivered' })) }
        }}
      />
      <ConfirmActionDialog
        open={dlg?.kind === 'cancelRemail'}
        onOpenChange={closeDlg(dlg)}
        title={dlg ? `Cancel the queued re-mail of the ${dlgOrdinal} notice to ${dlg.row.name}?` : ''}
        description="The letter will not ride a weekly batch. It stays marked returned."
        confirmLabel="Cancel re-mail"
        confirmVariant="destructive"
        cancelLabel="Keep it queued"
        confirmDisabled={rowsBusy}
        onConfirm={() => {
          const d = dlg
          closeDlg(d)(false)
          if (d?.noticeId) { const id = d.noticeId; mutate(d.row, () => cancelNoticeRemail(id)) }
        }}
      />

      {/* The rows on screen predate a save and the re-read could not reach the server: the row actions stay off until fresh rows land. Say so, and offer the way out. */}
      {awaitingFresh && (
        <Alert role="status" className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            We couldn&apos;t confirm the latest data. Retry before acting on these rows; row actions stay off until it loads.
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={refreshLocked}>
            Retry
          </Button>
        </Alert>
      )}

      {/* A side check that could not be read: the list still shows, its flags may be missing */}
      {sideChecksFailed.length > 0 && (
        <Alert className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Couldn&apos;t check: {sideChecksFailed.join(', ')}. Those flags may be missing.
            {disciplineCheckFailed && ' “File discipline case…” is not offered until the check works.'}
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
            Retry
          </Button>
        </Alert>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search cases"
          placeholder="Search guard, code, detachment…"
          value={searchField.draft}
          onChange={(e) => searchField.setDraft(e.target.value)}
          className={cn('w-full sm:w-64', TAP_MD)}
        />
        <div role="group" aria-label="Filter by outcome" className="flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
          {OUTCOME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => handleOutcomeChange(opt.value)}
              aria-pressed={outcomeFilter === opt.value}
              className={cn(
                TAP_MD,
                'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
                'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                outcomeFilter === opt.value ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {/* Export CSV must be a plain <a download> — it's a file download, not navigation. */}
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button slot carries TAP_MD onto this anchor */}
            <a href={exportHref} download title="Download the current filtered view as a CSV">
              <span aria-hidden="true">⬇</span>
              Export CSV
            </a>
          </Button>
        </div>
      </div>

      {/* Deep-link banner */}
      {hasFocusMode && (
        <Alert className="flex flex-wrap items-center justify-between gap-3 border-info-fg/30 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">Showing the case linked from a movement.</AlertDescription>
          {/* tap-ok: inline link mid-sentence in a banner / empty-state line */}
          <Link href={RESOLVED_BASE_PATH} className="font-medium underline">Show all</Link>
        </Alert>
      )}

      {/* Summary line — uses committed initialQ/initialOutcome for annotations, not the un-debounced local state */}
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <p className="text-sm text-muted-foreground">
            {total === 0
              ? '0 closed cases'
              : `Showing ${from + 1}–${Math.min(from + pageSize, total)} of ${total.toLocaleString()} closed case${total !== 1 ? 's' : ''}`}
            {initialQ ? ` matching "${initialQ}"` : ''}
            {initialOutcome ? ` · ${OUTCOME_LABEL[initialOutcome] ?? initialOutcome}` : ''}
          </p>
          {isPending && (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              Updating…
            </span>
          )}
        </div>
      </div>

      {/* List: phone cards + table (ResponsiveTable renders both; CSS shows one) */}
      {rows.length === 0 ? (
        <div className="rounded-lg border bg-card">
          {hasFilters ? (
            <EmptyState kind="no-match" message="No cases match your filters." onClearFilters={clearFilters} />
          ) : (
            <EmptyState
              kind="nothing-yet"
              message={
                focusEmployeeId ? (
                  <>
                    No resolved AWOL case for this guard.
                    {tabHint && (
                      <>
                        {' '}Their case is on the <span className="font-medium">{TAB_LABEL[tabHint.tab]}</span> tab.{' '}
                        {/* tap-ok: inline link mid-sentence in a banner / empty-state line */}
                        <Link href={tabHint.href} className="font-medium text-link underline">View it →</Link>
                      </>
                    )}
                  </>
                ) : 'No resolved AWOL cases.'
              }
            />
          )}
        </div>
      ) : (
        <div ref={listRef} className="space-y-2">
          <ResponsiveTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            cardVariant="list"
            rowPadClass="py-3"
            rowClassName={(r) => cn(MAIN_OWN_ROW, onFocusRow(r) && 'bg-info-bg ring-2 ring-inset ring-info-fg/40')}
          />
          <div className="overflow-hidden rounded-lg border">
            <PaginationFooter
              page={page}
              perPage={pageSize}
              total={total}
              alwaysShow
              prevHref={page > 1 ? buildHref(page - 1) : null}
              nextHref={page < totalPages ? buildHref(page + 1) : null}
              perPageOptions={pageSizeOptions}
              onPerPageChange={(n) => navigate(buildHref(null, n))}
              onPageSelect={(p) => navigate(buildHref(p))}
              onNavigate={navigate}
              busy={isPending}
            />
          </div>
        </div>
      )}
    </div>
  )
}
