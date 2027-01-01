'use client'

// What stands between the user and a save, near the Save button.

import { OctagonAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import type { OrderSave } from './useOrderSave'

export default function SaveNotices({ save }: { save: OrderSave }) {
  return (
    <>
      {save.loadError && <LoadFailedAlert what="the sheet" error={save.loadError} onRetry={save.reload} />}
      {save.error && (
        <Alert variant="destructive">
          <OctagonAlert aria-hidden="true" />
          <AlertDescription className="break-words text-danger-fg">{save.error}</AlertDescription>
        </Alert>
      )}
      {save.problem && <p role="alert" className="text-sm text-danger-fg">{save.problem}</p>}
      {save.blocked && <p className="text-sm text-danger-fg">Fix what is marked as stopping the save, then save.</p>}
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{save.loading ? 'Checking the sheet…' : ''}</p>
    </>
  )
}
