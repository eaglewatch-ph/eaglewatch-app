import PageSkeleton from '@/components/PageSkeleton'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <PageSkeleton variant="table" />
    </div>
  )
}
