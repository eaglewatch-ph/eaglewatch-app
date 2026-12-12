// The badge a DAR report shows, after a reload, for each guard the office is holding on it (their time belongs to a site whose payroll for the day is closed).
// Shared by the supervisor cards and the admin form. Renders nothing for an empty list, so a failed lookup shows nothing and never blocks the save.
import type { HeldGuard } from '@/lib/dar/closed-hold-text'
import { heldBadgeText } from '@/lib/dar/closed-hold-text'

export function HeldForOfficeNotice({ held }: { held?: HeldGuard[] }) {
  if (!held || held.length === 0) return null
  return (
    <div role="status" data-testid="held-for-office" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-0.5">
      {held.map(h => (
        <p key={h.guardId}><span className="font-medium">{h.guardName}</span>{' · '}{heldBadgeText(h)}</p>
      ))}
    </div>
  )
}
