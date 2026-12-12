// components/dashboard/cards/AugmentationExposureCard.tsx
// "Active temporary augmentations by client" — Deployment/Accounting
// awareness card. Mirrors OutGuardsCard's structure: chip row (top-line
// figures) + a compact by-client list + CSV export of the underlying rows.
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardExportMenu } from '../CardExportMenu'
import { getAugmentationExposureCardData, type AugmentationExposureExportRow } from '@/lib/dashboard/actions/augmentation-exposure'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// Only string-key fields — no function fields — to remain serializable across
// the Server→Client boundary when passed to the CardExportMenu client component.
const csvColumns: ColumnDef<AugmentationExposureExportRow>[] = [
  { label: 'Client', field: 'client_name' },
  { label: 'Detachment', field: 'detachment_name' },
  { label: 'Tenant', field: 'tenant_name' },
  { label: 'Augmenting guard', field: 'augmenting_guard' },
  { label: 'Start date', field: 'report_date' },
  { label: 'End date', field: 'end_date' },
  { label: 'Guards', field: 'guards_count' },
  { label: 'Hours/day', field: 'hours_per_day' },
  { label: 'Days in range', field: 'days_in_range' },
  { label: 'Manhours', field: 'manhours' },
]

export async function AugmentationExposureCard() {
  const { card, chips, exportRows } = await getAugmentationExposureCardData()

  return (
    <CardShell
      cardKey="augmentation-exposure"
      title="Active temporary augmentations — by client"
      subtitle="Approved · not yet completed · covers today · ≥5 = amber, ≥15 = red"
      heroNum={card.heroNum}
      severity={card.severity}
      viewAllHref={card.viewAllHref}
      viewAllLabel="Open Daily Reports →"
      asOfMs={card.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Active temporary augmentations — by client"
          filename={`augmentation-exposure-${getRequestTodayPHT()}.csv`}
          rows={exportRows}
          columns={csvColumns}
        />
      }
    >
      {/* Top-line figures */}
      <p className="text-[11px] text-gray-600 mb-2">
        <span className="font-semibold tabular-nums">{chips.totalManhours.toLocaleString('en-PH')}</span> total manhours
        {' · '}<span className="font-semibold tabular-nums">{chips.clientCount}</span> client{chips.clientCount === 1 ? '' : 's'}
        {' · '}<span className="font-semibold tabular-nums">{chips.guardCount}</span> augmenting guard{chips.guardCount === 1 ? '' : 's'}
      </p>

      {/* Top clients by manhour exposure */}
      <CardItemList items={card.items} maxVisible={6} emptyMessage={card.emptyMessage ?? 'No active temporary augmentations.'} />
    </CardShell>
  )
}
