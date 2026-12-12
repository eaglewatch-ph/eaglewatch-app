import { cn } from '@/lib/utils'
import type { CaseStatus } from './lib/case-status'
import type { DeviationSource } from './lib/types'

const ACTION_LABELS: Record<string, string> = {
  warning: 'Warning',
  suspension: 'Suspension',
  defer_suspension: 'Deferred suspension',
  stagger_suspension: 'Staggered suspension',
  dismissal: 'Dismissal',
}

export function StatusPill({ status }: { status: CaseStatus }) {
  if (status.kind === 'for_ias_filing')
    return <span className="inline-flex rounded-full bg-blue-100 text-blue-700 px-2 py-0.5 text-xs font-medium">For IAS filing</span>
  if (status.kind === 'voided')
    return <span className="inline-flex rounded-full bg-gray-200 text-gray-600 px-2 py-0.5 text-xs font-medium">Voided</span>
  if (status.kind === 'actioned')
    return <span className="inline-flex rounded-full bg-emerald-100 text-emerald-700 px-2 py-0.5 text-xs font-medium">Actioned — {ACTION_LABELS[status.action] ?? status.action}</span>
  // needs_action
  return (
    <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
      status.stalled ? 'bg-rose-100 text-rose-700' : 'bg-rose-50 text-rose-600')}>
      Needs action · {status.days}d{status.stalled ? ' · stalled' : ''}
    </span>
  )
}

const SOURCE_LABELS: Record<DeviationSource, string> = {
  biometric: 'Biometric',
  single_post: 'Single-post',
  arrival: 'Arrival',
  deviation_queue: 'Deviation queue',
  awol: 'AWOL',
  manual: 'Manual',
}
const SOURCE_STYLES: Record<DeviationSource, string> = {
  biometric: 'bg-indigo-50 text-indigo-700',
  single_post: 'bg-rose-50 text-rose-700',
  arrival: 'bg-amber-50 text-amber-700',
  deviation_queue: 'bg-sky-50 text-sky-700',
  awol: 'bg-red-50 text-red-700',
  manual: 'bg-gray-100 text-gray-600',
}

export function SourceChip({ source }: { source: DeviationSource }) {
  return <span className={cn('inline-flex rounded px-1.5 py-0.5 text-xs', SOURCE_STYLES[source])}>{SOURCE_LABELS[source]}</span>
}

export { ACTION_LABELS }
