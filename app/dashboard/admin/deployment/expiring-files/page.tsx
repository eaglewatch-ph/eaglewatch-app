// app/dashboard/admin/deployment/expiring-files/page.tsx
import { photoHref } from '@/lib/storage/media-href'
import { createClient } from '@/lib/supabase/server'
import { listDocumentTypes } from '@/lib/employees/document-types'
import { parseSort } from '@/lib/queue-page/sort'
import { RECORDS_SELECT, applyRecordFilters, applyRecordSort } from './records-query'
import { resolveCopyParam, resolveGuardParam } from './filter-params'
import { loadCopyFilteredRecordsPage, loadCopyForRecords } from './records-copy'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import ExpiringFilesClient from './ExpiringFilesClient'
import type { RecertSummary } from './RecertSummary'
import MissingDocsView from './missing/MissingDocsView'
import LicencesView from './licences/LicencesView'
import RecertExpiryView from './training/RecertExpiryView'
import OverviewTab from './overview/OverviewTab'
import RenewalsTab from './renewals/RenewalsTab'
import OldScansPanel from '@/components/doc201/OldScansPanel'
import HandedInPapersForm from '@/components/doc201/HandedInPapersForm'
import SheetChecksPanel from '@/components/doc201/SheetChecksPanel'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { loadSheetChecks, loadSheetChecksCount } from '@/lib/doc201/sheet-checks-actions'
import { countPendingSubmissions } from './renewals/queries'
import { resolveExpiringFilesTab } from './tabs'
import { exportColumns, exportFilename } from './export-loader'
import { exportExpiringFilesRows } from './export-actions'
import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'
import { canViewOldScans } from '@/lib/doc201/old-scans-access'
import { countRecertsDue, getRecertBadgesForEmployees } from '@/lib/training/recert-admin'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadRecordGenerations, loadMarkerStatuses } from '@/lib/doc201/record-generations'
import { markerBlocksDelete } from '@/lib/doc201/renewal'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'

export const metadata = { title: '201 Files Audit' }


