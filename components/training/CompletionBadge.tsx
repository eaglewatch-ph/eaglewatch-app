// The guard-side counterpart to CertificateLink. Certificates are HR-issued —
// guards are shown that a module/track is COMPLETE, not a printable PDF (the
// certificate route is admin-gated in app/dashboard/training/loader.ts).
// Same two emphasis tiers as CertificateLink so the surfaces stay symmetrical
// when an admin previews a guard's portal; emerald reads "done" against the
// indigo the certificate action uses. Plain markup (no hooks) → safe to import
// from both server and client components.
import { CheckCircle2 } from 'lucide-react'

export interface CompletionBadgeProps {
  /** 'compact' = outline pill for dense lists/tables; 'prominent' = filled banner. */
  variant?: 'compact' | 'prominent'
  /** Override the visible text (defaults: 'Completed' / 'Completed'). */
  label?: string
  /** Prominent only — explanatory second line under the label. */
  detail?: string
  className?: string
}

const COMPACT =
  'inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-700'

const PROMINENT =
  'flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800'

export function CompletionBadge({
  variant = 'compact',
  label = 'Completed',
  detail,
  className,
}: CompletionBadgeProps) {
  const base = variant === 'prominent' ? PROMINENT : COMPACT
  const cls = className ? `${base} ${className}` : base
  if (variant === 'prominent') {
    return (
      <div className={cls}>
        <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
        <span>
          <span className="font-semibold">{label}</span>
          {detail && <span className="mt-0.5 block text-xs text-emerald-700">{detail}</span>}
        </span>
      </div>
    )
  }
  return (
    <span className={cls}>
      <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5" />
      {label}
    </span>
  )
}
