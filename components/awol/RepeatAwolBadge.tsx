// components/awol/RepeatAwolBadge.tsx
import { ordinalAwol, isRepeatOffender } from '@/lib/awol/repeat-awol'
import { StatusChip } from '@/components/ui/status-chip'

export function RepeatAwolBadge({ priorCount }: { priorCount: number }) {
  if (!isRepeatOffender(priorCount)) return null
  return (
    <span title={`${priorCount} prior AWOL case(s) on record`}>
      <StatusChip tone="warning" icon="attention">{ordinalAwol(priorCount)}</StatusChip>
    </span>
  )
}
