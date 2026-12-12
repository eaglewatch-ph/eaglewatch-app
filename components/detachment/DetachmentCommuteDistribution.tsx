// components/detachment/DetachmentCommuteDistribution.tsx
'use client'
// Client wrapper so the hrefForGrade FUNCTION prop never crosses the RSC
// boundary — the server card passes plain data (distribution + detachmentId).
import TravelDistributionBar from '@/app/dashboard/admin/deployment/accessibility/TravelDistributionBar'
import type { GradeSlice } from '@/lib/accessibility/travel-stats'
import type { TravelGrade } from '@/lib/accessibility/travel-bands'

export function DetachmentCommuteDistribution({
  distribution, detachmentId,
}: { distribution: GradeSlice[]; detachmentId: string }) {
  const hrefForGrade = (g: TravelGrade) =>
    `/dashboard/admin/deployment/accessibility?tab=travel&detachment=${detachmentId}&grade=${g}`
  return <TravelDistributionBar distribution={distribution} activeGrade={null} hrefForGrade={hrefForGrade} />
}
