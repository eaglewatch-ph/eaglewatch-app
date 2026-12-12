import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient } from '@/lib/supabase/admin'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadAllLinks } from '@/lib/master-sheet/links'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { loadIdofsByDetachment } from '@/lib/master-sheet/load-inputs'
import { headcountView, withPoolSubs, type HeadcountSite, type HeadcountView } from '@/lib/master-sheet/headcount'
import { pageSlice, parseMsParams } from '@/lib/master-sheet/page-params'
import type { IdofEntry } from '@/types/master-lists'
import { loadLatestRun, type RunRow } from '@/lib/master-sheet/snapshot'
import { siteDetail } from '@/lib/master-sheet/import-plan'
import { rowIdProblems, suggestPairs, type PairDetachment } from '@/lib/master-sheet/pairing'
import { differenceLabel } from '@/lib/master-sheet/labels'
import { loadLastChecks, loadOpenDifferences, TOOLS_KINDS, type CheckRun } from '@/lib/master-sheet/read'
import MasterSheetClient, { type RunSummary } from './MasterSheetClient'
import type { PairingSuggestion } from './pairing-types'

export const metadata = { title: 'Detachments — Master Sheet Check' }
export const dynamic = 'force-dynamic'

const summary = (r: RunRow | null): RunSummary | null =>
  r ? { startedAt: r.started_at, finishedAt: r.finished_at, outcome: r.outcome, error: r.error, errorKind: r.error_kind } : null

