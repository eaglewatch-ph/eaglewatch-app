'use client'

import { Suspense, use, useCallback, useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { MoreHorizontal } from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { DaysToExpiryChip } from '@/components/employees/DaysToExpiryChip'
import { AttachScansButton } from './AttachScansButton'
import { DocumentRecordDialog } from '@/components/employees/DocumentRecordDialog'
import { SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import { RENEWAL_DELETE_BLOCKED } from '@/lib/doc201/renewal'
import { getDocumentSignedUrl, deleteDocumentRecord, getEmployeeLicenseState, type DocumentRecord } from '@/lib/employees/documents'
import type { DocumentType } from '@/lib/employees/document-types'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { ExportRow } from './export-loader'
import { resolveExpiringFilesTab } from './tabs'
import RecordCopyCell from '@/components/doc201/RecordCopyCell'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { isFullDocSelection, parseDocSelection } from '@/lib/doc201/doc-selection'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { SortButton } from '@/components/tables/SortableTh'
import { EF_TABLE_PER_PAGE_KEY } from '@/lib/ui/table-styles'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import type { SortState } from '@/lib/queue-page/sort'
import ExpiringFilesFilterBar from './ExpiringFilesFilterBar'
import RecordsFilterBox from './RecordsFilterBox'
import { FilterTag } from './FilterChipRow'
import { RecertHeaderChip, TrainingTabBadge, type RecertSummaryProp } from './RecertSummary'
import { applyFilterOverrides, tabLinkOverrides } from './filter-params'
import { TAP_MD, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

type Row = {
  id: string
  employeeId: string
  employeeName: string
  guardCode: string | null
  status: string | null
  photoUrl: string | null
  detachment: string | null
  awol_notice_sequence: number | null
  typeLabel: string
  documentTypeId: string
  number: string | null
  issueDate: string | null
  expiryDate: string | null
  filePath: string | null
  fileName: string | null
  remarks: string | null
  /** The record's version token (generation) as rendered with this page: the edit dialog's compare-and-swap key. */
  generation?: string | null
  pendingRenewalId: string | null
  /** The marker belongs to a pending / approved renewal (or its status is unknown): Delete is not offered (the database refuses it too). */
  deleteBlockedByRenewal?: boolean
  /** The employee's licence expiry on file (null = none); every row of the records view carries it. */
  licenseExpiryDate: string | null
}

type Props = {
  today: string
  // Training-access-gated recert cross-link signal (PR6c). null = viewer lacks
  // training-section access or the Missing-docs tab → fall back to the plain link.
  // The count itself arrives as a PROMISE (page.tsx does not await the full-cohort scan); RecertSummary.tsx reads it under Suspense.
  recertSummary?: RecertSummaryProp
  rows: Row[]
  /** The document read failed (page.tsx): the list shows a load-failed alert, never "0 results". */
  loadFailed?: boolean
  total: number
  page: number
  perPage: number
  perPageOptions: number[]
  window: string
  documentTypes: DocumentType[]
  filters: {
    type: string
    detachment: string
    detachmentLabel: string
    /** Legacy `?includeInactive=1` flag: with no `estatus` it means every guard status. */
    includeInactive: boolean
    /** Raw `?estatus=` comma list ('' = none). */
    estatus?: string
    q: string
    age: string
    guard: string
    guardLabel: string
    /** Active `?copy=` (a CopyFilter value, '' = none). */
    copy?: string
  }
  /** Projection row (hard / soft copy) of each record on this page, keyed by record id; a record with no row prints a dash. */
  copyByRecord?: Record<string, CopyStatusRow>
  /** Active column sort (`?sort=key:dir`), parsed server-side. Sorting runs in
   *  the DB because this tab is server-paginated — a client sort would only
   *  reorder the 25 rows on screen. */
  sort: SortState
  exportProps: { filename: string; columns: ColumnDef<ExportRow>[]; params: Record<string, string | undefined> }
  exportAction: (params: Record<string, string | undefined>) => Promise<ExportRow[]>
  // Rendered under the "Overview" tab (the new default). undefined until a
  // later PR supplies the real component; a neutral placeholder shows meanwhile.
  overviewSlot?: React.ReactNode
  // Rendered under the "Missing docs" tab. Supplied by a later landing; until
  // then a neutral placeholder shows so the tab isn't misleadingly populated
  // with the expiring list.
  missingSlot?: React.ReactNode
  // Rendered under the "Licences" tab (LicencesView server component: the security licence list the Overview License counts open;
  // same slot pattern as missingSlot). Only present on ?tab=licences.
  licencesSlot?: React.ReactNode
  // Training-gated: rendered under the "Expiring training" tab (RecertExpiryView
  // server component element passed across the RSC boundary — same pattern as
  // missingSlot). Only present when canViewTraining && isTrainingTab.
  trainingSlot?: React.ReactNode
  // Whether to show the third "Expiring training" tab at all. False = viewer
  // lacks training-section access; page is identical to the pre-PR state.
  trainingTabEnabled?: boolean
  // Worst recert badge per employeeId for the current doc page (plain Record,
  // RSC-safe). Empty on Missing/Training tabs or when training access is absent.
  recertByEmployee?: Record<string, 'overdue' | 'due_soon' | 'none'>
  // Whether the viewer can edit the deployment section — gates the "Import 201
  // list" entry button. Plain boolean across the RSC boundary.
  canEditDeployment?: boolean
  // Whether the viewer may save document records (Attach scan, Edit, Delete, "+ Add document"): Deployment edit OR Human Resources edit,
  // the same gate the server's requireDocumentEdit applies. Without it the row shows no menu and no Add document, only Details.
  canEditDocuments?: boolean
  // Rendered under the "Renewals" tab. Supplied by RenewalsTab (server
  // component element passed across the RSC boundary — same pattern as
  // missingSlot / trainingSlot).
  renewalsSlot?: React.ReactNode
  // Pending-submission count for the "Renewals" tab-label badge. Always
  // fetched server-side (any tab), same as the training badge's recertSummary. Null = the count read failed: no badge, never a 0.
  renewalsPendingCount?: number | null
  // Rendered under the "Old Scans" tab (OldScansPanel server component — same
  // slot pattern as renewalsSlot). Moved here from the HR section.
  oldScansSlot?: React.ReactNode
  // Whether to show the "Old Scans" tab at all: it needs Human Resources view
  // (the list's loader runs on the service role), which Deployment alone does not give.
  canViewOldScans?: boolean
  // Rendered under the "Receive originals" tab (HandedInPapersForm: it holds the unsaved ticks, so this element stays in one place across refreshes).
  receiveSlot?: React.ReactNode
  // Whether to show the "Receive originals" tab and its header link: recording handed-in originals is for editors.
  canReceive?: boolean
  // Rendered under the "To check" tab (#596). Only present on ?tab=to-check.
  toCheckSlot?: React.ReactNode
  // Lines on the To check list, for the tab label. A promise (page.tsx does not await it); null = the read failed.
  toCheckCount?: Promise<number | null>
}

function fmtDate(d: string | null): string {
  if (!d) return '—'
  // Date-only string anchored to noon UTC → same calendar day in either zone.
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

// One tab link's classes: the look of components/ui/tabs.tsx TabsTrigger (muted track around it, current = background pill + shadow-sm).
// The tabs stay links because each tab is its own URL; from md the pill is 3 px shorter than the h-9 track, as in the primitive.
function tabClass(current: boolean): string {
  return cn(
    'flex-none justify-center gap-1.5 rounded-md border border-transparent px-3 py-1 text-sm font-medium whitespace-nowrap transition-all md:h-[calc(100%-1px)]',
    'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
    current ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
  )
}

function ToCheckCount({ count }: { count: Promise<number | null> }) {
  const n = use(count)
  return n ? <span data-slot="tab-count" className="text-xs font-medium tabular-nums">{n}</span> : null
}

/** Count badge on the "To check" tab, streamed like TrainingTabBadge (RecertSummary.tsx). */
function ToCheckTabBadge({ count }: { count: Promise<number | null> }) {
  return (
    <Suspense fallback={<span aria-hidden="true" className="inline-block h-4 w-4 animate-pulse rounded bg-muted" />}>
      <ToCheckCount count={count} />
    </Suspense>
  )
}

function rowToRecord(r: Row): DocumentRecord {
  return {
    id: r.id,
    employee_id: r.employeeId,
    document_type_id: r.documentTypeId,
    document_number: r.number,
    issue_date: r.issueDate,
    expiry_date: r.expiryDate,
    file_path: r.filePath,
    file_name: r.fileName,
    file_size: null,
    mime_type: null,
    remarks: r.remarks,
    generation: r.generation ?? null,
  }
}

export default function ExpiringFilesClient(props: Props) {
  const { today, recertSummary, rows, loadFailed, total, page, perPage, perPageOptions, window, documentTypes, filters, copyByRecord = {}, sort, exportProps, exportAction, overviewSlot, missingSlot, licencesSlot, trainingSlot, trainingTabEnabled, recertByEmployee, canEditDeployment, canEditDocuments, renewalsSlot, renewalsPendingCount, oldScansSlot, canViewOldScans, receiveSlot, canReceive, toCheckSlot, toCheckCount } = props
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')

  const [addEmployeeId, setAddEmployeeId] = useState('')
  const [signingId, setSigningId] = useState<string | null>(null)
  // The ONE Attach scan dialog of the page (table and cards are both mounted, and a row can leave the list after the upload's refresh): row buttons only
  // request it for their row, so the batch result and any failed files stay on screen until the user closes it.
  const [attachTarget, setAttachTarget] = useState<{ recordId: string; employeeId: string; employeeName: string } | null>(null)
  const [attachBusy, setAttachBusy] = useState(false)
  const closeAttach = useCallback(() => setAttachTarget(null), [])
  const requestAttach = (r: Row) => setAttachTarget({ recordId: r.id, employeeId: r.employeeId, employeeName: r.employeeName })
  const attachOpeningFor = (r: Row) => attachBusy && attachTarget?.recordId === r.id
  // Delete-record dialog: `deleteId` is the row the user clicked (kept for the whole confirmed
  // call); the dialog's pending state is its own transition, never a page-wide flag.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [isDeleting, startDelete] = useTransition()
  const deleteIsLicense = documentTypes.find((t) => t.id === rows.find((r) => r.id === deleteId)?.documentTypeId)?.key === SECURITY_LICENSE_DOC_KEY

  // Apply filter overrides to a URLSearchParams in place. A null/empty override
  // removes the param. Resets ?page to 1 unless the override sets it. Shared by
  // both write paths below (router navigation vs plain <Link> hrefs) so the
  // override logic lives in exactly one place.
  // Delegates to the shared helper so every writer on this page resets the
  // same pagination cursors and drops the legacy ?remp= alias identically.
  function applyOverrides(sp: URLSearchParams, overrides: Record<string, string | null>) {
    applyFilterOverrides(sp, overrides)
  }

  function pushFilter(overrides: Record<string, string | null>) {
    writeParams((sp) => applyOverrides(sp, overrides), { push: true })
  }

  // Pin the tab the user is actually on before writing a cross-tab filter.
  //
  // `resolveExpiringFilesTab` maps a bare `?detachment=` with no `?tab=` to
  // All records, so legacy bookmarks carrying record-table filters still land
  // on the table. That rule is right for a bookmark and wrong for a live
  // filter change: on Overview (whose URL carries no `?tab=` at all, because
  // it is the default) picking a detachment used to bounce the user off the
  // tab they were reading and onto All records. Writing the resolved tab
  // explicitly makes the URL say what the screen already shows, so the legacy
  // fallback never fires on a filter the user just set.
  //
  // Only the cross-tab bar needs this — every other writer on this page is
  // either already inside a tab that names itself in the URL, or a tab link
  // that sets `tab` itself.
  function pinTabThen(write: (o: Record<string, string | null>) => void) {
    return (overrides: Record<string, string | null>) =>
      write('tab' in overrides ? overrides : { ...overrides, tab })
  }

  // Build a URL preserving all current params, applying overrides — for plain
  // <Link> hrefs (tab links, pagination, recert badges). `hrefWith` returns an
  // absolute `${pathname}?${qs}`, equivalent to the old relative `?qs` for a
  // same-route link.
  function buildHref(overrides: Record<string, string | null>): string {
    return hrefWith((sp) => applyOverrides(sp, overrides))
  }

  // ── Column sort (?sort=key:dir) ───────────────────────────────────────────
  // Tri-state: asc → desc → default (expiry soonest first). Server-side, since
  // the table is server-paginated and a client sort would only reorder the
  // current page.
  function toggleSort(key: string) {
    const next = !sort || sort.key !== key
      ? `${key}:asc`
      : sort.dir === 'asc' ? `${key}:desc` : null
    pushFilter({ sort: next })
  }

  // The shared sortable header's props for one column key (the sort itself runs in the DB, see toggleSort).
  const sortProps = (key: string) => {
    const active = sort?.key === key
    return { active, dir: active ? sort!.dir : null, onSort: () => toggleSort(key) }
  }

  async function openFile(employeeId: string, filePath: string, id: string) {
    if (signingId) return
    setSigningId(id)
    const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const res = await getDocumentSignedUrl(employeeId, filePath)
      // The server answered; nothing was written, so only a refresh an earlier rejected delete owed is run.
      if (noteServerReached()) void safeRefresh()
      if (res.ok && res.data) {
        tab.show(res.data.url, 'Could not open the file.', 'file')
      } else {
        toast.error(res.ok ? 'Could not open the file.' : res.error)
      }
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away — no toast
      toast.error(actionFailureText(e, 'Could not open the file. Please try again.'))
    } finally {
      tab.cancel()
      setSigningId(null)
    }
  }

  function onDelete(id: string) {
    setDeleteId(id)
  }

  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        const res = await deleteDocumentRecord(id)
        // The ok path repaints below; a returned error revalidates nothing, so only a refresh an earlier rejected attempt owed runs.
        const owed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error)
          if (owed) await safeRefresh()
          return
        }
        toast.success('Document record deleted')
        // Safe inside this transition: deleteDocumentRecord revalidates nothing (lib/employees/documents.ts), nothing is
        // awaited after the refresh, and only this dialog + its row labels read isDeleting, so no page-wide freeze.
        await safeRefresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'expiring-files:delete-document')
        // The call itself rejected (network drop, deploy): the record may already be deleted. The rows come from
        // props, so one refresh shows the truth (the row disappears if the delete landed).
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the dialog stays locked until the refresh is decided
      } finally {
        setDeleteId(null)
      }
    })
  }

  // Pagination hrefs preserving filters.
  const lastPage = Math.max(1, Math.ceil(total / perPage))
  const prevHref = page > 1 ? buildHref({ page: String(page - 1) }) : null
  const nextHref = page < lastPage ? buildHref({ page: String(page + 1) }) : null

  // Overview is the default; legacy bookmarks (?window=/?type=/?detachment=/
  // ?page= with no ?tab=) map to All records; '?tab=expiring' is the
  // pre-revamp alias for All records. Shared with the server — see tabs.ts.
  const monthParam = searchParams.get('month')
  // Filters a calendar link adds (?docs= / ?pending=0 / ?from=): shown as chips so a filter that narrows the list is never invisible.
  const fromParam = monthParam ? searchParams.get('from') : null
  const typesRaw = searchParams.get('docs')
  const typesSel = typesRaw ? parseDocSelection(typesRaw) : null
  const typesLabel = typesSel && !isFullDocSelection(typesSel) ? typesSel.keys.map((k) => DOC201_GRID_SHORT_LABELS[k]).join(', ') : null
  const pendingExcluded = searchParams.get('pending') === '0'
  const tab = resolveExpiringFilesTab({
    tab: searchParams.get('tab') ?? undefined,
    window: searchParams.get('window') ?? undefined,
    month: monthParam ?? undefined,
    type: searchParams.get('type') ?? undefined,
    detachment: searchParams.get('detachment') ?? undefined,
    page: searchParams.get('page') ?? undefined,
  }, { canViewOldScans: !!canViewOldScans, canViewTraining: !!trainingTabEnabled, canReceive: !!canReceive })
  // A non-training viewer on ?tab=training (typed URL) resolves to Overview, the same tab the server built the slot for.
  const isRecordsTab = tab === 'records'
  // ── The All records list: one ResponsiveTable (the table from md up, a ListCard per row on phones) ──
  const recertLink = (r: Row) => {
    const state = recertByEmployee?.[r.employeeId]
    if (state !== 'overdue' && state !== 'due_soon') return null
    return (
      <Link
        href={buildHref(tabLinkOverrides({ tab: 'training' }))}
        title={state === 'overdue' ? 'This guard has overdue re-certifications — click to view' : 'This guard has re-certifications coming due — click to view'}
        className={cn(TAP_MD, 'inline-flex items-center')}
      >
        {state === 'overdue' ? <StatusChip tone="danger">Recert overdue</StatusChip> : <StatusChip tone="warning" icon="attention">Recert due</StatusChip>}
      </Link>
    )
  }
  const employeeCell = (r: Row, withCode: boolean) => (
    <div className="flex min-w-0 items-center gap-2">
      {r.photoUrl ? (
        <Image src={r.photoUrl} alt="" width={32} height={32} className="h-8 w-8 flex-shrink-0 rounded-full object-cover" unoptimized />
      ) : (
        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
          {(r.employeeName || '?').slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          <span className="break-words font-medium text-foreground">{r.employeeName}</span>
          {recertLink(r)}
        </div>
        {withCode && r.guardCode && <span className="font-mono text-xs text-muted-foreground">{r.guardCode}</span>}
      </div>
    </div>
  )
  const expiryCell = (r: Row, prefix = '') => (
    <>
      <span className="whitespace-nowrap tabular-nums">{prefix}{fmtDate(r.expiryDate)}</span>
      {/* Under the date, not beside it: beside it the chip cost ~100px the Copies column needs at 1280. */}
      {r.pendingRenewalId && <div><StatusChip tone="warning">Renewal pending</StatusChip></div>}
    </>
  )
  // The one main button: View file when there is a file, else Attach scan for editors, else nothing.
  const mainAction = (r: Row) => {
    if (r.filePath) {
      return (
        <Button type="button" size="xs" onClick={() => openFile(r.employeeId, r.filePath!, r.id)} disabled={signingId === r.id} className={TAP_MD}>
          {signingId === r.id ? 'Opening…' : 'View file'}
        </Button>
      )
    }
    if (!canEditDocuments) return null
    return (
      <Button type="button" size="xs" onClick={() => requestAttach(r)} disabled={attachTarget !== null} title={`Attach scanned documents for ${r.employeeName}`} className={TAP_MD}>
        {attachOpeningFor(r) ? 'Opening…' : 'Attach scan'}
      </Button>
    )
  }
  const sortHead = (key: string, label: string) => <SortButton label={label} {...sortProps(key)} />
  // The same aria-sort values SortableTh put on its <th>.
  const ariaSortOf = (key: string) => (sort?.key === key ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none') as 'ascending' | 'descending' | 'none'
  // Number and Issue always show (an empty one reads "—"): columns that come and go with the page's rows made the table jump.
  const columns: RTColumn<Row>[] = [
    { id: 'employee', thAriaSort: ariaSortOf('employee'), label: sortHead('employee', 'Employee'), cardLabel: 'Employee', card: 'name', render: (r) => employeeCell(r, true), cardRender: (r) => employeeCell(r, false) },
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    {
      id: 'status', thAriaSort: ariaSortOf('status'), label: sortHead('status', 'Status'), cardLabel: 'Status', card: 'chip',
      render: (r) => (r.status ? <EmployeeStatusPill status={r.status} noticeSequence={r.awol_notice_sequence ?? undefined} /> : <span className="text-muted-foreground">—</span>),
      cardRender: (r) => (r.status ? <EmployeeStatusPill status={r.status} noticeSequence={r.awol_notice_sequence ?? undefined} /> : null),
    },
    { id: 'detachment', thAriaSort: ariaSortOf('detachment'), label: sortHead('detachment', 'Detachment'), cardLabel: 'Detachment', render: (r) => r.detachment ?? '—' },
    { id: 'type', thAriaSort: ariaSortOf('type'), label: sortHead('type', 'Document type'), cardLabel: 'Document type', render: (r) => r.typeLabel },
    { id: 'number', thAriaSort: ariaSortOf('number'), label: sortHead('number', 'Number'), cardLabel: 'Number', render: (r) => r.number || '—' },
    { id: 'issue', thAriaSort: ariaSortOf('issue'), label: sortHead('issue', 'Issue'), cardLabel: 'Issue', render: (r) => fmtDate(r.issueDate), tdClassName: 'whitespace-nowrap tabular-nums' },
    { id: 'expiry', thAriaSort: ariaSortOf('expiry'), label: sortHead('expiry', 'Expiry'), cardLabel: 'Expiry', card: 'fact', render: (r) => expiryCell(r),
      // The phone card has no slot for the document type, so it rides on the fact line: two documents of one guard can share a date and status.
      cardRender: (r) => <><span className="break-words">{r.typeLabel} · </span>{expiryCell(r, 'Expires ')}</> },
    // "Days to expiry" is derived from the expiry date, so it has no sort of its own: a second button for the Expiry order would only confuse.
    {
      id: 'days', label: 'Days to expiry', card: 'chip', tdClassName: 'whitespace-nowrap',
      render: (r) => <DaysToExpiryChip expiry={r.expiryDate} today={today} />,
      cardRender: (r) => (r.expiryDate ? <DaysToExpiryChip expiry={r.expiryDate} today={today} /> : null),
    },
    { id: 'copies', label: 'Copies', render: (r) => <RecordCopyCell row={copyByRecord[r.id]} today={today} /> },
    // File and Actions stay pinned to the right edge when the table scrolls sideways (owner 2026-12-05); 7rem fits "Attach scan" and "Action ···".
    { id: 'file', label: 'File', card: 'mainAction', pinEnd: '7rem', render: (r) => mainAction(r) ?? <span className="text-muted-foreground">—</span>, cardRender: (r) => mainAction(r) },
    // Viewers get no editing actions and no menu (the server refuses them anyway): only Details.
    ...(canEditDocuments
      ? [{ id: 'actions', label: 'Actions', card: 'menu', align: 'right', pinEnd: '7rem', render: (r: Row) => (
          <RowActionsMenu row={r} documentTypes={documentTypes} attachOpening={attachOpeningFor(r)} attachPending={attachTarget !== null} onAttach={requestAttach} deleting={isDeleting && deleteId === r.id} onDelete={onDelete} />
        ) } satisfies RTColumn<Row>]
      : []),
  ]
  // Anything narrower than the default view (the default is the "expiring" window, no filters): an empty list then means "nothing matches".
  const narrowed = window !== 'expiring' || !!(filters.type || filters.detachment || filters.estatus || filters.includeInactive || filters.q || filters.age || filters.guard || filters.copy || monthParam || typesLabel || pendingExcluded)
  // Pinned like the cross-tab bar: a legacy ?type= bookmark has no ?tab=, and with the filter gone nothing else would keep it on All records.
  const clearFilters = () => pinTabThen(pushFilter)({
    window: null, type: null, detachment: null, estatus: null, includeInactive: null, q: null, age: null, guard: null, copy: null,
    month: null, from: null, docs: null, pending: null,
  })

  // The size is always written to the URL (even the default), so a size picked here is also what gets remembered for the next visit.
  const changePerPage = (value: number) => pushFilter({ per_page: String(value) })
  // The automatic restore pins the tab the user is on (a bare ?page= bookmark would otherwise resolve to Overview) and replaces the URL, so Back is not trapped.
  // An explicit page is kept (R2-B1) but re-expressed in the saved size, so its first row stays in view: page 3 of 25 (rows 51-75) becomes page 1 of 100, not an empty page 3 of 100.
  // The offset comes from the page shown (the `page` prop, clamped by the server), not the URL value, which may be stale.
  const restorePerPage = (value: number) => {
    const urlPage = searchParams.get('page')
    const nextPage = urlPage === null ? null : String(Math.floor(((page - 1) * perPage) / value) + 1)
    pinTabThen((o) => writeParams((sp) => applyOverrides(sp, o)))({ per_page: String(value), page: nextPage })
  }
  useRememberedPageSize(EF_TABLE_PER_PAGE_KEY, searchParams.has('per_page'), perPage, restorePerPage, { enabled: isRecordsTab, options: perPageOptions })

  // The tab row's links, in order. Counts are plain text after the label (no bubble).
  const tabLinks: { id: string; label: string; href: string; count?: React.ReactNode }[] = [
    { id: 'overview', label: 'Overview', href: buildHref(tabLinkOverrides({ tab: 'overview', window: null, type: null, month: null })) },
    { id: 'records', label: 'All Records', href: buildHref(tabLinkOverrides({ tab: 'records', window: null, type: null, month: null })) },
    { id: 'licences', label: 'Security Licences', href: buildHref(tabLinkOverrides({ tab: 'licences', window: null, type: null, month: null, sort: null })) },
    { id: 'missing', label: 'Missing Documents', href: buildHref(tabLinkOverrides({ tab: 'missing' })) },
    {
      id: 'renewals', label: 'Renewals', href: buildHref(tabLinkOverrides({ tab: 'renewals' })),
      count: !!renewalsPendingCount && renewalsPendingCount > 0 ? <span data-slot="tab-count" className="text-xs font-medium tabular-nums">{renewalsPendingCount}</span> : null,
    },
    ...(canReceive ? [{ id: 'receive', label: 'Receive originals', href: buildHref(tabLinkOverrides({ tab: 'receive' })) }] : []),
    { id: 'to-check', label: 'To check', href: buildHref(tabLinkOverrides({ tab: 'to-check' })), count: toCheckCount ? <ToCheckTabBadge count={toCheckCount} /> : null },
    ...(trainingTabEnabled ? [{ id: 'training', label: 'Expiring Training', href: buildHref(tabLinkOverrides({ tab: 'training' })), count: <TrainingTabBadge summary={recertSummary ?? null} /> }] : []),
    ...(canViewOldScans ? [{ id: 'old-scans', label: 'Old Scans', href: buildHref(tabLinkOverrides({ tab: 'old-scans' })) }] : []),
  ]

  return (
    <div className="space-y-4">
      <PageHeading
        title="201 Files Audit"
        caption="Employee documents nearing or past their expiry date."
        action={canEditDocuments ? (
          <AddDocumentButton
            employeeId={addEmployeeId}
            setEmployeeId={setAddEmployeeId}
            documentTypes={documentTypes}
          />
        ) : undefined}
        secondary={(
          <>
            <RecertHeaderChip summary={recertSummary ?? null} />
            {canEditDeployment && (
              <Button variant="outline" asChild className={TAP_MD}>
                <Link href="/dashboard/admin/deployment/expiring-files/import" className={TAP_MD}>Import 201 list</Link>
              </Button>
            )}
            {canReceive && (
              <Button variant="outline" asChild className={TAP_MD}>
                <Link href="/dashboard/admin/deployment/expiring-files?tab=receive" className={TAP_MD}>Receive originals</Link>
              </Button>
            )}
            {isRecordsTab && (
              <ListExportMenu<ExportRow>
                label="201 Files Audit"
                triggerLabel="Export"
                csv={{
                  filename: exportProps.filename,
                  columns: exportProps.columns,
                  fetchRows: () => exportAction(exportProps.params),
                }}
              />
            )}
          </>
        )}
      />

      {tab !== 'old-scans' && tab !== 'receive' && tab !== 'to-check' && !(tab === 'training' && searchParams.get('audience') === 'office') && (
      <ExpiringFilesFilterBar
        filters={{
          detachment: filters.detachment,
          detachmentLabel: filters.detachmentLabel,
          guard: filters.guard,
          guardLabel: filters.guardLabel,
          copy: filters.copy,
        }}
        showCopyFilter={tab === 'records'}
        showGuardFilter={tab !== 'licences'}
        onChange={pinTabThen(pushFilter)}
      />
      )}

      {/* Tab bar: up to 9 links (each tab is its own URL) in the design-system Tabs look; one row, sideways scroll on a phone */}
      <ScrollHintRow>
        <nav aria-label="201 Files Audit sections" className="inline-flex items-center gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground md:h-9">
          {tabLinks.map((t) => (
            <Link key={t.id} href={t.href} scroll={false} aria-current={tab === t.id ? 'page' : undefined} className={cn(TAP_MD, 'inline-flex items-center', tabClass(tab === t.id))}>
              {t.label}
              {t.count}
            </Link>
          ))}
        </nav>
      </ScrollHintRow>

      {tab === 'overview' ? (
        overviewSlot ?? null
      ) : tab === 'licences' ? (
        licencesSlot ?? null
      ) : tab === 'missing' ? (
        missingSlot ?? null
      ) : tab === 'training' ? (
        trainingSlot ?? null
      ) : tab === 'old-scans' ? (
        oldScansSlot ?? null
      ) : tab === 'renewals' ? (
        renewalsSlot ?? null
      ) : tab === 'receive' ? (
        receiveSlot ?? null
      ) : tab === 'to-check' ? (
        toCheckSlot ?? null
      ) : (
        <>
      {(monthParam || typesLabel || pendingExcluded) && (
        <div className="flex flex-wrap items-center gap-2">
          {monthParam && (
            <FilterTag
              label={`${fromParam ? 'Still due in' : 'Due in'} ${new Date(`${monthParam}-01T12:00:00Z`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric', timeZone: 'UTC' })}${fromParam ? ` (from ${fromParam})` : ''}`}
              clearLabel="Clear month filter"
              onClear={() => pushFilter({ month: null, from: null })}
            />
          )}
          {typesLabel && <FilterTag label={`Documents: ${typesLabel}`} clearLabel="Clear document filter" onClear={() => pushFilter({ docs: null })} />}
          {pendingExcluded && <FilterTag label="Renewals in review left out" clearLabel="Include renewals in review" onClear={() => pushFilter({ pending: null })} />}
        </div>
      )}
      <RecordsFilterBox
        window={window}
        documentTypes={documentTypes}
        filters={{ type: filters.type, age: filters.age, estatus: filters.estatus ?? '', includeInactive: filters.includeInactive, q: filters.q }}
        onChange={pushFilter}
      />

      {/* Result summary */}
      {loadFailed ? (
        <LoadFailedAlert what="the document list" />
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            <span className="font-semibold text-foreground">{total.toLocaleString('en-PH')}</span>{' '}
            {total === 1 ? 'result' : 'results'}
            {filters.q && <span> matching “{filters.q}”</span>}
            {window === 'expiring' && !monthParam && '. Showing documents that are expired or expire in the next 90 days.'}
          </p>
          <ResponsiveTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            cardVariant="list"
            rowPadClass={padY}
            emptyState={narrowed
              ? <EmptyState kind="no-match" message="No documents match the current filters." onClearFilters={clearFilters} />
              : <EmptyState kind="nothing-yet" message="No documents on file in this window." />}
          />
          <PaginationFooter
            page={page}
            perPage={perPage}
            total={total}
            prevHref={prevHref}
            nextHref={nextHref}
            perPageOptions={perPageOptions}
            onPerPageChange={changePerPage}
          />
        </>
      )}
        </>
      )}
      {attachTarget && (
        <AttachScansButton
          key={attachTarget.recordId}
          employeeId={attachTarget.employeeId}
          employeeName={attachTarget.employeeName}
          documentTypes={documentTypes}
          requested
          onClose={closeAttach}
          onBusy={setAttachBusy}
        />
      )}
      <ConfirmActionDialog
        open={deleteId !== null}
        onOpenChange={(o) => { if (!o) setDeleteId(null) }}
        title="Delete this document record?"
        description={deleteIsLicense
          ? "This also removes the stored file. This cannot be undone. The employee's licence expiry stays as is."
          : 'This also removes the stored file. This cannot be undone.'}
        confirmLabel="Delete"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
    </div>
  )
}

type LicenseValue = { known: true; value: string | null } | { known: false }

// A row's Edit dialog, opened from the "Action ···" menu (controlled: `requested` true starts the read, `onClose` resets it; no trigger of its own).
// The edit dialog freezes the licence (expiry AND version token employees.license_generation) when it opens and the row model's licence column
// is as old as the page, so the request reads both from ONE fresh read, then opens the dialog with that consistent pair; a failed read opens
// it with both unknown (no "on file" claim, no proof key sent: the save behaves as for an unknown licence). A response for an earlier request
// (or after unmount) is discarded by the request id.
function EditRecordDialog({ row, documentTypes, requested, onClose, onBusy }: { row: Row; documentTypes: DocumentType[]; requested: boolean; onClose: () => void; onBusy: (busy: boolean) => void }) {
  const [open, setOpen] = useState(false)
  const [opening, setOpening] = useState(false)
  // Closed until Edit is chosen; every open replaces both with the fresh read, so the page-load column is never what a save sees.
  const [license, setLicense] = useState<LicenseValue>({ known: true, value: row.licenseExpiryDate })
  const [licenseGeneration, setLicenseGeneration] = useState<LicenseValue>({ known: false })
  const requestId = useRef(0)
  useEffect(() => () => { requestId.current += 1 }, [])
  const employeeId = row.employeeId

  const begin = useCallback(async () => {
    const mine = ++requestId.current
    setOpening(true)
    let resolved: LicenseValue = { known: false }
    let resolvedGeneration: LicenseValue = { known: false }
    try {
      const res = await getEmployeeLicenseState(employeeId)
      if (res.ok && res.data) {
        resolved = { known: true, value: res.data.licenseExpiry }
        resolvedGeneration = { known: true, value: res.data.licenseGeneration }
      }
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      addBreadcrumbLazy('action.rejected', 'expiring-files:license-lookup')
    }
    if (mine !== requestId.current) return // superseded (or unmounted)
    setOpening(false)
    setLicense(resolved)
    setLicenseGeneration(resolvedGeneration)
    setOpen(true)
  }, [employeeId])
  useEffect(() => { if (requested) void begin() }, [requested, begin])
  useEffect(() => { onBusy(opening) }, [opening, onBusy])

  return (
    <DocumentRecordDialog
      employeeId={row.employeeId}
      record={rowToRecord(row)}
      documentTypes={documentTypes}
      licenseExpiry={license}
      licenseGeneration={licenseGeneration}
      open={open}
      onOpenChange={(o) => { setOpen(o); if (!o) onClose() }}
    />
  )
}

// The "Action ···" menu of one row (editors only): Attach scan (only when "View file" is the main button), Edit, Delete. The dialogs sit outside
// the menu content so they survive it closing (same as MovementRowActions).
function RowActionsMenu({ row, documentTypes, attachOpening, attachPending, onAttach, deleting, onDelete }: { row: Row; documentTypes: DocumentType[]; attachOpening: boolean; attachPending: boolean; onAttach: (row: Row) => void; deleting: boolean; onDelete: (id: string) => void }) {
  const [editRequested, setEditRequested] = useState(false)
  const closeEdit = useCallback(() => setEditRequested(false), [])
  // The fresh read after choosing Attach scan / Edit runs with the menu already closed: the trigger says "Opening…" until the dialog appears.
  const [editBusy, setEditBusy] = useState(false)
  const busy = attachOpening || editBusy
  const hasFile = !!row.filePath
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" className={cn(TAP_ICON_ALWAYS, 'gap-1 px-3')} aria-label={`Action ··· for ${row.employeeName}, ${row.typeLabel}`} disabled={busy} aria-busy={busy}>
            {busy ? 'Opening…' : 'Action'}
            {!busy && <MoreHorizontal className="size-4" aria-hidden="true" />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {hasFile && <DropdownMenuItem disabled={attachPending} onSelect={() => onAttach(row)}>Attach scan</DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => setEditRequested(true)}>Edit</DropdownMenuItem>
          {row.deleteBlockedByRenewal ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{RENEWAL_DELETE_BLOCKED}</p>
          ) : (
            <DropdownMenuItem variant="destructive" disabled={deleting} onSelect={() => onDelete(row.id)}>
              {deleting ? 'Deleting…' : 'Delete'}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <EditRecordDialog row={row} documentTypes={documentTypes} requested={editRequested} onClose={closeEdit} onBusy={setEditBusy} />
    </>
  )
}

// "+ Add document": pick an employee first; once picked, the dialog opens
// immediately (single flow, no confusing second identical button). Closing the
// dialog without saving clears the picked employee so the flow resets cleanly.
function AddDocumentButton({
  employeeId,
  setEmployeeId,
  documentTypes,
}: {
  employeeId: string
  setEmployeeId: (id: string) => void
  documentTypes: DocumentType[]
}) {
  const [showPicker, setShowPicker] = useState(false)
  // The dialog freezes its licence baseline when it opens, so the licence is looked up BEFORE it mounts: picking an
  // employee starts the lookup (busy line under the picker), and only its result mounts the dialog. A response for an
  // employee picked earlier (or after unmount) is discarded by the request id; a failed lookup opens the dialog with an
  // unknown licence (no "on file" claim; the save reads the licence itself) and an unknown licence version (no proof key sent).
  const [lookingUp, setLookingUp] = useState(false)
  const [license, setLicense] = useState<LicenseValue>({ known: false })
  const [licenseGeneration, setLicenseGeneration] = useState<LicenseValue>({ known: false })
  const requestId = useRef(0)
  useEffect(() => () => { requestId.current += 1 }, [])

  const pick = async (id: string) => {
    const mine = ++requestId.current
    setLookingUp(true)
    let resolved: LicenseValue = { known: false }
    let resolvedGeneration: LicenseValue = { known: false }
    try {
      const res = await getEmployeeLicenseState(id)
      if (res.ok && res.data) {
        resolved = { known: true, value: res.data.licenseExpiry }
        resolvedGeneration = { known: true, value: res.data.licenseGeneration }
      }
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      addBreadcrumbLazy('action.rejected', 'expiring-files:license-lookup')
    }
    if (mine !== requestId.current) return // superseded by a newer pick (or unmounted)
    setLookingUp(false)
    setLicense(resolved)
    setLicenseGeneration(resolvedGeneration)
    setShowPicker(false)
    setEmployeeId(id)
  }

  // An employee is picked and resolved → render the dialog controlled-open. No trigger:
  // picking already opened it. Closing (cancel/escape/save) resets the picked
  // employee so a fresh pick starts from the button again.
  if (employeeId) {
    return (
      <DocumentRecordDialog
        key={employeeId}
        employeeId={employeeId}
        documentTypes={documentTypes}
        licenseExpiry={license}
        licenseGeneration={licenseGeneration}
        open
        onOpenChange={(o) => { if (!o) setEmployeeId('') }}
        onSaved={() => setEmployeeId('')}
      />
    )
  }

  return (
    <div className="relative">
      <Button type="button" onClick={() => setShowPicker((s) => !s)} className={cn(TAP_MD, 'w-full md:w-auto')}>
        + Add document
      </Button>
      {showPicker && (
        <div className="absolute right-0 z-30 mt-1 w-full rounded-lg border bg-background p-3 shadow-lg md:w-80">
          <p className="mb-2 text-xs font-medium text-muted-foreground">Pick an employee to add a document for:</p>
          <EmployeePicker
            name="add-doc-employee"
            searchOpts={{ activeOnly: false }}
            autoFocus
            inlineResults
            onChange={(emp) => { if (emp) void pick(emp.id) }}
          />
          {lookingUp && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">Checking the licence on file…</p>
          )}
        </div>
      )}
    </div>
  )
}
