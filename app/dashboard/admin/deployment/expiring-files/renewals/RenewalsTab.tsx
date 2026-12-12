import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { parseSort } from '@/lib/queue-page/sort'
import { loadPendingSubmissions, loadDecidedSubmissions, loadWaitingAddressPage, countWaitingAddresses } from './queries'
import { loadCityOptionsForSession } from '@/lib/option-lists/load'
import { optionListPermissions } from '@/lib/option-lists/permissions'
import { loadFunnelPanelData } from './funnel-queries'
import RenewalsQueueClient from './RenewalsQueueClient'
import AdoptionFunnelPanel from './AdoptionFunnelPanel'
import CancelledPaperSection from './CancelledPaperSection'
import { loadCancelledPaper } from '@/lib/doc201/copy-status'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { resolveGuardParam, resolveDetachmentParam } from '../filter-params'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'
import { UUID_RE } from '@/lib/uuid'
import { loadChainSaGroups } from '@/lib/doc201/sa-grouping-server'
import { saGroupOptions } from '@/lib/accessibility/submission-filters'
import { docSelectionParam, resolveRenewalDocFilter, resolveRenewalSaScope } from './filter-resolve'

const PER_PAGE_OPTIONS = TABLE_PER_PAGE_OPTIONS
const DEFAULT_PER_PAGE = DEFAULT_TABLE_PER_PAGE

/** `?rperpage=` / `?pperpage=` -> an offered page size (anything else: the default). */
function pageSizeParam(raw: string | undefined): number {
  const n = Number(raw ?? String(DEFAULT_PER_PAGE)) || DEFAULT_PER_PAGE
  return PER_PAGE_OPTIONS.includes(n) ? n : DEFAULT_PER_PAGE
}

