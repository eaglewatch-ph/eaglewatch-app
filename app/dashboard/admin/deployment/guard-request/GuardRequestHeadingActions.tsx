'use client'

// The two page-heading actions of the Guard Requests list: New Request (the page's one main action) and Export. They are client
// components because the quick-file modal and the CSV export are, and the page that mounts them is a server component.
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { exportColumns, exportFilename } from './export-columns'
import { exportGuardRequestRows } from './export-actions'

/** `canEdit` false pins the modal to requests: a Deployment view-only admin may file requests, but the server refuses movements. */
export function GuardRequestNewButton({ canEdit = false }: { canEdit?: boolean }) {
  const quickFile = useQuickFile()
  return (
    <Button type="button" className={TAP_MD} onClick={() => quickFile.open({ kind: 'request', lockKind: !canEdit, audience: 'admin', scope: { mode: 'admin' } })}>
      <Plus aria-hidden="true" />New Request
    </Button>
  )
}

/** Full filtered list as CSV, fetched on click by a server action (not serialized into the page). */
/** `today` comes from the server render (a client render never reads the clock). */
export function GuardRequestExportButton({ exportParams, today }: { exportParams: Record<string, string | undefined>; today: string }) {
  return (
    <ListExportMenu
      label="Guard Requests"
      triggerLabel="Export"
      csv={{
        filename: `${exportFilename}-${today}.csv`,
        columns: exportColumns,
        fetchRows: () => exportGuardRequestRows(exportParams),
      }}
    />
  )
}
