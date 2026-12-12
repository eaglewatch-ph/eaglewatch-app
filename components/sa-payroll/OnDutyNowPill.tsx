import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

/**
 * Neutral "the SA is still on shift" marker — a Start under 24h old that can
 * still pair (lib/sa-payroll/on-duty-now.ts). Never red: it is not a problem.
 * No hooks, no clock read, so it renders the same in server and client trees.
 */
export default function OnDutyNowPill({ at, className }: { at: string; className?: string }) {
  return (
    <span
      data-testid="on-duty-now-pill"
      title="Filed Start of Duty and is still on shift (under 24h). Not counted as an incomplete duty."
      className={cn(
        'inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-800',
        className,
      )}
    >
      <span aria-hidden className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
      On duty now · since <PhtDateTime value={at} preset="monthDay" />
    </span>
  )
}
