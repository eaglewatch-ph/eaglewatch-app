import { cn } from '@/lib/utils'

/** Small badge shown wherever an inspection has a live (unrevoked, unexpired) public
 *  client share link. Purely presentational — liveness is decided by the
 *  caller (server batch query for rows/detail, or a prop for the drawer). */
export function InspectionLiveLinkChip({ className }: { className?: string }) {
  return (
    <span
      title="A public client share link is live for this inspection report"
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200',
        className,
      )}
    >
      🌐 Link live
    </span>
  )
}