const PER_PAGE_OPTIONS = TABLE_PER_PAGE_OPTIONS
const DEFAULT_PER_PAGE = DEFAULT_TABLE_PER_PAGE

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const sp = await searchParams
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  const requestedPage = Math.max(1, Number(sp.page ?? '1') || 1)
  const perPageRaw = Number(sp.per_page ?? String(DEFAULT_PER_PAGE)) || DEFAULT_PER_PAGE
  const perPage = PER_PAGE_OPTIONS.includes(perPageRaw) ? perPageRaw : DEFAULT_PER_PAGE
  const window = sp.window ?? 'expiring' // 'expiring' | 'expired' | '7' | '14' | '30' | '60' | '90' | 'all'

  // Search (?q=) and column sort (?sort=key:dir) both have to run in the DB
  // because this tab is server-paginated — filters/sort live in the shared
  // records-query module over the flat v_expiring_document_records view, so
  // the CSV export applies byte-identical rules.
  const sort = parseSort(sp.sort)
  const buildQuery = () => {
    const q = (supabase as any)
      .from('v_expiring_document_records')
      .select(RECORDS_SELECT, { count: 'exact' })
    return applyRecordSort(applyRecordFilters(q, sp, today), sort)
  }

  // Overview is the default tab (PR3); All records (?tab=records) is the old
  // record table; legacy deep links (?window=/?type=/?detachment=/?page= with
  // no ?tab=) still map to All records so bookmarks keep working. Single
  // source of truth shared with the client — see tabs.ts.
  // The Old Scans tab needs Human Resources view (not just this section's Deployment view): without it ?tab=old-scans falls back to the
  // default tab here, so the slot is never rendered. getAdminAccess is React.cache'd (the layout already resolved it).
  const accessPromise = getAdminAccess()
  const resolvedAccess = await accessPromise
  const canViewOldScansTab = canViewOldScans(resolvedAccess)
  const canEditDeployment = canEditSection(resolvedAccess, 'deployment')
  // Mirrors requireDocumentEdit (lib/admin-rbac/document-edit.ts): every document write is allowed to Deployment edit OR Human Resources edit.
  const canEditDocuments = canEditDeployment || canEditSection(resolvedAccess, 'human-resources')
  // ?tab=receive needs both, as its server actions do (lib/doc201/originals-actions.ts gateOriginals). UX only: each action authorizes itself.
  const canReceive = canEditDeployment && canEditDocuments
  // Same for ?tab=training without Training access: resolve the fallback here so the Overview slot below is built (the client shows Overview).
  const tab = resolveExpiringFilesTab(sp, { canViewOldScans: canViewOldScansTab, canViewTraining: canViewSection(resolvedAccess, 'training'), canReceive })
  // Cross-tab guard filter, honouring the legacy ?remp= alias. Resolved once
  // here so every tab slot below scopes identically.
  const guardId = resolveGuardParam(sp)
  const isOverviewTab = tab === 'overview'
  const isMissingTab = tab === 'missing'
  const isLicencesTab = tab === 'licences'
  const isTrainingTab = tab === 'training'
  const trainingAudience = isTrainingTab && sp.audience === 'office' ? 'office' as const : 'guards' as const
  const trainingDetachment = trainingAudience === 'office' ? undefined : sp.detachment
  const trainingEmployee = trainingAudience === 'office' ? undefined : guardId ?? undefined
  const isRecordsTab = tab === 'records'
  const isRenewalsTab = tab === 'renewals'
  const isOldScansTab = tab === 'old-scans'
  const isReceiveTab = tab === 'receive'
  const isToCheckTab = tab === 'to-check'
  // The To check list (#596) is read only on its own tab, which awaits it; every other tab has the database count its lines for the tab
  // label (#667). The count streams either way, so it never delays the first paint. A failed read is no badge (null), never a 0 or a
  // failed page.
  const sheetChecksPromise = isToCheckTab ? loadSheetChecks() : null
  const toCheckCount: Promise<number | null> = (
    sheetChecksPromise
      ? sheetChecksPromise.then((r) => ('ok' in r ? r.data.items.length : null))
      : loadSheetChecksCount().then((r) => ('ok' in r ? r.data : null))
  ).catch(() => null)
  // ?copy= (hard / soft copy status) is not a column of the records view: the cohort comes from the projection RPC and the matching view
  // rows are paged in memory (records-copy.ts); without it the DB pages as before.
  const copyFilter = resolveCopyParam(sp)

  const readRecordsPage = (p: number): Promise<{ data: any[] | null; count: number | null; error?: unknown }> =>
    copyFilter
      ? loadCopyFilteredRecordsPage(supabase, sp, today, sort, RECORDS_SELECT, p - 1, perPage).then(
          (r) => ({ data: r.rows as any[], count: r.total }),
          // The cohort reader throws on a failed projection / chunk read: turn it into the same error result the DB path gives, so the client shows its load-failed alert (with Retry) instead of the admin error boundary.
          (error: unknown) => {
            console.error('[doc201] loadCopyFilteredRecordsPage', { error })
            return { data: null, count: null, error }
          },
        )
      : buildQuery().range((p - 1) * perPage, p * perPage - 1)

  // ONE parallel wave: nothing below depends on another read. This page used to
  // run these as four sequential waves (types -> access -> counts -> labels),
  // each paying a full round trip. The recert count (~270 ms, a full-cohort scan)
  // is NOT in the wave: it starts as soon as the access check resolves but is
  // handed to the client as a promise, so it never delays the first paint.
  //
  // The deployment layout already resolved getAdminAccess() (React.cache'd), so
  // it is a cache hit. Only viewers who can SEE the training section get the
  // recert stat — no training data on a deployment-gated page otherwise.
  // Plain-data summary for the client stat chip + tab badge (RSC-safe: numbers + a
  // string href carrying the active detachment as the lens's ?det= param). A
  // failed count resolves to null (the chip falls back to the plain link) and
  // never rejects the page.
  const recertSummaryPromise: Promise<RecertSummary | null> = accessPromise
    .then(async (a) => {
      // Skip the (full-cohort) recert scan on the Missing-docs tab and for viewers
      // without training access — honors "always optimize loading".
      // The Training tab is NOT missing-tab so this runs there too — its counts
      // drive the "Expiring training" tab badge.
      if (isMissingTab || isOldScansTab || isReceiveTab || !canViewSection(a, 'training')) return null
      const counts = await countRecertsDue({ detachmentId: trainingDetachment ?? null, employeeId: trainingEmployee, audience: trainingAudience })
      return {
        overdue: counts.overdue,
        dueSoon: counts.dueSoon,
        href: trainingAudience === 'office' ? '/dashboard/admin/training/refreshers?audience=office' : `/dashboard/admin/training/refreshers${sp.detachment ? `?det=${sp.detachment}` : ''}`,
      }
    })
    .catch(() => null)
  const [types, access, docResult, renewalsPendingCount, detRes, guardRes] = await Promise.all([
    listDocumentTypes({ includeInactive: true }),
    accessPromise,
    // On "Overview", "Missing docs", and "Expiring training" the client never
    // renders the record table, so skip the (potentially large) expiring fetch
    // entirely — each tab's server-component slot supplies its own content.
    isRecordsTab
      ? readRecordsPage(requestedPage)
      : Promise.resolve({ data: [] as any[], count: 0, error: undefined as unknown }),
    // Always fetched (not gated to isRenewalsTab) — the Renewals tab-label
    // badge shows from any tab, same as the training badge. Counts
    // status='pending' only (queue depth), NOT pending+rejected.
    countPendingSubmissions(supabase, { detachmentId: sp.detachment ?? null }),
    // Resolve the selected detachment / guard names server-side so the pickers
    // show them (instead of "(loading…)") after a reload with a filter active.
    sp.detachment
      ? (supabase as any).from('detachments').select('name').eq('id', sp.detachment).maybeSingle()
      : Promise.resolve(null),
    guardId
      ? (supabase as any).from('employees').select('full_name').eq('id', guardId).maybeSingle()
      : Promise.resolve(null),
  ])
  const canViewTraining = canViewSection(access, 'training')
  // The training tab only actually renders (and skips the doc fetch) when the
  // viewer has training access. A non-training viewer who lands on ?tab=training
  // (stale link / manual URL) is redirected client-side to Overview now, not the
  // record table, so there is no fallback case here that needs the doc query.
  const isTrainingTabActive = isTrainingTab && canViewTraining
  let { data, count } = docResult
  // A failed read must reach the client as a failure, not as an empty list ("0 results"). Judged after the last-page fallback below, which re-reads.
  let loadFailed = isRecordsTab && Boolean(docResult.error)
  // A stale ?page= past the end (a restored larger page size, the list shrank, or a typed link): show the last page, not an empty table. Same
  // fallback as the licence list; no second read when the page is in range.
  let page = requestedPage
  if (isRecordsTab && (data ?? []).length === 0) {
    // PostgREST can answer an offset past the end with an error (416) and no count: ask for the total with an in-range one-row read.
    let total = count ?? 0
    // Only past page 1: a read error on page 1 is a real failure, not an out-of-range offset.
    if (docResult.error && count == null && !copyFilter && requestedPage > 1) {
      const probe = await buildQuery().range(0, 0)
      total = probe.count ?? 0
      // The probe counted zero matches: the error was only the out-of-range offset, so the list is simply empty (page 1, no failure). A probe that itself failed counted nothing and keeps the failure.
      if (!probe.error && total === 0) {
        page = 1
        loadFailed = false
      }
    }
    // Switch only when the requested page is really past the end; an error on an in-range page keeps today's behaviour.
    if (total > 0 && requestedPage > Math.ceil(total / perPage)) {
      page = Math.ceil(total / perPage)
      const retry = await readRecordsPage(page)
      data = retry.data
      count = retry.count
      loadFailed = Boolean(retry.error)
    }
  }

  // Same gate as inside the promise, known now: no promise (and so no skeleton) for
  // viewers who will never get a count.
  const recertSummary = !isMissingTab && !isOldScansTab && !isReceiveTab && canViewTraining ? recertSummaryPromise : null

  // The view does not carry the version token: read the page's records' generations in the same request (the edit dialog's CAS key).
  const generations = await loadRecordGenerations(supabase, ((data ?? []) as any[]).map((r) => r.id as string))
  // Marked records only: the marker's submission status decides whether Delete is offered (a pending / approved renewal blocks it). An unreadable read leaves the status unknown = blocked.
  let markerStatuses = new Map<string, { status: string; claimId: string | null }>()
  try {
    markerStatuses = await loadMarkerStatuses(supabase, ((data ?? []) as any[]).filter((r) => r.pending_renewal_id).map((r) => r.id as string))
  } catch { console.error('[doc201] marker status read failed') }
  const rows = ((data ?? []) as any[])
    .map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      employeeName: r.employee_name ?? '—',
      guardCode: r.guard_code ?? null,
      status: r.employee_status ?? null,
      photoUrl: photoHref(r.photo_url),
      detachment: r.detachment_name ?? null,
      awol_notice_sequence: r.awol_notice_sequence ?? null,
      typeLabel: r.document_type_label ?? '—',
      documentTypeId: r.document_type_id,
      number: r.document_number,
      issueDate: r.issue_date,
      expiryDate: r.expiry_date,
      filePath: r.file_path,
      fileName: r.file_name,
      remarks: r.remarks ?? null,
      generation: generations.get(r.id) ?? null,
      pendingRenewalId: r.pending_renewal_id ?? null,
      deleteBlockedByRenewal: markerBlocksDelete(r.pending_renewal_id ?? null, markerStatuses.get(r.id)?.status ?? null, markerStatuses.get(r.id)?.claimId),
      // The employee's licence expiry on file (the view's last column): the record dialog's "on file" claim and baseline.
      licenseExpiryDate: (r.license_expiry_date as string | null | undefined) ?? null,
    }))

  // Per-row recert badge: fetch worst-state for each guard on the current page
  // (only on the All records tab — Overview/Missing/Training tabs have no doc rows).
  // Runs after the doc rows are known; small extra query over ≤25 employee ids
  // (chunked internally) — honors "always optimize loading".
  const pageEmployeeIds = [...new Set(rows.map((r) => r.employeeId))]
  const recertByEmployee: Record<string, 'overdue' | 'due_soon' | 'none'> =
    canViewTraining && isRecordsTab && pageEmployeeIds.length > 0
      ? await getRecertBadgesForEmployees(pageEmployeeIds)
      : {}

  // Hard / soft copy badges of this page's records (plain object keyed by record id). A failed read leaves the column on dashes: it never
  // invents "missing" (badges rule), and the page still renders.
  let copyByRecord: Record<string, CopyStatusRow> = {}
  if (isRecordsTab && rows.length > 0) {
    try {
      copyByRecord = await loadCopyForRecords(supabase, rows.map((r) => ({ id: r.id, employee_id: r.employeeId })), today)
    } catch (error) {
      console.error('[doc201] loadCopyForRecords', { error })
    }
  }

  // Awaited only on its own tab, where a sign-in redirect must still go through.
  const sheetChecks = sheetChecksPromise ? await sheetChecksPromise : null

  const detachmentLabel: string = detRes?.data?.name ?? ''
  const guardLabel: string = guardRes?.data?.full_name ?? ''

  return (
    <div className="p-4 sm:p-6">
      <ExpiringFilesClient
        today={today}
        recertSummary={recertSummary}
        rows={rows}
        loadFailed={loadFailed}
        total={count ?? rows.length}
        page={page}
        perPage={perPage}
        perPageOptions={PER_PAGE_OPTIONS}
        window={window}
        documentTypes={types}
        filters={{
          type: sp.type ?? '',
          detachment: sp.detachment ?? '',
          detachmentLabel,
          includeInactive: sp.includeInactive === '1',
          estatus: sp.estatus ?? '',
          q: sp.q ?? '',
          age: sp.age ?? '',
          guard: guardId ?? '',
          guardLabel,
          copy: copyFilter ?? '',
        }}
        copyByRecord={copyByRecord}
        sort={sort}
        exportProps={{ filename: exportFilename, columns: exportColumns, params: sp }}
        exportAction={exportExpiringFilesRows}
        overviewSlot={isOverviewTab ? <OverviewTab sp={sp} scopeLabels={{ detachmentLabel, guardLabel }} /> : undefined}
        licencesSlot={isLicencesTab ? <LicencesView sp={sp} today={today} /> : undefined}
        missingSlot={isMissingTab ? <MissingDocsView detachmentId={sp.detachment} employeeId={guardId ?? undefined} /> : undefined}
        trainingSlot={isTrainingTabActive ? <RecertExpiryView detachmentId={trainingDetachment} employeeId={trainingEmployee} audience={trainingAudience} /> : undefined}
        trainingTabEnabled={canViewTraining}
        recertByEmployee={recertByEmployee}
        canEditDeployment={canEditDeployment}
        canEditDocuments={canEditDocuments}
        renewalsSlot={isRenewalsTab ? <RenewalsTab sp={sp} guardLabel={guardLabel} documentTypes={types} /> : undefined}
        renewalsPendingCount={renewalsPendingCount}
        oldScansSlot={isOldScansTab ? <OldScansPanel headingLevel="h2" /> : undefined}
        canViewOldScans={canViewOldScansTab}
        receiveSlot={isReceiveTab ? (
          <div className="max-w-2xl space-y-3">
            <p className="text-sm text-muted-foreground">Record the original 201 papers a guard has handed in.</p>
            <HandedInPapersForm today={today} />
          </div>
        ) : undefined}
        canReceive={canReceive}
        toCheckSlot={sheetChecks ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Papers where HR&apos;s tracker sheet and the app disagree stay here until they are settled.</p>
            {'ok' in sheetChecks
              ? <SheetChecksPanel items={sheetChecks.data.items} canEdit={sheetChecks.data.canEdit} />
              : <LoadFailedAlert what="the list of papers to check" />}
          </div>
        ) : undefined}
        toCheckCount={toCheckCount}
      />
    </div>
  )
}
