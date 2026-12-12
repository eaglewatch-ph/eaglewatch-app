// app/dashboard/reports/admin/sa-payroll/[id]/DmcFixesCard.tsx
// "Sound-off fixes in <period>" on the DMC review page, so the reviewer sees what was corrected before judging the hours. Read-only: the Revert button is
// left off (controls={{}}); reverting lives on the Corrections page, which this card links to.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import CorrectionHistory from '@/components/reports/sa-payroll/CorrectionHistory'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import type { DmcFixesResult } from '@/lib/sa-payroll/corrections/dmc-fixes'

export default function DmcFixesCard({ result, saId, periodCode }: { result: DmcFixesResult; saId: string; periodCode: string }) {
  if (!result.ok) {
    return <p id="fixes" role="status" className="text-xs text-gray-500">Couldn&apos;t load this period&apos;s sound-off fixes — reload to retry.</p>
  }
  if (result.items.length === 0) return null
  return (
    <section id="fixes" aria-labelledby="dmc-fixes-heading" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="dmc-fixes-heading" className="text-sm font-semibold text-gray-900">Sound-off fixes in {periodCode} ({result.items.length})</h2>
        <Link href={correctionsHref({ sa: saId })} className={cn('inline-flex items-center text-xs text-blue-700 underline', TAP_MD)}>Open on the Corrections page</Link>
      </div>
      <CorrectionHistory items={result.items} controls={{}} soundoffLinks />
    </section>
  )
}
