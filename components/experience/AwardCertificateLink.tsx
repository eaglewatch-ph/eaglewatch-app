// components/experience/AwardCertificateLink.tsx
// "Print certificate" action for one AWARDED milestone-award row: the same
// outline button as the Awards worklist's Awarded tab, opening the PDF in a new
// tab. A loyalty-milestone certificate, not a training certificate (that one is
// components/training/CertificateLink.tsx). Plain <a> (no hooks) → safe from
// both server and client components. Used on the profile's Service awards card.
import { Award } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface AwardCertificateLinkProps {
  awardId: string
  /** Woven into the aria-label for screen readers. */
  subjectName?: string
}

export function AwardCertificateLink({ awardId, subjectName }: AwardCertificateLinkProps) {
  const href = `/dashboard/admin/human-resources/experience/awards/certificate?award=${encodeURIComponent(awardId)}`
  const aria = `Print milestone certificate${subjectName ? ` for ${subjectName}` : ''} — opens a PDF in a new tab`
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      <a href={href} target="_blank" rel="noopener noreferrer" aria-label={aria} className={cn('inline-flex items-center', TAP_MD)}>
        <Award aria-hidden="true" /> Print certificate
      </a>
    </Button>
  )
}
