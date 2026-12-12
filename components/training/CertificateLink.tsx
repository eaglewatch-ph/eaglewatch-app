// Shared "download certificate" link used across every certificate surface
// (guard My-Records, guard portal home, admin employee profile, refreshers lens)
// so the action speaks ONE visual language: same Award icon, same indigo accent,
// two emphasis tiers. Plain <a> (no hooks) → safe to import from both server and
// client components. Opens the gated PDF route in a new tab.
import { Award } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface CertificateLinkProps {
  scope: 'module' | 'curriculum'
  /** moduleId (scope='module') or curriculumId (scope='curriculum'). */
  id: string
  /** When set, appends ?as=<id> — the route honours it only for admins. */
  previewAs?: string
  /** 'compact' = outline pill for dense lists/tables; 'prominent' = filled CTA. */
  variant?: 'compact' | 'prominent'
  /** Subject name, woven into the aria-label for screen readers. */
  subjectName?: string
  /** Override the visible text (defaults: 'Certificate' / 'Download certificate'). */
  label?: string
  className?: string
}

const COMPACT =
  `inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition-colors hover:border-indigo-300 hover:bg-indigo-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 focus-visible:ring-offset-1 active:bg-indigo-100 ${TAP_MD}`

const PROMINENT =
  `inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 active:bg-indigo-800 ${TAP_MD}`

export function CertificateLink({
  scope,
  id,
  previewAs,
  variant = 'compact',
  subjectName,
  label,
  className,
}: CertificateLinkProps) {
  const base = variant === 'prominent' ? PROMINENT : COMPACT
  const href = `/dashboard/training/certificate/${scope}/${id}${previewAs ? `?as=${previewAs}` : ''}`
  const text = label ?? (variant === 'prominent' ? 'Download certificate' : 'Certificate')
  const aria = `Download ${scope} certificate${subjectName ? ` for ${subjectName}` : ''} — opens a PDF in a new tab`
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={aria}
      className={className ? `${base} ${className}` : base}
    >
      <Award aria-hidden="true" className={variant === 'prominent' ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
      {text}
    </a>
  )
}
