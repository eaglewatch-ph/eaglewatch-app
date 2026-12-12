// components/experience/AwardCertificateLink.tsx
// "Print certificate" action for one AWARDED milestone-award row. Mirrors
// components/training/CertificateLink.tsx's visual language exactly (same
// Award icon, same indigo accent, same two-emphasis-tier + new-tab pattern)
// so every certificate action in the app speaks one language — this is a
// different document (a loyalty-milestone certificate, not a training
// certificate) but the same kind of action. Plain <a> (no hooks) → safe from
// both server and client components. Used on the profile's Service Awards
// card AND the Awards worklist's Awarded tab.
import { Award } from 'lucide-react'

export interface AwardCertificateLinkProps {
  awardId: string
  /** Woven into the aria-label for screen readers. */
  subjectName?: string
  /** 'compact' = outline pill for dense lists/tables/rows; 'prominent' = filled CTA. */
  variant?: 'compact' | 'prominent'
  className?: string
}

const COMPACT =
  'inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition-colors hover:border-indigo-300 hover:bg-indigo-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:ring-offset-1 active:bg-indigo-100'

const PROMINENT =
  'inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 active:bg-indigo-800'

export function AwardCertificateLink({
  awardId,
  subjectName,
  variant = 'compact',
  className,
}: AwardCertificateLinkProps) {
  const href = `/dashboard/admin/human-resources/experience/awards/certificate?award=${encodeURIComponent(awardId)}`
  const aria = `Print milestone certificate${subjectName ? ` for ${subjectName}` : ''} — opens a PDF in a new tab`
  const base = variant === 'prominent' ? PROMINENT : COMPACT
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={aria}
      className={className ? `${base} ${className}` : base}
    >
      <Award aria-hidden="true" className={variant === 'prominent' ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
      Certificate
    </a>
  )
}
