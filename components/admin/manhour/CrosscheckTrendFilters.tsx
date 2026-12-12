'use client'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import type { Family, GroupBy, Metric } from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const GROUP_LABELS: Record<GroupBy, string> = {
  detachment: 'Detachment',
  supervisor: 'Supervisor',
  violation_type: 'Violation type',
  status: 'Status',
}
const FAMILY_LABELS: Record<Family, string> = {
  all: 'All families',
  coupled: 'Crosscheck (coupled)',
  blind: 'Import-time (blind)',
}

export function CrosscheckTrendFilters({
  groupBy, family, metric, windowSize, groupByOptions, onChange, busy,
}: {
  groupBy: GroupBy
  family: Family
  metric: Metric
  windowSize: number
  groupByOptions: GroupBy[]
  busy?: boolean
  onChange: (patch: Partial<{ groupBy: GroupBy; family: Family; metric: Metric; windowSize: number }>) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={groupBy} onValueChange={(v) => onChange({ groupBy: v as GroupBy })}>
        <SelectTrigger className={cn(TAP_MD, 'h-8 w-[150px] text-xs')}><SelectValue /></SelectTrigger>
        <SelectContent>
          {groupByOptions.map((g) => (
            <SelectItem key={g} value={g} className="text-xs">{GROUP_LABELS[g]}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={family} onValueChange={(v) => onChange({ family: v as Family })}>
        <SelectTrigger className={cn(TAP_MD, 'h-8 w-[170px] text-xs')}><SelectValue /></SelectTrigger>
        <SelectContent>
          {(['all', 'coupled', 'blind'] as Family[]).map((f) => (
            <SelectItem key={f} value={f} className="text-xs">{FAMILY_LABELS[f]}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <div className="inline-flex overflow-hidden rounded-md border border-gray-200 text-xs">
        {(['count', 'rate'] as Metric[]).map((m) => (
          <button key={m} type="button" onClick={() => onChange({ metric: m })}
            className={cn('px-3 py-1', metric === m ? 'bg-indigo-600 text-white' : 'bg-white text-gray-700', TAP_MD)}>
            {m === 'count' ? 'Count' : 'Rate /100'}
          </button>
        ))}
      </div>

      <Select value={String(windowSize)} onValueChange={(v) => onChange({ windowSize: Number(v) })}>
        <SelectTrigger className={cn(TAP_MD, 'h-8 w-[130px] text-xs')}><SelectValue /></SelectTrigger>
        <SelectContent>
          {[6, 12, 24].map((n) => (
            <SelectItem key={n} value={String(n)} className="text-xs">Last {n} periods</SelectItem>
          ))}
        </SelectContent>
      </Select>

      {busy && <span className="text-xs text-gray-400">Updating…</span>}
    </div>
  )
}