export default async function RenewalsTab({ sp, guardLabel = '', documentTypes = [] }: {
  sp: {
    rpage?: string; rperpage?: string; rsort?: string; ppage?: string; pperpage?: string; psort?: string
    /** `types`: the Overview's document selection (shared); `rdoc`: the legacy single document key; `rsagroup`: a chain SA group key. */
    types?: string | string[]; rdoc?: string | string[]; rdet?: string; rsagroup?: string; remp?: string; guard?: string; detachment?: string
    /** `waiting`: the history list shows the address decisions still waiting (the chip). */
    raddr?: string
  }
  /** Display name for the active guard filter, resolved once in page.tsx. */
  guardLabel?: string
  /** The document types page.tsx already loaded: the Document type filter's options (a legacy `?rdoc=` carries one of their keys). */
  documentTypes?: Array<{ key: string; label: string }>
}) {
  const supabase = await createClient()
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'deployment')
  const decidedPageWanted = Math.max(0, parseInt(sp.rpage ?? '0', 10) || 0)
  const pendingPageWanted = Math.max(0, parseInt(sp.ppage ?? '0', 10) || 0)
  const decidedPageSize = pageSizeParam(sp.rperpage)
  const pendingPageSize = pageSizeParam(sp.pperpage)
  // Both lists page AND sort on the server (the shared view makes every visible column orderable), so a column sort covers the whole queue.
  const decidedSort = parseSort(sp.rsort)
  const pendingSort = parseSort(sp.psort)
  // Cross-tab filters. `?remp=` stays honoured as the legacy alias for the
  // profile 201 card's per-guard deep links (#921) — see filter-params.ts.
  const remp = resolveGuardParam(sp)
  const detachmentId = resolveDetachmentParam(sp)
  // The tab's own filters: a mangled or unknown value shows everything (like the cross-tab ones).
  const doc = resolveRenewalDocFilter({ types: sp.types, rdoc: sp.rdoc, validKeys: documentTypes.map((t) => t.key) })
  const renewalDetachmentId = sp.rdet && UUID_RE.test(sp.rdet) ? sp.rdet : null
  const today = getRequestTodayPHT()
  // The "address decisions waiting" chip is for the people who can decide (deployment editors); the list it opens replaces the history list.
  const waitingMode = canEdit && sp.raddr === 'waiting'
  // The SA groups feed the picker AND, with `?rsagroup=`, the lists' filter: only then are they awaited before the lists (else they load alongside).
  // A failed read drops the SA picker and filter (the lists still load), as on the Accessibility page.
  const saPromise = loadChainSaGroups(supabase)
  const saFirst = sp.rsagroup ? await saPromise : null
  const saScope = resolveRenewalSaScope({ rdet: renewalDetachmentId, saGroup: sp.rsagroup ?? null, groups: saFirst?.groups ?? {} })
  const filters = { employeeId: remp, detachmentId, docFilter: doc.filter, renewalDetachmentId, saDetachmentIds: saScope.detachmentIds }
  const [pending, decidedRes, funnel, cancelledPaper, rdetRes, waitingCount, cityOptions, cityPerms] = await Promise.all([
    loadPendingSubmissions(supabase, { ...filters, page: pendingPageWanted, pageSize: pendingPageSize, sort: pendingSort, canEdit }),
    waitingMode
      ? loadWaitingAddressPage(supabase, decidedPageWanted, decidedPageSize)
      : loadDecidedSubmissions(supabase, decidedPageWanted, decidedPageSize, decidedSort, filters),
    // Optional context: a failed funnel read shows the panel's own "couldn't load" line (data null), never the tab's error page.
    loadFunnelPanelData().catch((error) => {
      console.error('[doc201] loadFunnelPanelData', { error })
      return null
    }),
    // HR only (it edits the 201 files): the paper-for-a-cancelled-renewal list. A failed load hides the section rather than the tab.
    canEdit ? loadCancelledPaper(supabase, { today, detachmentId }).catch((error) => {
      console.error('[doc201] loadCancelledPaper', { detachmentId, error })
      return []
    }) : Promise.resolve([]),
    // Name of the picked detachment, so the picker shows it (not "(loading…)") after a reload with the filter on.
    renewalDetachmentId
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any).from('detachments').select('name').eq('id', renewalDetachmentId).maybeSingle()
      : Promise.resolve(null),
    canEdit ? countWaitingAddresses() : Promise.resolve(null),
    // The managed city list for the address review's city picker (existing values only; a failed load leaves it empty and the picker says so).
    canEdit ? loadCityOptionsForSession().then((o) => ({ options: o, degraded: false })).catch(() => ({ options: [], degraded: true })) : Promise.resolve({ options: [], degraded: false }),
    // Whether this approver may add a city from that picker (an unlisted printed city). A failed check means "no": never the tab's error page.
    canEdit ? optionListPermissions('city').catch((error) => {
      console.error('[doc201] optionListPermissions(city)', { error })
      return { canAdd: false, canManage: false }
    }) : Promise.resolve({ canAdd: false, canManage: false }),
  ])
  const sa = saFirst ?? await saPromise
  const decided = decidedRes
  // One flag for both History views: the decided list's own `failed`, or the addresses-to-check list's `ok: false`.
  const historyLoadFailed = 'ok' in decidedRes ? !decidedRes.ok : decidedRes.failed === true
  const cancelledRows = remp ? cancelledPaper.filter((r) => r.employee_id === remp) : cancelledPaper
  // Name comes from page.tsx (resolved once for every tab), not a second query.
  const filterGuard = remp ? { id: remp, name: guardLabel || 'this guard' } : null
  return (
    <div className="space-y-4">
      <AdoptionFunnelPanel data={funnel} />
      <RenewalsQueueClient
        pending={pending.rows}
        pendingTotal={pending.total}
        pendingLoadFailed={pending.failed === true}
        pendingPage={pending.page}
        pendingPageSize={pendingPageSize}
        pendingSort={pendingSort}
        pendingSizeInUrl={sp.pperpage !== undefined}
        decidedSizeInUrl={sp.rperpage !== undefined}
        decided={decided.rows}
        decidedTotal={decided.total}
        decidedPage={decided.page}
        decidedPageSize={decidedPageSize}
        decidedPageSizeOptions={PER_PAGE_OPTIONS}
        decidedSort={decidedSort}
        canEdit={canEdit}
        waitingCount={waitingCount}
        waitingMode={waitingMode}
        historyLoadFailed={historyLoadFailed}
        cityOptions={cityOptions.options}
        cityDegraded={cityOptions.degraded}
        canAddCity={cityPerms.canAdd}
        filterGuard={filterGuard}
        filterDetachment={!!detachmentId}
        filters={{
          docTypes: docSelectionParam(doc.selection), docActive: doc.filter !== null,
          legacyDocLabel: doc.legacyKey ? documentTypes.find((t) => t.key === doc.legacyKey)?.label ?? doc.legacyKey : '',
          detachmentId: renewalDetachmentId ?? '', detachmentLabel: rdetRes?.data?.name ?? '',
          saGroup: saScope.activeKey ?? '', saGroupOptions: saGroupOptions(sa.groups), saGroupsError: sa.error, saGroupOverCap: saScope.overCap,
        }}
        nowMs={Date.now()}
        today={today}
      />
      {canEdit && <CancelledPaperSection rows={cancelledRows} />}
    </div>
  )
}
