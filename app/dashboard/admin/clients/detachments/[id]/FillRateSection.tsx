// app/dashboard/admin/clients/detachments/[id]/FillRateSection.tsx
//
// The daily fill-rate heatmap and its year switcher, lifted out of page.tsx so
// the year-long scan behind it stops blocking the profile's shell.
//
// listDetachmentFillRateForYear pages through every 'present' dtr_entries row
// for the detachment across a whole calendar year (fetchAllRows, 1000 rows a
// page) and then derives a required-vs-actual figure per day — comfortably the
// heaviest read on the page, and one nothing above the fold depends on. The
// chrome renders immediately; FillRateBody suspends (year probe + strip + grid).
import { Suspense } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import FillRateBody from './FillRateBody'

export default function FillRateSection({
  detachmentId,
  detachmentName,
  year,
  yearNow,
  period,
}: {
  detachmentId: string
  detachmentName: string
  year: number
  yearNow: number
  period?: string
}) {
  return (
    <section id="fill-rate" className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
      <h2 className="text-base font-semibold text-gray-900">Fill rate</h2>
      <Suspense fallback={<Skeleton className="h-40 w-full rounded-lg" />}>
        <FillRateBody
          detachmentId={detachmentId}
          detachmentName={detachmentName}
          year={year}
          yearNow={yearNow}
          period={period}
        />
      </Suspense>
    </section>
  )
}
