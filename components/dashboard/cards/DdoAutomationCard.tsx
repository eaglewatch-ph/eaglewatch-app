import { CardShell } from '../CardShell'
import { getDdoAutomationStatus } from '@/lib/dashboard/actions/ddo-automation-status'
import DdoAutomationPreviewButton from './DdoAutomationPreviewButton'

export async function DdoAutomationCard() {
  const d = await getDdoAutomationStatus()
  return (
    <CardShell
      cardKey="ddo-automation"
      title="DDO automation"
      subtitle="Auto-generate + overdue-digest health · stale heartbeat or a failed run = red"
      heroNum={d.heroNum}
      severity={d.severity}
      spanCols={4}
      viewAllHref="/dashboard/admin/materials/duty-detail-order"
      viewAllLabel="Open command center →"
      asOfMs={d.asOfMs}
    >
      <div className="space-y-1 text-sm">
        {d.stale && (
          <div className="rounded-md bg-rose-50 px-2.5 py-1 text-xs text-rose-800">
            ⚠ Cron heartbeat stale — automation may not be running.
          </div>
        )}
        <div className="text-gray-700"><span className="text-gray-500">Autogen:</span> {d.autogenLine}</div>
        <div className="text-gray-700"><span className="text-gray-500">Overdue digest:</span> {d.digestLine}</div>
        <div className="text-gray-700"><span className="text-gray-500">Second reminder:</span> {d.reminderLine}</div>
        <div className="text-gray-700"><span className="text-gray-500">Auto-email:</span> {d.cadenceLine}</div>
        <div className="text-gray-500">{d.nextAutogenLine}</div>
        <div className="pt-1"><DdoAutomationPreviewButton /></div>
      </div>
    </CardShell>
  )
}
