// "Held, by reason" on the Overview: a short summary that links each reason into the Held tab, plus the "Fix store links" shortcut.
import Link from 'next/link'
import { Card, CardContent } from '@/components/ui/card'
import { MCDO_ADMIN_PATHS, heldHref } from '@/lib/mcdo-form/routes'
import type { McdoProgressView } from '@/lib/mcdo-form/progress'

const FIX_STORE_LINKS = '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile?held=1'

export default function HeldSummaryCard({ heldByReason }: { heldByReason: McdoProgressView['heldByReason'] }) {
  return (
    <Card className="gap-3 py-4" data-testid="mcdo-held-summary">
      <CardContent className="grid gap-3 px-4">
        <h2 className="text-base font-semibold text-gray-900">Held, by reason</h2>
        {heldByReason.length === 0 ? <p className="text-sm text-gray-500">Nothing is held.</p> : (
          <ul className="grid gap-1 text-sm">
            {heldByReason.map((h) => (
              <li key={h.label} className="flex items-center justify-between gap-2">
                <span>{h.label}</span>
                {h.reason
                  ? <Link className="tabular-nums text-blue-700 hover:underline" href={heldHref(MCDO_ADMIN_PATHS.held, h.reason)}>{h.count} held</Link>
                  : <span className="tabular-nums">{h.count} held</span>}
              </li>
            ))}
          </ul>
        )}
        <p className="text-sm">
          <Link className="text-blue-700 hover:underline" href={MCDO_ADMIN_PATHS.held}>See all held reports</Link>
          {' · '}
          <Link className="text-blue-700 hover:underline" href={FIX_STORE_LINKS}>Fix store links</Link>
        </p>
      </CardContent>
    </Card>
  )
}
