// components/reports/dq-fix/DqFixButton.tsx
'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DqFix } from '@/lib/store-shifts/dq-fix-suggest'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { ResolveDriftRowButton } from '@/app/dashboard/admin/master-lists/stores/BulkResolveDrift'
import FixDqDialog from './FixDqDialog'
import { runnableOptions } from './runnable-options'

type Props = {
  fix: DqFix | undefined
  drift?: DriftingStore
  dayOnly: boolean
  /** Server-supplied PHT date (DqFixContext.today); caps the terminate End date. */
  today?: string
  canEditMasterLists: boolean
  canEditClients: boolean
  canViewDetachments: boolean
  /** The SA of this store and shift was already asked this week (from DqFixContext.backfill[detId].asked). */
  alreadyAsked?: boolean
  /** The button's word; the accessible name adds the store and shift. */
  label?: string
}

export default function DqFixButton({ fix, drift, dayOnly, today, canEditMasterLists, canEditClients, canViewDetachments, alreadyAsked, label = 'Fix' }: Props) {
  const [open, setOpen] = useState(false)
  if (!fix) return null
  if (fix.primary.action === 'resolve_drift') {
    return drift && canEditMasterLists ? <ResolveDriftRowButton store={drift} /> : null
  }
  const options = runnableOptions(fix, { masterLists: canEditMasterLists, clients: canEditClients, viewDetachments: canViewDetachments })
  if (options.length === 0) return null
  return (
    <>
      <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setOpen(true)}
        aria-label={`${label} ${fix.store} ${fix.shift} shift`}>
        {label}
      </Button>
      {open && <FixDqDialog fix={fix} options={options} dayOnly={dayOnly} today={today} canNotifySa={canEditMasterLists} alreadyAsked={alreadyAsked} open={open} onOpenChange={setOpen} />}
    </>
  )
}
