import type { DayProgress } from '@/lib/sa-payroll/queue-day-progress'

export default function DayProgressCell({ progress }: { progress: DayProgress | null | undefined }) {
  if (progress === undefined) return <span className="text-xs text-gray-300">—</span>
  if (progress === null) return <span className="text-xs text-gray-400" title="Review progress unavailable">—</span>
  const done = progress.mine >= progress.total
  return (
    <span data-complete={done ? 'true' : 'false'} title={`Reviewed by you: ${progress.mine} of ${progress.total} days`}
      className={done ? 'text-xs font-medium text-green-700' : 'text-xs text-gray-700'}>
      {progress.mine}/{progress.total}
    </span>
  )
}
