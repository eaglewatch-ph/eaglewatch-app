// app/dashboard/admin/deployment/expiring-files/overview/NoDateLicenceLink.tsx
//
// "N guards with no licence date ->" beside the Renewals due by month calendar: those guards are on no calendar cell (the calendar counts
// employees.license_expiry_date), so this is the way from the Overview to the Licences tab's "No licence date" window. Presentational and
// server/client neutral; the count comes from loadNoDateCount under NO_DATE_COUNT_PARAMS (null on failure = nothing shown, never a 0).
import Link from 'next/link'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { noDateLicenceHref, noDateLicenceLabel } from './due-by-month-links'

export default function NoDateLicenceLink({ count }: { count: number | null }) {
  const label = noDateLicenceLabel(count)
  if (!label) return null
  return (
    <Link
      href={noDateLicenceHref()}
      title="Opens the Licences list: active guards with no licence date, who are on no calendar month"
      className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-gray-700 hover:underline')}
    >
      {label} →
    </Link>
  )
}
