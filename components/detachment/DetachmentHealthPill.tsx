// components/detachment/DetachmentHealthPill.tsx
import { healthPillVariant, type HealthKpiSnapshot } from '@/lib/detachment-health/pill-variant'

export function DetachmentHealthPill({ kpis }: { kpis: HealthKpiSnapshot }) {
  const { variant, issueCount } = healthPillVariant(kpis)
  const styles = {
    green: 'bg-emerald-100 text-emerald-800',
    amber: 'bg-amber-100 text-amber-800',
    red: 'bg-red-100 text-red-800',
  }[variant]
  const label =
    variant === 'green' ? '● Healthy' : `● ${issueCount} issue${issueCount === 1 ? '' : 's'}`
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${styles}`}
      role="status"
      aria-label={`Detachment health: ${label}`}
    >
      {label}
    </span>
  )
}
