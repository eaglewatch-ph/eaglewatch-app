// app/dashboard/admin/deployment/expiring-files/targets/page.tsx
//
// Per-detachment 201 backlog targets (§3e item 2) — the settings surface the
// feature needs in order to exist at all. Setting ~244 numbers by hand is
// nobody's afternoon, so the page leads with the two bulk paths (seed from the
// current backlog at an N% cut, or paste a CSV back) and keeps the per-row
// editor for tuning afterwards.
//
// Lives UNDER expiring-files rather than under /settings deliberately: the
// numbers only mean anything beside the backlog they measure, and the RBAC key
// for everything here is `deployment` (the section the page lives under), not
// `settings` — the same reason the company-wide target's write action uses
// `deployment` even though its row lands in `app_settings` (#890).

import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadRankedByDetachment } from '../overview/queries'
import { loadDetachmentTargets } from '@/lib/doc201/detachment-targets-server'
import DetachmentTargetsClient, { type TargetRowData } from './DetachmentTargetsClient'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

export const dynamic = 'force-dynamic'
export const metadata = { title: '201 Files — Backlog targets' }

export default async function Page() {
  await requireAdminSection('deployment') // view gate; the layout gates too
  const today = getRequestTodayPHT()

  const [ranked, targets, access] = await Promise.all([
    loadRankedByDetachment(today),
    loadDetachmentTargets(),
    getAdminAccess(),
  ])
  const canEdit = canEditSection(access, 'deployment') && !!access?.isAdmin

  // Every detachment that currently carries a backlog, plus any that has a
  // target but no backlog left — the second group is the interesting one (they
  // MET their target) and dropping it would make a met target disappear the
  // moment it was achieved.
  const byId = new Map<string, TargetRowData>()
  // A failed ranking read is "unavailable", never an empty backlog: with no rows every target would read as met.
  for (const r of ranked.ok ? ranked.rows : []) {
    // The RPC also lists sites with only expiring documents (backlog 0): they carry no backlog, so they join the table only when they have
    // a target (a met one), under their real name.
    if (!r.detachmentId || (r.expiredDocs <= 0 && !targets.has(r.detachmentId))) continue
    byId.set(r.detachmentId, {
      detachmentId: r.detachmentId,
      detachmentName: r.detachmentName,
      backlog: r.expiredDocs,
      guards: r.guardsAffected,
      target: null,
      targetMonth: null,
    })
  }
  for (const [id, t] of targets) {
    const row = byId.get(id)
    if (row) {
      row.target = t.value
      row.targetMonth = t.month
    } else {
      byId.set(id, {
        detachmentId: id,
        detachmentName: '(detachment no longer in the ranking)',
        backlog: 0,
        guards: 0,
        target: t.value,
        targetMonth: t.month,
      })
    }
  }

  const rows = [...byId.values()].sort(
    (a, b) => b.backlog - a.backlog || a.detachmentName.localeCompare(b.detachmentName),
  )
  const defaultMonth = today.slice(0, 7)

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6 space-y-6">
      <div>
        <Link href={EXPIRING_FILES_PATH} className={cn(TAP_MD, 'inline-flex items-center md:inline text-sm text-blue-600 hover:underline')}>
          ← 201 Files Audit overview
        </Link>
      </div>

      <div>
        <h1 className="text-2xl font-bold text-gray-900">Per-detachment backlog targets</h1>
        <p className="mt-1 max-w-3xl text-sm text-gray-600">
          The expired-201 backlog you want each site to get down to, and the month to hit it by.
          A site with a target shows a goal line and a Target row on its own 201 page, and the
          ranked table can sort by distance to target instead of raw backlog — which is the
          point: a site with 900 expired against a 900 target is on plan, and a site with 120
          against a 40 target is not.
        </p>
      </div>

      {ranked.ok ? (
        <DetachmentTargetsClient
          rows={rows}
          canEdit={canEdit}
          defaultMonth={defaultMonth}
          today={today}
        />
      ) : (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-3 text-sm text-red-800">
          Couldn&apos;t load the current backlog per detachment — try again.
        </p>
      )}
    </div>
  )
}