const checkSummary = (r: CheckRun | null) => (r ? { startedAt: r.started_at, outcome: r.check_outcome, error: r.error, errorKind: r.error_kind } : null)

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const access = await requireAdminSection('clients')
  const sb = await createClient()
  // Reads only what is saved (RLS lets Clients viewers read these tables); the page never calls Google.
  const { run, lastOk, rows } = await loadLatestRun(sb)
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const dets = await fetchAllRows<PairDetachment & HeadcountSite & Parameters<typeof siteDetail>[0]>(() => (sb as any).from('detachments').select('id, name, status, parent_detachment_id, is_main_office, city, area, ds_count, ns_count, start_date, end_date, clients(name)').order('name'))
  const links = await loadAllLinks(sb)
  // Every site the daily check paired by itself (auto_paired), newest first, with its checked state: the unchecked ones (auto_pair_checked_at null) are the review list,
  // all of them are marked "Automatic" under Paired and skipped (a checked one can be sent back to review there).
  const allAutoLinks = await fetchAllRows<{ id: string; sheet_row_id: string; detachment_id: string; paired_at: string; auto_pair_checked_at: string | null; auto_pair_checked_by: string | null }>(() => (sb as any).from('master_sheet_links').select('id, sheet_row_id, detachment_id, paired_at, auto_pair_checked_at, auto_pair_checked_by').eq('auto_paired', true).not('detachment_id', 'is', null).order('paired_at', { ascending: false }), 1000, { tiebreak: 'id' })
  const autoLinks = allAutoLinks.filter((l) => l.auto_pair_checked_at === null)
  // Who checked them (a name for the "checked by" line; best effort: a profile that cannot be read just leaves the name out).
  const checkerIds = [...new Set(allAutoLinks.flatMap((l) => (l.auto_pair_checked_by ? [l.auto_pair_checked_by] : [])))]
  const checkers = await selectInChunks<{ id: string; full_name: string | null }>(checkerIds, (chunk) => (sb as any).from('profiles').select('id, full_name').in('id', chunk))
  const checkerName = new Map(checkers.flatMap((p) => (p.full_name ? [[p.id, p.full_name] as const] : [])))
  const autoBySite = new Map(allAutoLinks.map((l) => [`${l.sheet_row_id}|${l.detachment_id}`, l] as const))
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const [open, checks] = await Promise.all([loadOpenDifferences(sb, { kinds: TOOLS_KINDS }), loadLastChecks(sb)])
  const problems = rowIdProblems(rows)
  const sheetName = new Map(rows.filter((r) => r.rowId).map((r) => [r.rowId as string, r.name]))
  const detName = new Map(dets.map((d) => [d.id, d.name]))
  const detWhere = new Map(dets.map((d) => [d.id, siteDetail(d)]))
  // One entry per sheet row: its sites (a combined row can have several) or its skip.
  const byRow = new Map<string, typeof links>()
  for (const l of links) byRow.set(l.sheet_row_id, [...(byRow.get(l.sheet_row_id) ?? []), l])
  const siteIdsOf = (sheetRowId: string) => (byRow.get(sheetRowId) ?? []).flatMap((l) => (l.detachment_id ? [l.detachment_id] : []))
  const today = getRequestTodayPHT()
  const detById = new Map(dets.map((d) => [d.id, d]))
  const rowCount = new Map<string, number>()
  for (const r of rows) if (r.rowId) rowCount.set(r.rowId, (rowCount.get(r.rowId) ?? 0) + 1)
  const trusted = new Map(rows.flatMap((r) => (r.rowId && r.isLive && rowCount.get(r.rowId) === 1 ? [[r.rowId, r] as const] : [])))
  // A site's live subs that no sheet row lists count with it (the check's pooling rule), so their IDOF rows are read too.
  const linkedIds = new Set(links.flatMap((l) => (l.detachment_id ? [l.detachment_id] : [])))
  const pool = { all: dets as HeadcountSite[], linkedIds }
  // Authorized headcount verdicts (the check's own comparison, lib/master-sheet/headcount.ts). Every list is built in full (cheap, pure), the ACTIVE tab's list is cut
  // to one page, and the IDOF rows are read only for the sites on that page (the one exception: the Paired filter "Headcount differs" needs every row's verdict).
  // The service role reads them so a verdict never rests on rows this viewer's RLS happens to hide.
  let idofs = new Map<string, IdofEntry[]>()
  const readIdofs = async (siteIds: string[]) => {
    if (siteIds.length > 0) idofs = await loadIdofsByDetachment(createAdminClient(), withPoolSubs(siteIds, pool, today))
  }
  const viewFor = (sheetRowId: string, siteIds: string[]) =>
    headcountView(trusted.get(sheetRowId)?.weekly, siteIds.flatMap((id) => (detById.has(id) ? [detById.get(id) as HeadcountSite] : [])), idofs, today, pool)

  const suggestionsAll = suggestPairs(rows, dets, links)
  const autoAll = autoLinks.map((l) => ({
    linkId: l.id,
    sheetRowId: l.sheet_row_id,
    sheetName: sheetName.get(l.sheet_row_id) ?? l.sheet_row_id,
    detachmentId: l.detachment_id,
    detachmentName: detName.get(l.detachment_id) ?? 'a detachment that no longer exists',
    detail: detWhere.get(l.detachment_id) ?? '',
    pairedAt: l.paired_at,
  }))
  const settledAll = [...byRow]
    .map(([sheetRowId, ls]) => {
      const name = sheetName.get(sheetRowId) ?? sheetRowId
      const sites = ls.flatMap((l) => {
        if (!l.detachment_id) return []
        const auto = autoBySite.get(`${sheetRowId}|${l.detachment_id}`)
        return [{
          detachmentId: l.detachment_id,
          detachmentName: detName.get(l.detachment_id) ?? 'a detachment that no longer exists',
          detail: detWhere.get(l.detachment_id) ?? '',
          ...(auto ? { linkId: auto.id, auto: true, checkedAt: auto.auto_pair_checked_at, checkedByName: auto.auto_pair_checked_by ? (checkerName.get(auto.auto_pair_checked_by) ?? null) : null } : {}),
        }]
      })
      return { sheetRowId, sheetName: name, sites, skipReason: ls.find((l) => !l.detachment_id)?.skip_reason ?? null, combinedHint: sites.length === 1 && name.includes('/'), headcount: null as HeadcountView | null }
    })
    .sort((a, b) => a.sheetName.localeCompare(b.sheetName))
  const openDifferences = open
    .map((d) => ({
      id: d.id,
      kind: d.kind as 'spec' | 'status',
      field: d.field,
      label: differenceLabel(d.kind, d.field),
      name: d.detachment_name ?? (d.sheet_row_id ? (sheetName.get(d.sheet_row_id) ?? d.sheet_row_id) : '—'),
      detachmentId: d.detachment_id,
      sheetValue: d.sheet_value,
      appValue: d.app_value,
      firstSeenAt: d.first_seen_at,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.label.localeCompare(b.label))

  const counts = { pair: suggestionsAll.length, auto: autoAll.length, differences: openDifferences.length, paired: settledAll.length }
  const sp = parseMsParams(await searchParams, counts)
  const fields = [...new Map(openDifferences.map((i) => [i.field, i.label])).entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }))
  // A field whose differences are all resolved is gone from the options, so it no longer filters.
  const activeField = fields.some((f) => f.value === sp.field) ? sp.field : 'all'

  let paging = { page: 1, total: 0 }
  let suggestions: PairingSuggestion[] = []
  let autoPaired: (typeof autoAll[number] & { headcount: HeadcountView | null })[] = []
  let settled: typeof settledAll = []
  let diffItems: typeof openDifferences = []
  if (sp.tab === 'pair') {
    const r = pageSlice(suggestionsAll, sp, (x) => [x.sheetName, ...x.candidates.map((c) => c.name)].join(' '))
    paging = r
    await readIdofs(r.items.flatMap((x) => x.candidates.map((c) => c.id)))
    suggestions = r.items.map((x) => ({ ...x, candidates: x.candidates.map((c) => ({ ...c, detail: detWhere.get(c.id) || undefined, headcount: viewFor(x.sheetRowId, [c.id]) })) }))
  } else if (sp.tab === 'auto') {
    const r = pageSlice(autoAll, sp, (a) => [a.sheetName, a.detachmentName, a.detail].join(' '))
    paging = r
    await readIdofs(r.items.flatMap((a) => siteIdsOf(a.sheetRowId)))
    autoPaired = r.items.map((a) => ({ ...a, headcount: viewFor(a.sheetRowId, siteIdsOf(a.sheetRowId)) }))
  } else if (sp.tab === 'differences') {
    const shown = openDifferences.filter((i) => (sp.kind === 'all' || i.kind === sp.kind) && (activeField === 'all' || i.field === activeField))
    const r = pageSlice(shown, sp, (i) => [i.name, i.label, i.sheetValue ?? '', i.appValue ?? ''].join(' '))
    paging = r
    diffItems = r.items
  } else if (sp.tab === 'paired') {
    const withView = (l: (typeof settledAll)[number]) => ({ ...l, headcount: l.sites.length > 0 ? viewFor(l.sheetRowId, siteIdsOf(l.sheetRowId)) : null })
    let rowsToShow = settledAll
    if (sp.show === 'needs-site') rowsToShow = settledAll.filter((l) => l.combinedHint)
    else if (sp.show === 'skipped') rowsToShow = settledAll.filter((l) => l.sites.length === 0)
    else if (sp.show === 'differs') {
      await readIdofs(settledAll.flatMap((l) => siteIdsOf(l.sheetRowId)))
      rowsToShow = settledAll.map(withView).filter((l) => l.headcount?.verdict === 'mismatch')
    }
    const r = pageSlice(rowsToShow, sp, (l) => [l.sheetName, ...l.sites.flatMap((x) => [x.detachmentName, x.detail]), l.skipReason ?? ''].join(' '))
    paging = r
    if (sp.show !== 'differs') await readIdofs(r.items.flatMap((l) => siteIdsOf(l.sheetRowId)))
    settled = r.items.map(withView)
  }
  return (
    <main className={`${WIDE_PAGE} py-6`}>
      <MasterSheetClient
        canEdit={canEditSection(access, 'clients')}
        lastRun={summary(run)}
        lastOk={summary(lastOk)}
        tab={sp.tab}
        counts={counts}
        page={{ page: paging.page, perPage: sp.perPage, total: paging.total, q: sp.q }}
        suggestions={suggestions}
        exactAllPairs={suggestionsAll.filter((x) => x.confidence === 'exact').map((x) => ({ sheetRowId: x.sheetRowId, detachmentId: x.candidates[0].id }))}
        autoPaired={autoPaired}
        autoAllRefs={autoAll.map((a) => ({ linkId: a.linkId, sheetRowId: a.sheetRowId, detachmentId: a.detachmentId }))}
        settled={settled}
        show={sp.show}
        blankRowIds={problems.blank.map((r) => r.name)}
        duplicateRowIds={[...new Set(problems.duplicated.map((r) => r.name))]}
        unreadableStatusRows={problems.unreadableStatus.map((r) => r.name)}
        differences={{ latest: checkSummary(checks.latest), lastOk: checkSummary(checks.lastOk), items: diffItems, kind: sp.kind, field: activeField, fields }}
      />
    </main>
  )
}
