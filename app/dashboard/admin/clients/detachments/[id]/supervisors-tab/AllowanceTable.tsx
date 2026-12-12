'use client'

import { useState } from 'react'
import Link from 'next/link'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import type { DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import type { HeadcountScope } from '@/lib/allowance/pool-scope'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import AllowanceRow from './AllowanceRow'
import AllowanceMathDrawer from './AllowanceMathDrawer'
import AllowanceFormulaModal from './AllowanceFormulaModal'
import RecomputeBanner from './RecomputeBanner'
import BulkPasteModal from './BulkPasteModal'
import CopyFromDetachmentMenu from './CopyFromDetachmentMenu'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { HeadChipInfo } from '@/lib/sa-scope/head-chips'
import { cn } from '@/lib/utils'

interface Props {
  rows: ComputedSupervisorRow[]
  headcount: DetachmentHeadcount
  tiers: TierRow[]
  detachmentId: string
  /** Pool context for the headcount line (plan E2). Default: the detachment stands alone. */
  headcountScope?: HeadcountScope
  /** Head-SA chips by employee id (from the tab loader). */
  headChips?: Record<string, HeadChipInfo>
}

const fmtHc = (h: { ds_count: number; ns_count: number }, withTotal: boolean) =>
  `${h.ds_count} DS + ${h.ns_count} NS${withTotal ? ` = ${h.ds_count + h.ns_count} guards` : ''}`

export default function AllowanceTable({ rows, headcount, tiers, detachmentId, headcountScope = { kind: 'own' }, headChips = {} }: Props) {

  // Allowance-completeness chip — exclude Security Assistants (their Standard
  // renders as "n/a" and they aren't graded in the health model).
  // A counted-on-main row never carries its own actual (it is judged on the main), so it is not part of the chip either.
  const gradableRows = rows.filter((r) => r.position !== 'Security Assistant' && r.pool?.kind !== 'counted-on-main')
  const completeCount = gradableRows.filter((r) => r.total_actual !== null).length
  const totalCount = gradableRows.length
  const allComplete = totalCount > 0 && completeCount === totalCount
  const [openEmployeeId, setOpenEmployeeId] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [bulkPasteOpen, setBulkPasteOpen] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)

  // useDrawerFocus codifies the trigger-capture / focus-restore pattern.
  // Without it Radix has no element reference for onCloseAutoFocus because
  // the drawer is opened by parent state, not a SheetTrigger child.
  const drawerFocus = useDrawerFocus()
  const handleOpenDrawer = (employeeId: string) => {
    drawerFocus.captureTrigger()
    setOpenEmployeeId(employeeId)
  }

  const openRow = openEmployeeId ? rows.find(r => r.employee_id === openEmployeeId) : null

  // Build guard_code -> { employee_id, full_name } lookup map for BulkPasteModal
  const guardCodeMap = new Map<string, { employee_id: string; full_name: string }>()
  for (const row of rows) {
    if (row.guard_code) {
      guardCodeMap.set(row.guard_code, { employee_id: row.employee_id, full_name: row.full_name })
    }
  }

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <RecomputeBanner recentChange={null} />

      {/* Header */}
      <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-gray-800">Allowance</h2>
              {totalCount > 0 && (
                <span
                  className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                    allComplete
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {completeCount} of {totalCount} allowances recorded
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500">Saves immediately.</p>
            <p className="text-xs text-gray-500 mt-0.5">
              One row per supervisor on this detachment. Standard is auto-computed from live headcount;{' '}
              <strong className="font-semibold">Client Subsidized</strong> and{' '}
              <strong className="font-semibold">Agency Subsidized</strong> are the only fields you edit.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="button"
              onClick={() => setBulkPasteOpen(true)}
              className={cn(TAP_MD, 'text-xs text-gray-600 hover:text-gray-800 border border-gray-200 rounded px-2 py-1 hover:bg-white')}
            >
              Bulk paste
            </button>
            <button
              type="button"
              onClick={() => setCopyOpen(true)}
              className={cn(TAP_MD, 'text-xs text-gray-600 hover:text-gray-800 border border-gray-200 rounded px-2 py-1 hover:bg-white')}
            >
              Copy from another detachment
            </button>
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className={cn(TAP_MD, 'text-xs text-blue-600 hover:text-blue-700 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded px-1')}
            >
              <span aria-hidden>? </span>Why These Numbers
            </button>
          </div>
        </div>
        <div className="mt-2 text-xs text-gray-500">
          Live IDOF headcount as of today
          {headcountScope.kind === 'pool-main' &&
            ` (pooled with ${headcountScope.members.length - 1} sub-detachment${headcountScope.members.length - 1 === 1 ? '' : 's'})`}
          :{' '}
          <span className="font-semibold text-gray-700">{fmtHc(headcountScope.kind === 'pool-main' ? headcountScope.pooled : headcount, true)}</span>
          {headcountScope.kind === 'pool-main' && (
            <>
              <p className="mt-0.5">
                {headcountScope.members.map((m, i) => `${i === 0 ? 'This detachment' : m.name} ${fmtHc(m, false)}`).join(' · ')}
              </p>
              <p className="mt-0.5">
                Supervisors on this detachment are judged on the whole pool&apos;s permanent headcount. The same people on a
                sub-detachment read &ldquo;Counted on&rdquo; this detachment there.
              </p>
            </>
          )}
          {headcountScope.kind === 'pool-sub' && (
            <p className="mt-0.5">
              Part of{' '}
              <Link
                href={`/dashboard/admin/clients/detachments/${headcountScope.mainId}?tab=supervisors`}
                className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600 hover:underline')}
              >
                {headcountScope.mainName}&apos;s pool →
              </Link>
            </p>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-sky-50 text-xs uppercase text-sky-800">
            <tr>
              <th className="text-left font-semibold px-3 py-2.5">Position</th>
              <th className="text-left font-semibold px-3 py-2.5 sticky left-0 z-10 bg-sky-50 border-r border-sky-100">Person</th>
              <th className="text-right font-semibold px-3 py-2.5">Handled</th>
              <th className="text-right font-semibold px-3 py-2.5">Standard</th>
              <th className="text-right font-semibold px-3 py-2.5">Client Subsidized</th>
              <th className="text-right font-semibold px-3 py-2.5">Agency Subsidized</th>
              <th className="text-right font-semibold px-3 py-2.5">Total Actual</th>
              <th className="text-right font-semibold px-3 py-2.5">Excess / Lacking</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-sm text-gray-400">
                  No supervisors assigned yet. Add one in Table 1 above.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <AllowanceRow
                  key={row.employee_id}
                  row={row}
                  onOpenDrawer={handleOpenDrawer}
                  headClientNames={headChips[row.employee_id]?.clientNames}
                  headInactive={headChips[row.employee_id]?.inactive}
                />
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Footer */}
      <div className="px-4 py-3 bg-gray-50 border-t border-gray-200">
        <p className="text-xs text-gray-500">
          Changes saved with the rest of the detachment (use the form&apos;s{' '}
          <strong className="font-semibold">Save</strong> button at the bottom of the page).
          Click any value with <span className="text-gray-400" aria-hidden>ⓘ</span> for the full computation.
          Every change is audited (who / when / before / after).
        </p>
      </div>

      {openRow && (
        <AllowanceMathDrawer
          row={openRow}
          headcount={headcount}
          tiers={tiers}
          onClose={() => setOpenEmployeeId(null)}
          triggerRef={drawerFocus.triggerRef}
        />
      )}
      {modalOpen && (
        <AllowanceFormulaModal tiers={tiers} onClose={() => setModalOpen(false)} />
      )}
      {bulkPasteOpen && (
        <BulkPasteModal
          detachmentId={detachmentId}
          guardCodeMap={guardCodeMap}
          onClose={() => setBulkPasteOpen(false)}
          onSuccess={() => {}}
        />
      )}
      {copyOpen && (
        <CopyFromDetachmentMenu
          targetDetachmentId={detachmentId}
          onClose={() => setCopyOpen(false)}
          onSuccess={() => {}}
        />
      )}
    </section>
  )
}
