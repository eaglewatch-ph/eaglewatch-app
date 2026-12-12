// components/detachment/GlanceCell.tsx
// The one shared KPI tile of the "At a glance" strip (replaces the copy-pasted
// KpiCell / CommuteCell / Doc201Cell). Server-safe: no client hooks.
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { GlanceStatus } from '@/lib/detachment-health/glance-cells'

export default function GlanceCell({
  label, value, sub, status = 'ok', href,
}: {
  label: string
  value: string
  sub?: string
  status?: GlanceStatus
  href?: string
}) {
  const valueColor =
    status === 'red' ? 'text-red-700'
      : status === 'amber' ? 'text-amber-700'
        : status === 'nodata' ? 'text-gray-400'
          : 'text-gray-900'
  const inner = (
    <>
      <div className={`text-base font-bold ${valueColor}`}>{value}</div>
      <div className="mt-0.5 text-[10px] uppercase tracking-wider text-gray-500">{label}</div>
      {sub && <div className="mt-0.5 text-[10px] text-gray-500">{sub}</div>}
    </>
  )
  if (href) {
    return (
      <a
        href={href}
        className={cn(TAP_MD, '-m-1 flex flex-col justify-center rounded-md p-1 text-center hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-200')}
        title={`View details: ${label}`}
      >
        {inner}
      </a>
    )
  }
  return <div className="text-center">{inner}</div>
}
