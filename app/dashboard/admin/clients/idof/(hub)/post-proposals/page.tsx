// app/dashboard/admin/clients/idof/(hub)/post-proposals/page.tsx
//
// Server component. Cross-site review queue for post proposals (PR1 Task 9)
// — every detachment's pending/draft/approved/rejected proposal in one
// place, built on QueuePageShell. Mirrors
// app/dashboard/admin/clients/idof/(hub)/augmentation/page.tsx (the Augmentation queue).
//
// This route's own layout.tsx calls requireAdminSection('clients') (IDOF Hub
// A) — requireAdmin() below is defense-in-depth only, matching every other
// admin queue page.tsx in this codebase.
//
// RSC boundary: everything handed to <ProposalQueueClient> is plain,
// serializable data. In particular `gateKey` on each row is a plain string
// ('ready' | 'blocked' | 'needs-idof' | 'needs-posts' | 'empty' | null) computed HERE via
// evaluateGate() — never a function shipped across the server→client
// boundary (that crashes SSR render; see CLAUDE.md's RSC boundary rule).
import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { listProposals, mapProposalItemRows, mapLivePostRow, LIVE_POST_COLUMNS, type ProposalListRow } from '@/lib/post-proposals/read'
import { evaluateGate } from '@/lib/post-proposals/gate'
import { leavesDarWithoutPosts } from '@/lib/post-proposals/dar-posts'
import { describeDiff, summarizeDiff } from '@/lib/post-proposals/diff'
import type { LivePost, ProposalItem, ProposalStatus } from '@/lib/post-proposals/types'
import type { IdofEntry } from '@/types/master-lists'
import { PROPOSAL_STATUS_TAXONOMY, type ProposalQueueRow, type ProposalGateKey } from './proposal-queue-config'
import ProposalQueueClient from './ProposalQueueClient'
import GuideTab from './guide/GuideTab'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadFailedText } from '@/lib/ui/failure-text'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Post Proposals' }

// Next.js 15 caches GET fetch responses by default — without this flag the
// queue could serve stale data right after an approve/reject write.
export const dynamic = 'force-dynamic'

type SearchParams = Promise<{ det?: string; gate?: string; tab?: string }>

