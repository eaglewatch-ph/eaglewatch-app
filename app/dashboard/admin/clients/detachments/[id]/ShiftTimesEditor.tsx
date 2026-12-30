'use client'

import { useState } from 'react'
import EditShiftTimesModal from '@/components/reports/EditShiftTimesModal'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  detachmentId: string
  detachmentName: string
  dsStart: string | null
  dsEnd: string | null
  nsStart: string | null
  nsEnd: string | null
  /** Affordance only — saveDutyShift carries the real
   *  `requireSectionEdit('master-lists')` gate. False for an admin whose
   *  classification is read-only on master-lists. */
  canEdit?: boolean
  /** The card's heading and explanation, for a page that says it differently (the posts page). */
  title?: string
  description?: string
}

function fmt(start: string | null, end: string | null): string {
  if (!start || !end) return '—'
  const trim = (t: string) => (t.length >= 5 ? t.slice(0, 5) : t)
  return `${trim(start)} – ${trim(end)}`
}

export default function ShiftTimesEditor({
  detachmentId,
  detachmentName,
  dsStart,
  dsEnd,
  nsStart,
  nsEnd,
  canEdit = true,
  title = 'Duty shift times',
  description = 'Used by the soundoff page header and by manhour calculations. Every change is audited below.',
}: Props) {
  const [target, setTarget] = useState<'ds' | 'ns' | null>(null)

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200">
        <h3 className="text-sm font-semibold text-gray-700">{title}</h3>
        <p className="text-xs text-gray-500">Saves immediately.</p>
        <p className="text-xs text-gray-500 mt-0.5">{description}</p>
      </div>
      <div className="divide-y divide-gray-100">
        <Row label="Day shift" value={fmt(dsStart, dsEnd)} onEdit={() => setTarget('ds')} canEdit={canEdit} />
        <Row label="Night shift" value={fmt(nsStart, nsEnd)} onEdit={() => setTarget('ns')} canEdit={canEdit} />
      </div>

      {canEdit && target && (
        <EditShiftTimesModal
          detachmentId={detachmentId}
          detachmentName={detachmentName}
          shift={target}
          currentStart={target === 'ds' ? dsStart : nsStart}
          currentEnd={target === 'ds' ? dsEnd : nsEnd}
          viewerIsAdmin
          userId=""
          onClose={() => setTarget(null)}
        />
      )}
    </div>
  )
}

function Row({ label, value, onEdit, canEdit }: { label: string; value: string; onEdit: () => void; canEdit: boolean }) {
  return (
    <div className="px-4 py-2.5 flex items-center justify-between gap-3">
      <div>
        <p className="text-xs text-gray-500">{label}</p>
        <p className="text-sm font-medium text-gray-900 font-mono">{value}</p>
      </div>
      {canEdit && (
        <button
          type="button"
          onClick={onEdit}
          className={cn(TAP_MD, 'text-xs px-2.5 py-1 rounded-md border border-gray-300 text-gray-700 hover:bg-gray-50')}
        >
          Edit
        </button>
      )}
    </div>
  )
}
