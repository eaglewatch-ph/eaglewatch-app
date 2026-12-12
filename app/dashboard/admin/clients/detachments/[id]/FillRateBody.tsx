import { Suspense } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import YearTabStrip from '@/components/admin/profile/YearTabStrip'
import FillRateHeatmap from './FillRateHeatmap'
import { listFillRateYearsWithData } from './fill-rate-queries'
import { visibleFillRateYears } from './manhours-collapse'

export default async function FillRateBody({ detachmentId, detachmentName, year, yearNow, period }: {
  detachmentId: string; detachmentName: string; year: number; yearNow: number; period?: string
}) {
  const candidates = [yearNow, yearNow - 1, yearNow - 2]
  const withData = await listFillRateYearsWithData(detachmentId, candidates)
  const shown = visibleFillRateYears({ candidates, withData, current: yearNow, selected: year })
  // Plain anchors reload the page, so keep the tab (and the picked payroll period) in the URL.
  const hrefFor = (y: number) => `?tab=manhours${period ? `&period=${encodeURIComponent(period)}` : ''}&fr_year=${y}#fill-rate`
  return (
    <>
      {shown.length > 1 && <YearTabStrip availableYears={shown} currentYear={year} hrefFor={hrefFor} />}
      {/* `key` on the year so switching tabs re-suspends and shows the skeleton. */}
      <Suspense key={year} fallback={<Skeleton className="h-40 w-full rounded-lg" />}>
        <FillRateHeatmap detachmentId={detachmentId} detachmentName={detachmentName} year={year} />
      </Suspense>
    </>
  )
}