export default async function PostProposalsQueuePage({ searchParams }: { searchParams: SearchParams }) {
  await requireAdmin()

  const sp = await searchParams

  // The static Guide tab reads none of the data below — return before the
  // queries so the tab costs zero of them (requireAdmin above still applies,
  // as does the clients/ layout gate).
  const tab = sp.tab === 'guide' ? 'guide' : 'queue'
  if (tab === 'guide') {
    return (
      <PageShell tab={tab}>
        <GuideTab />
      </PageShell>
    )
  }

  const detFilter = sp.det?.trim() || null
  const gateFilter: 'ready' | 'blocked' | null = sp.gate === 'ready' || sp.gate === 'blocked' ? sp.gate : null

  const todayStr = getRequestTodayPHT()
  // listProposals (and the chunked reads under it) throw on a failed read: say so instead of showing an empty queue.
  let listRows: ProposalListRow[] = []
  let failed = false
  try {
    listRows = await listProposals(['submitted', 'draft', 'approved', 'rejected'])
  } catch (e) {
    console.error('[post-proposals] list failed', { error: e })
    failed = true
  }

  const submittedRows = listRows.filter((r) => r.status === 'submitted')
  const submittedDetIds = [...new Set(submittedRows.map((r) => r.detachmentId).filter((v): v is string => !!v))]
  const allProposalIds = listRows.map((r) => r.id)
  const allDetIds = [...new Set(listRows.map((r) => r.detachmentId).filter((v): v is string => !!v))]

  const supabase = await createClient()

  // Full item rows (every field, not just the id listProposals already reads
  // for its own count) for EVERY proposal in the queue — needed for the
  // 'submitted' gate/diff computation AND the lighter item-op summary shown
  // for every other status. Chunked + paged to completion (selectAllInChunks)
  // so neither the .in('proposal_id', …) list nor a single chunk's response
  // can silently drop rows past PostgREST's 1,000-row cap.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawItemRowsPromise = selectAllInChunks<any>(allProposalIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_post_proposal_items').select('*').in('proposal_id', chunk),
  )

  // Live posts + the IDOF ledger ONLY for detachments with a SUBMITTED
  // proposal — evaluateGate never runs for any other status, and that's the
  // small "needs action" set the plan expects (dozens, not hundreds).
  // Loading every detachment across draft/approved/rejected too would cost
  // far more than the summary column is worth for rows nobody needs to act
  // on right now. Both reads are chunked on detachment_id (CLAUDE.md: no
  // 100+ UUIDs in one .in() — lint:wide-scope enforces this on exactly this
  // column) and paged to completion via selectAllInChunks.
  const liveRowsPromise = submittedDetIds.length
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      selectAllInChunks<any>(submittedDetIds, (chunk) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('detachment_posts').select(`${LIVE_POST_COLUMNS}, detachment_id`).in('detachment_id', chunk),
      )
    : Promise.resolve([])
  const idofRowsPromise = submittedDetIds.length
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      selectAllInChunks<any>(submittedDetIds, (chunk) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('idof_entries').select('*').in('detachment_id', chunk),
      )
    : Promise.resolve([])
  // Whether the SITE's DAR is on: the DAR column of every row, and such a site keeps at least one active post ('needs-posts' below).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const siteRowsPromise = selectAllInChunks<any>(allDetIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('id, is_dar_enabled').in('id', chunk),
  )

  const [rawItemRows, rawLiveRows, rawIdofRows, rawSiteRows] = await Promise.all([rawItemRowsPromise, liveRowsPromise, idofRowsPromise, siteRowsPromise])
  const darOnSites = new Set((rawSiteRows as { id: string; is_dar_enabled: boolean | null }[]).filter((s) => s.is_dar_enabled === true).map((s) => s.id))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const itemsByProposal = new Map<string, any[]>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of rawItemRows as any[]) {
    const pid = String(row.proposal_id)
    const arr = itemsByProposal.get(pid) ?? []
    arr.push(row)
    itemsByProposal.set(pid, arr)
  }

  const liveByDet = new Map<string, LivePost[]>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const row of rawLiveRows as any[]) {
    const det = String(row.detachment_id)
    const arr = liveByDet.get(det) ?? []
    arr.push(mapLivePostRow(row))
    liveByDet.set(det, arr)
  }

  const idofByDet = new Map<string, IdofEntry[]>()
  for (const row of rawIdofRows as IdofEntry[]) {
    const arr = idofByDet.get(row.detachment_id) ?? []
    arr.push(row)
    idofByDet.set(row.detachment_id, arr)
  }

  function itemsFor(id: string): ProposalItem[] {
    return mapProposalItemRows(itemsByProposal.get(id) ?? [])
  }

  function cheapSummary(items: ProposalItem[]): string {
    const creates = items.filter((i) => i.op === 'create').length
    const reactivations = items.filter((i) => i.op === 'reactivate').length
    const updates = items.filter((i) => i.op === 'update').length
    const deactivations = items.filter((i) => i.op === 'deactivate').length
    const parts: string[] = []
    if (creates > 0) parts.push(`+${creates} post${creates === 1 ? '' : 's'}`)
    if (reactivations > 0) parts.push(`${reactivations} brought back`)
    if (updates > 0) parts.push(`${updates} updated`)
    if (deactivations > 0) parts.push(`${deactivations} deactivated`)
    return parts.length ? parts.join(' · ') : 'No changes.'
  }

  function gateKeyFor(row: ProposalListRow, items: ProposalItem[]): ProposalGateKey | null {
    if (row.status !== 'submitted' || !row.detachmentId) return null
    // No item changes no headcount, so evaluateGate would call it approvable; approveProposal refuses it.
    if (items.length === 0) return 'empty'
    const live = liveByDet.get(row.detachmentId) ?? []
    // Also refused by approveProposal and the database, whatever the IDOF reconciliation says.
    // A queue approval never turns DAR on.
    if (leavesDarWithoutPosts({ live, items, darOn: darOnSites.has(row.detachmentId), enableDar: false })) return 'needs-posts'
    const idofs = idofByDet.get(row.detachmentId) ?? []
    const verdict = evaluateGate({ live, items, idofs, todayStr, idofLinked: !!row.idofEntryId })
    if (verdict.canApprove) return 'ready'
    if (verdict.blocking.length > 0) return 'blocked'
    return 'needs-idof'
  }

  function summaryFor(row: ProposalListRow, items: ProposalItem[]): string {
    if (row.status === 'submitted' && row.detachmentId) {
      const live = liveByDet.get(row.detachmentId) ?? []
      return describeDiff(summarizeDiff(live, items))
    }
    return cheapSummary(items)
  }

  let rows: ProposalQueueRow[] = listRows.map((r) => {
    const items = itemsFor(r.id)
    return {
      id: r.id,
      status: r.status,
      detachmentId: r.detachmentId,
      detachmentName: r.detachmentName,
      clientName: r.clientName,
      filerName: r.proposerName,
      submittedAt: r.submittedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      summary: summaryFor(r, items),
      gateKey: gateKeyFor(r, items),
      darOn: !!r.detachmentId && darOnSites.has(r.detachmentId),
      itemCount: r.itemCount,
    }
  })

  if (detFilter) rows = rows.filter((r) => r.detachmentId === detFilter)
  if (gateFilter === 'ready') rows = rows.filter((r) => r.gateKey === 'ready')
  if (gateFilter === 'blocked') rows = rows.filter((r) => r.gateKey !== null && r.gateKey !== 'ready')

  const rowsByStatus = new Map<ProposalStatus, ProposalQueueRow[]>()
  for (const t of PROPOSAL_STATUS_TAXONOMY) rowsByStatus.set(t.id as ProposalStatus, [])
  for (const row of rows) rowsByStatus.get(row.status)?.push(row)

  // No server-side paging yet (matches lib/post-proposals/read.ts's own
  // "expected volume is a few hundred rows at most" call on listProposals) —
  // every matching row for a section renders on its one page.
  const sections = PROPOSAL_STATUS_TAXONOMY.map((t) => {
    const secRows = rowsByStatus.get(t.id as ProposalStatus) ?? []
    return {
      taxonomy: t,
      rows: secRows,
      totalRows: secRows.length,
      page: 1,
      perPage: Math.max(secRows.length, 1),
    }
  })

  // Edit axis of the section the bulk Approve action's server gate checks
  // (requireAdminSectionEdit('clients')) — a view-only admin gets no Select
  // toggle for an action that would be denied.
  const canEdit = canEditSection(await getAdminAccess(), 'clients')

  return (
    <PageShell tab={tab}>
      {failed && (
        <p role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {loadFailedText('the post proposals')} Nothing below is a real &ldquo;no proposals&rdquo;.
        </p>
      )}
      <ProposalQueueClient sections={sections} initialGate={gateFilter} initialDetachment={detFilter} canEdit={canEdit} />
    </PageShell>
  )
}

// Queue/Guide sub-tab strip, shared by the zero-query guide branch and the
// data-backed queue. The IDOF hub shell ((hub)/layout.tsx) already provides
// the page container and h1 — this only needs a subheading plus its own
// two-way switch, which is one level below the hub's top tab strip.
function PageShell({ tab, children }: { tab: 'queue' | 'guide'; children: React.ReactNode }) {
  const tabClass = (active: boolean) =>
    `rounded-md px-3 py-1.5 text-sm font-medium ${active
      ? 'bg-gray-900 text-white'
      : 'text-gray-600 hover:bg-gray-100'}`
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
        <nav className="flex gap-1 rounded-lg border p-1" aria-label="Post proposals tabs">
          <Link
            href="/dashboard/admin/clients/idof/post-proposals"
            className={cn(tabClass(tab === 'queue'), 'inline-flex items-center', TAP_MD)}
          >
            Queue
          </Link>
          <Link
            href="/dashboard/admin/clients/idof/post-proposals?tab=guide"
            className={cn(tabClass(tab === 'guide'), 'inline-flex items-center', TAP_MD)}
          >
            Guide
          </Link>
        </nav>
      </div>
      {children}
    </div>
  )
}
