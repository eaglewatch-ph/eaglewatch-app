// components/awol/DisciplineCaseChip.tsx
// Linked-discipline-case pill shown on AWOL Active/Resolved rows and the
// profile AWOL history block. next/link Link + no hooks so it renders from
// server AND client components (and gives client-side soft navigation).
// ?case=<iasId> auto-opens the workbench drawer (resolveSeedCase matches
// ias_records.id).
import Link from 'next/link'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function DisciplineCaseChip({ iasId, blotterCaseNo }: { iasId: string; blotterCaseNo: string }) {
  const text = blotterCaseNo || 'Discipline case'
  return (
    <Link
      href={`/dashboard/admin/discipline-cases?case=${iasId}`}
      className={`inline-flex items-center hover:underline ${TAP_MD}`}
      title="Open the discipline case"
      // The accessible name starts with the visible text (WCAG 2.5.3).
      aria-label={`${text}, open the discipline case`}
    >
      <StatusChip tone="info">{text}</StatusChip>
    </Link>
  )
}
