import DetachmentFillRateHeatmap from '@/components/admin/profile/DetachmentFillRateHeatmap'
import { listDetachmentFillRateForYear } from './fill-rate-queries'
import { isEmptyFillRateYear } from './manhours-collapse'

/** The year-long scan + grid for one year; a year with nothing required or present prints a sentence, not a blank grid. */
export default async function FillRateHeatmap({ detachmentId, detachmentName, year }: { detachmentId: string; detachmentName: string; year: number }) {
  const rows = await listDetachmentFillRateForYear(detachmentId, year)
  if (isEmptyFillRateYear(rows)) return <p className="py-6 text-center text-sm text-gray-400">No fill-rate data for {year} yet.</p>
  return <DetachmentFillRateHeatmap detachmentName={detachmentName} year={year} rows={rows} />
}
