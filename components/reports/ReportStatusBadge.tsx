// Displays a colored pill badge for report statuses.
import { Badge } from '@/components/ui/badge'

const CONFIGS: Record<string, { label: string; className: string }> = {
  on_duty:      { label: 'On Duty',                   className: 'bg-green-100 text-green-800 hover:bg-green-100' },
  day_off:      { label: 'Day Off',                   className: 'bg-gray-100 text-gray-600 hover:bg-gray-100' },
  start:        { label: 'Start',                     className: 'bg-blue-100 text-blue-800 hover:bg-blue-100' },
  end:          { label: 'End',                       className: 'bg-purple-100 text-purple-800 hover:bg-purple-100' },
  DS:           { label: 'Day Shift',                 className: 'bg-yellow-100 text-yellow-800 hover:bg-yellow-100' },
  NS:           { label: 'Night Shift',               className: 'bg-indigo-100 text-indigo-800 hover:bg-indigo-100' },
  // ReviewStatus (SA Critical Incident / SA Inspection — keep for backward compat)
  pending:      { label: 'Pending',                   className: 'bg-gray-100 text-gray-600 hover:bg-gray-100' },
  reviewed:     { label: 'Reviewed & Email Sent',     className: 'bg-blue-100 text-blue-800 hover:bg-blue-100' },
  // UirReviewStatus additions
  for_revision: { label: 'For Revision',             className: 'bg-amber-100 text-amber-800 hover:bg-amber-100' },
  rejected:     { label: 'Rejected',                  className: 'bg-red-100 text-red-800 hover:bg-red-100' },
  approved:     { label: 'Approved',                  className: 'bg-green-100 text-green-800 hover:bg-green-100' },
  // Other statuses
  acknowledged: { label: 'Acknowledged',              className: 'bg-green-100 text-green-800 hover:bg-green-100' },
  unresolved:   { label: 'Unresolved',                className: 'bg-amber-100 text-amber-800 hover:bg-amber-100' },
  resolved:     { label: 'Resolved',                  className: 'bg-emerald-100 text-emerald-800 hover:bg-emerald-100' },
  email_sent:   { label: 'Reviewed & Email Sent',     className: 'bg-blue-100 text-blue-800 hover:bg-blue-100' },
}

interface ReportStatusBadgeProps {
  value: string
}

export default function ReportStatusBadge({ value }: ReportStatusBadgeProps) {
  const config = CONFIGS[value] ?? { label: value, className: 'bg-gray-100 text-gray-600 hover:bg-gray-100' }
  return (
    <Badge variant="outline" className={config.className}>
      {config.label}
    </Badge>
  )
}
