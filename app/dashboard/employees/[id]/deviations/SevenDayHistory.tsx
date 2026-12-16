// The "7th-day duty" section of a guard's Deviations page: seven_day_page for ONE guard across both clients (what the viewer may read is decided by the
// database's row security, so an SA outside the guard's sites sees nothing). A failed read shows an error line, never an empty list.
import { loadSevenDayPage } from '@/lib/seven-day/load'
import { SevenDayHistoryList } from '@/components/seven-day/SevenDayHistoryList'

export default async function SevenDayHistory({ guardId }: { guardId: string }) {
  const res = await loadSevenDayPage({ clientKind: null, guardId, statuses: ['pending_sa', 'for_approval', 'returned', 'approved', 'rejected'], limit: 100 })
  if ('error' in res) return <SevenDayHistoryList groups={[]} totalGroups={0} loadFailed />
  return <SevenDayHistoryList groups={res.data.groups} totalGroups={res.data.total_groups} loadFailed={false} />
}
