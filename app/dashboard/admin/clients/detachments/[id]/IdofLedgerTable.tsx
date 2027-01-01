import Link from 'next/link'
import { Flag } from 'lucide-react'
import IdofRowActions from './idofs/IdofRowActions'
import IdofAccountingCell from './IdofAccountingCell'
import { DAY_KEYS, dsCountFor, nsCountFor, type DayKey } from './required-manhours-rows'
import type { IdofEntry } from '@/types/master-lists'
import type { PendingAugmentationGhostRow } from '@/lib/augmentation/pending-rows'
import { informedByName } from '@/lib/idof/informed-by'
import { hasNoFormOnFile, NO_FORM_ON_FILE_TITLE } from '@/lib/idof/no-form-on-file'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const DAY_LABELS: Record<DayKey, string> = {
  sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat',
}
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** The Authorized Manhours ledger table (one row per idof_entries line). Rendered once for the current lines
 *  (with the pending-approval ghost rows) and, when any exist, once more inside the "Ended lines" disclosure.
 *  The first column stays pinned on the opaque row colour (see manhours-pinned-column.test.ts). */
export default function IdofLedgerTable({ rows, ghostRows, detachmentId, detachmentName, emptyText, canEdit = false }: {
  rows: IdofEntry[]
  ghostRows?: PendingAugmentationGhostRow[]
  detachmentId: string
  detachmentName: string
  emptyText: string
  /** Server-computed canEditSection(access, 'clients'): without it the Accounting column shows dates only and the row menu has no dated hours change. */
  canEdit?: boolean
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm text-gray-900">
        <thead className="bg-gray-50 border-b border-gray-100">
          <tr className="text-gray-600">
            <th className="px-2 py-2 text-left sticky left-0 z-10 bg-gray-50 border-r border-gray-100">Request Date</th>
            <th className="px-2 py-2 text-left">Post</th>
            <th className="px-2 py-2 text-left">Type</th>
            <th className="px-2 py-2 text-left">Start</th>
            <th className="px-2 py-2 text-left">End</th>
            <th className="px-2 py-2 text-right">Hours</th>
            <th className="px-2 py-2 text-left">IDOF No.</th>
            <th className="px-2 py-2 text-left">IDOF Type</th>
            <th className="px-2 py-2 text-left">Remarks</th>
            {DAY_KEYS.slice(1).concat(['sun']).map((d) => (
              <th key={d} className="px-2 py-2 text-center">
                <div>{DAY_LABELS[d]}</div>
                <div className="text-[9px] font-normal text-gray-400">DS / NS</div>
              </th>
            ))}
            <th className="px-2 py-2 text-left">Accounting</th>
            <th className="px-2 py-2 text-right sticky right-0 z-10 bg-gray-50 shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((e) => {
            const isFlagged = !!e.flag_missing_data_reason
            const bgClass = isFlagged
              ? 'bg-amber-50/60'
              : e.request_type === 'increase' ? 'bg-green-50/40' : 'bg-red-50/40'
            // Opaque equivalent for the sticky Actions cell so scrolled-under
            // content doesn't bleed through the semi-transparent row tint.
            const solidBg = isFlagged
              ? 'bg-amber-50'
              : e.request_type === 'increase' ? 'bg-green-50' : 'bg-red-50'
            const flagBorder = isFlagged ? 'border-l-4 border-l-amber-500' : ''
            const informedBy = informedByName(e)
            return (
              <tr key={e.id} className={`${bgClass} ${flagBorder} hover:bg-gray-50`}>
                <td className={`px-2 py-1.5 sticky left-0 z-10 ${solidBg} border-r border-gray-100`}>
                  <div className="flex items-center gap-1.5">
                    {isFlagged && (
                      <span title={e.flag_missing_data_reason ?? ''}>
                        <Flag className="w-3.5 h-3.5 text-amber-600 fill-amber-400 shrink-0" />
                      </span>
                    )}
                    {e.request_date ?? '—'}
                  </div>
                </td>
                <td className="px-2 py-1.5 font-medium">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span>{e.post_assignment}</span>
                    {e.post_type === 'temporary' && (
                      <span className="inline-flex items-center rounded-full bg-purple-100 text-purple-700 px-1.5 py-0.5 text-[10px] font-medium">
                        Temporary
                      </span>
                    )}
                    {hasNoFormOnFile(e) && (
                      <span
                        title={NO_FORM_ON_FILE_TITLE}
                        className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-0.5 text-[10px] font-medium"
                      >
                        No form on file
                      </span>
                    )}
                    {e.augmentation_report_id && (
                      <span
                        title="Materialized by an approved augmentation report — edit it from the report queue."
                        className="inline-flex items-center rounded-full bg-indigo-100 text-indigo-700 px-1.5 py-0.5 text-[10px] font-medium"
                      >
                        From report
                      </span>
                    )}
                  </div>
                </td>
                <td className="px-2 py-1.5 capitalize">{e.request_type}</td>
                <td className="px-2 py-1.5">{e.start_date}</td>
                <td className="px-2 py-1.5">{e.end_date ?? '—'}</td>
                <td className="px-2 py-1.5 text-right">{fmt(Number(e.hours_per_day))}</td>
                <td className="px-2 py-1.5">{e.idof_number ?? '—'}</td>
                <td className="px-2 py-1.5 capitalize">{e.idof_type ?? '—'}</td>
                <td className="px-2 py-1.5 text-gray-600 max-w-[200px] truncate" title={e.remarks ?? ''}>
                  {e.remarks ?? '—'}
                </td>
                {(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as DayKey[]).map((d) => (
                  <td key={d} className="px-2 py-1.5 text-center leading-tight">
                    <div className="text-gray-900">{dsCountFor(e, d)}</div>
                    <div className="text-gray-500 border-t border-gray-200 mt-0.5 pt-0.5">{nsCountFor(e, d)}</div>
                  </td>
                ))}
                <td className="px-2 py-1.5">
                  <IdofAccountingCell
                    key={e.id}
                    detachmentId={detachmentId}
                    idofId={e.id}
                    informedAt={e.accounting_informed_at ?? null}
                    informedBy={informedBy}
                    confirmedAt={e.accounting_confirmed_at ?? null}
                    confirmedByName={e.accounting_confirmed_by_name ?? null}
                    canEdit={canEdit}
                    reportOwned={!!e.augmentation_report_id}
                  />
                </td>
                <td className={`px-2 py-1.5 sticky right-0 z-10 ${solidBg} shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]`}>
                  <IdofRowActions
                    detachmentId={detachmentId}
                    detachmentName={detachmentName}
                    entry={e}
                    canEdit={canEdit}
                  />
                </td>
              </tr>
            )
          })}
          {/* Ghost rows: pending (not-yet-approved) augmentation reports.
              These have NO idof_entries row yet — the ledger row only
              materializes on approval — so they are purely informational
              and are NEVER folded into any total/sum above. Dashed
              border + muted styling signals "not yet real". */}
          {ghostRows?.map((g) => (
            <tr key={`ghost-${g.id}`} className="border-2 border-dashed border-indigo-300 bg-indigo-50/40">
              <td className="px-2 py-1.5 sticky left-0 z-10 bg-indigo-50 border-r border-gray-100">
                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center rounded-full bg-indigo-100 text-indigo-700 px-2 py-0.5 text-[10px] font-medium whitespace-nowrap">
                    Pending approval
                  </span>
                </div>
              </td>
              <td className="px-2 py-1.5 font-medium text-indigo-900">
                {g.augmentingGuardName ?? (g.reportKind === 'temporary_reduction' ? 'Temporary reduction' : 'Augmentation')}
                {/* Tenant (20260925100000) — becomes the ledger line's post_assignment on approval; blank is normal. */}
                {g.tenantName && <span className="block text-[10px] font-normal text-indigo-500">{g.tenantName}</span>}
              </td>
              <td className="px-2 py-1.5 capitalize text-gray-500 italic">
                {g.reportKind === 'temporary_reduction' ? 'decrease' : 'increase'}
              </td>
              <td className="px-2 py-1.5">{g.reportDate}</td>
              <td className="px-2 py-1.5">{g.endDate ?? '—'}</td>
              <td className="px-2 py-1.5 text-right text-gray-400">—</td>
              <td className="px-2 py-1.5 text-gray-400">—</td>
              <td className="px-2 py-1.5 text-gray-400">—</td>
              <td className="px-2 py-1.5 text-gray-600 max-w-[200px] truncate" title={g.reason}>
                {g.reason}
              </td>
              <td colSpan={8} className="px-2 py-1.5 text-center text-gray-500 text-xs">
                {g.shift === 'night' ? 'Night' : 'Day'} shift · {g.guardsCount} guard{g.guardsCount === 1 ? '' : 's'} · not yet in the ledger — excluded from totals
              </td>
              <td className="px-2 py-1.5 sticky right-0 z-10 bg-indigo-50 text-right shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]">
                <Link href="/dashboard/admin/clients/idof/augmentation" className={cn(TAP_MD, 'inline-flex items-center px-2 py-0.5 bg-indigo-600 text-white rounded text-xs hover:bg-indigo-700 whitespace-nowrap')}>
                  Review →
                </Link>
              </td>
            </tr>
          ))}
          {rows.length === 0 && (ghostRows?.length ?? 0) === 0 && (
            <tr><td colSpan={18} className="px-2 py-6 text-center text-gray-400">
              {emptyText}
            </td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
