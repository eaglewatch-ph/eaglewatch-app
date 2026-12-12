// app/dashboard/admin/deployment/expiring-files/overview/LicenseOffScreenList.tsx
// Client file only because the list is a ResponsiveTable (render functions cannot cross from a server component). LicenseOffScreenSection stays a
// server component and passes just the ten rows it shows, so the rest of the 8-week window never reaches the browser.
'use client'

import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { licenseChange } from '@/lib/doc201/license-history'
import type { OffScreenChange } from '@/lib/doc201/license-offscreen'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

function ChangeText({ c }: { c: OffScreenChange }) {
  const ch = licenseChange(c.oldExpiry, c.newExpiry)
  switch (ch.kind) {
    case 'changed':
      return <><PhtDate ymd={ch.from} className="text-muted-foreground" /> → <PhtDate ymd={ch.to} className="font-medium text-foreground" /></>
    case 'set':
      return <>set to <PhtDate ymd={ch.to} className="font-medium text-foreground" /></>
    case 'cleared':
      return <>cleared</>
    default:
      return <>—</>
  }
}

/** The guard's name as a link to their 201 Documents tab; the link colour sits on the anchor itself. */
const guardLink = (c: OffScreenChange) => (
  <a
    href={`/dashboard/admin/human-resources/employees/${c.employeeId}?tab=documents`}
    className={cn('inline-flex items-center font-medium text-link hover:underline', TAP_MD)}
  >
    {c.guardName}{c.guardCode ? ` (${c.guardCode})` : ''}
  </a>
)

const COLUMNS: RTColumn<OffScreenChange>[] = [
  { id: 'guard', label: 'Guard', card: 'name', render: guardLink },
  { id: 'when', label: 'When', card: 'fact', tdClassName: 'whitespace-nowrap text-foreground', render: (c) => <PhtDateTime value={c.changedAt} preset="medium" /> },
  { id: 'expiry', label: 'Expiry', cardLabel: 'Expiry change', tdClassName: 'whitespace-nowrap tabular-nums text-foreground', render: (c) => <ChangeText c={c} /> },
]

export default function LicenseOffScreenList({ rows, labelledBy }: { rows: OffScreenChange[]; labelledBy: string }) {
  return <ResponsiveTable columns={COLUMNS} rows={rows} rowKey={(c) => c.id} cardVariant="list" ariaLabelledBy={labelledBy} />
}
