// app/dashboard/admin/clients/idof/(hub)/(ledger)/LedgerHeader.tsx
//
// The ledger group's header — the "Overview" KPI row, the "Import from
// sheet →" link and the Accounting recipients editor — extracted out of
// (ledger)/layout.tsx so it renders PER PAGE instead of once per layout
// mount. A Next.js layout persists across client navigation between sibling
// routes it wraps, so with the header living in the layout, History → Yearly
// → History reused the very first KPI snapshot instead of refetching; before
// the hub existed every tab click re-rendered this header fresh. Rendering
// it as its own async server component at the top of BOTH (ledger)/page.tsx
// and (ledger)/yearly/page.tsx restores that freshness while keeping one
// definition.
//
// Async server component, no 'use client' — meant to be referenced as a JSX
// sibling of the page's own body component (never awaited by the page
// itself) so the two data fetches run concurrently instead of the header's
// fetch blocking the page's own, or vice versa.
//
// The old "Posts vs IDOF →" header link is gone — the hub's own tab does
// that job now. "Pending approval" becomes a link to the Augmentation tab,
// but only for an admin who can actually view it (an admin classified out of
// reports-admin would otherwise get a link to a page that 403s).
import { Suspense } from 'react'
import Link from 'next/link'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireLedgerAccess } from './ledger-gate'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadIdofKpis } from '@/lib/idof/kpi'
import { getIdofAccountingExtraEmailsRaw } from '@/lib/idof/accounting-settings'
import { AccountingRecipientsEditor } from '../../AccountingRecipientsEditor'
import { Card } from '../../Card'
import { PostsMismatchCard, PostsMismatchCardSkeleton } from '../../PostsMismatchCard'
import { SheetMismatchCard, SheetMismatchCardSkeleton } from '../../SheetMismatchCard'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ALWAYS } from '@/lib/ui/tap-target'

export async function LedgerHeader() {
  // Service-role KPI + settings reads below, rendered concurrently with the
  // layout: gate here, before any of them starts.
  await requireLedgerAccess()
  const [kpis, acctRaw, access] = await Promise.all([
    loadIdofKpis(),
    getIdofAccountingExtraEmailsRaw(createAdminClient()),
    getAdminAccess(),
  ])
  const canViewAugmentation = canViewSection(access, 'reports-admin')

  const pendingApprovalCard = (
    <Card
      title="Pending approval"
      value={kpis.pendingApproval.toLocaleString()}
      severity={kpis.pendingApproval > 0 ? 'warn' : 'ok'}
      hint={kpis.pendingApproval > 0 ? 'Augmentation reports awaiting review — no ledger row yet' : 'Nothing awaiting review'}
    />
  )

  return (
    <>
      <div className="flex flex-col items-end gap-2 mb-4">
        <Link
          href="/dashboard/admin/clients/detachments/maintenance/idof-import"
          className={cn(TAP_MD, 'inline-flex items-center text-sm rounded-lg border border-gray-300 px-3 py-1.5 hover:bg-gray-50 whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        >
          Import from sheet →
        </Link>
        <AccountingRecipientsEditor initialValue={acctRaw} />
      </div>

      <h2 className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-2">Overview</h2>
      <div className="grid grid-cols-2 lg:grid-cols-9 gap-3 mb-5">
        <Card title="Total entries" value={kpis.total.toLocaleString()} />
        <Card title="Permanent" value={kpis.permanent.toLocaleString()} />
        <Card title="Temporary (end-dated)" value={kpis.temporary.toLocaleString()} severity={kpis.temporary === 0 ? 'warn' : 'ok'} hint={kpis.temporary === 0 ? 'No temporary entries encoded yet' : 'New encoding habit is sticking'} />
        <Card title="Historical (sheet)" value={kpis.historical.toLocaleString()} />
        <Card title="Flagged" value={kpis.flagged.toLocaleString()} severity={kpis.flagged > 0 ? 'warn' : 'ok'} />
        <Card title="Missing paper trail" value={kpis.missingPaperTrail.toLocaleString()} severity={kpis.missingPaperTrail > 0 ? 'warn' : 'ok'} />
        {canViewAugmentation ? (
          <Link
            href="/dashboard/admin/clients/idof/augmentation"
            className={cn(TAP_ALWAYS, 'block rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          >
            {pendingApprovalCard}
          </Link>
        ) : (
          pendingApprovalCard
        )}
        {/* Own async Suspense boundary: loadPostsVsIdof scans every active
            detachment's posts + IDOF ledger — must never hold up the rest of
            this KPI row's first paint. Skeleton matches this Card's footprint
            so the grid doesn't jump when it resolves. */}
        <Suspense fallback={<PostsMismatchCardSkeleton />}>
          <PostsMismatchCard />
        </Suspense>
        <Suspense fallback={<SheetMismatchCardSkeleton />}>
          <SheetMismatchCard />
        </Suspense>
      </div>
    </>
  )
}
