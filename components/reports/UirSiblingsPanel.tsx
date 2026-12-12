import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type SiblingUIR = {
  id: string
  uir_ref: string | null
  incident_date: string
  review_status: string
  incident_type: string | null
  risk_category: string | null
}

interface Props {
  siblings: SiblingUIR[]
  dutyStart: string | null
  dutyEnd: string | null
}

export default function UirSiblingsPanel({ siblings, dutyStart, dutyEnd }: Props) {
  if (siblings.length === 0 && !dutyStart && !dutyEnd) return null

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-semibold text-gray-700">Other UIRs This Duty</CardTitle>
        {dutyStart && (
          <p className="text-xs text-gray-400">
            Duty started: <PhtDateTime value={new Date(dutyStart)} preset="short" />
            {dutyEnd ? ` · Ended: ${formatPhtDateTime(new Date(dutyEnd), 'short')}` : ' · Still on duty'}
          </p>
        )}
      </CardHeader>
      <Separator />
      <CardContent className="pt-3">
        {siblings.length === 0 ? (
          <p className="text-xs text-gray-400">No other UIRs found for this duty window.</p>
        ) : (
          <div className="space-y-2">
            {siblings.map((s) => (
              <div key={s.id} className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm text-gray-800 font-medium">
                    {s.uir_ref ?? 'UIR'} · {new Date(s.incident_date).toLocaleTimeString('en-PH', { timeStyle: 'short', timeZone: 'Asia/Manila' })}
                  </p>
                  <p className="text-xs text-gray-500">{s.incident_type ?? s.risk_category ?? '—'}</p>
                </div>
                <div className="flex items-center gap-2">
                  <ReportStatusBadge value={s.review_status} />
                  <Link
                    href={`/dashboard/reports/securityassistant/uir/${s.id}`}
                    className={cn(TAP_MD, 'block text-xs text-blue-600 hover:text-blue-700 font-medium')}
                  >
                    View →
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
