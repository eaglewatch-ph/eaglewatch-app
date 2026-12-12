import { cn } from '@/lib/utils'
import { STAGE_LABEL, STAGE_PILL } from '@/lib/ci-stats/format'
import type { Stage } from '@/lib/ci-stats/types'
export function StagePill({ stage, short = false }: { stage: Stage; short?: boolean }) {
  const label = short && stage === 'resolved' ? 'Resolved' : STAGE_LABEL[stage]
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset', STAGE_PILL[stage])}>{label}</span>
}
