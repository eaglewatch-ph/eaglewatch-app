// app/dashboard/supervisors-portal/roster/forms/shared/SupervisorRecommendationPanel.tsx
'use client'
import type { SupervisorRecommendation } from '@/lib/guard-requests/types'
import type { ReactNode } from 'react'
import { TAP_MD, TAP_SM } from '@/lib/ui/tap-target'

type Props = {
  recommendation: SupervisorRecommendation | ''
  reason: string
  remarks: string
  onRecommendationChange: (v: SupervisorRecommendation) => void
  onReasonChange: (v: string) => void
  onRemarksChange: (v: string) => void
}

export default function SupervisorRecommendationPanel(p: Props) {
  const needsReason = p.recommendation === 'no' || p.recommendation === 'for_revision'
  return (
    <div className="space-y-3 text-sm">
      <div>
        <label className="text-[10px] uppercase tracking-wide font-bold text-slate-500">
          Recommend approval? <span className="text-rose-500">*</span>
        </label>
        <div className="mt-1 grid grid-cols-3 gap-2">
          <Pill active={p.recommendation === 'yes'}          onClick={() => p.onRecommendationChange('yes')}          colorClass="green">✓ Yes</Pill>
          <Pill active={p.recommendation === 'no'}           onClick={() => p.onRecommendationChange('no')}           colorClass="rose">✗ No</Pill>
          <Pill active={p.recommendation === 'for_revision'} onClick={() => p.onRecommendationChange('for_revision')} colorClass="amber">⚑ For Revision</Pill>
        </div>
      </div>

      {needsReason && (
        <div className="rounded-md bg-amber-50/60 border-l-2 border-amber-400 px-3 py-2">
          <label className="text-[10px] uppercase tracking-wide font-bold text-amber-700">
            Reason <span className="text-rose-500">*</span> (required for No / For Revision)
          </label>
          <textarea rows={2} value={p.reason} onChange={(e) => p.onReasonChange(e.target.value)}
                    className={`mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-base md:text-sm ${TAP_MD}`} />
        </div>
      )}

      <div>
        <label className="text-[10px] uppercase tracking-wide font-bold text-slate-500">Remarks</label>
        <textarea rows={2} value={p.remarks} onChange={(e) => p.onRemarksChange(e.target.value)}
                  className={`mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-base md:text-sm ${TAP_MD}`} />
      </div>
    </div>
  )
}

function Pill({ active, onClick, colorClass, children }: { active: boolean; onClick: () => void; colorClass: 'green' | 'rose' | 'amber'; children: ReactNode }) {
  const map = {
    green: active ? 'bg-emerald-100 text-emerald-700 border-emerald-400' : 'bg-white text-slate-500 border-slate-300',
    rose:  active ? 'bg-rose-100 text-rose-700 border-rose-400'         : 'bg-white text-slate-500 border-slate-300',
    amber: active ? 'bg-amber-100 text-amber-700 border-amber-400'      : 'bg-white text-slate-500 border-slate-300',
  } as const
  return (
    <button type="button" onClick={onClick}
            className={`text-xs font-bold uppercase tracking-wide py-2.5 sm:py-2 rounded-md border ${TAP_SM} ${map[colorClass]}`}>
      {children}
    </button>
  )
}
