// app/dashboard/admin/deployment/expiring-files/overview/ImportHealthGroup.tsx
//
// The collapsed "Is the data up to date?" group at the bottom of Overview: Freshness, Columns missing from recent imports and the licence-change card. The panels are
// server components passed in as children and ALWAYS rendered (just `hidden` while collapsed), so every inner `<section id>` exists before
// any data streams in and an inbound `#freshness` link has a target.
//
// A native <details> does not reliably open for a hash that targets an element inside it, so the group opens itself (useOpenOnHash: on load,
// `hashchange`, and a click on an in-page link to the group or a panel inside it), then scrolls the target into view. The header is a real
// button (aria-expanded / aria-controls).
'use client'

import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { IMPORT_HEALTH_ID } from './import-health-hash'
import { useOpenOnHash } from './use-open-on-hash'

const BODY_ID = 'import-health-body'

export default function ImportHealthGroup({ innerIds, children }: {
  /** Anchors of the panels inside (only the ones that render): a hash naming one of them opens the group. */
  innerIds: string[]
  children: ReactNode
}) {
  const [open, setOpen] = useOpenOnHash([IMPORT_HEALTH_ID, ...innerIds])

  return (
    <div className="rounded-lg border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={BODY_ID}
        className={cn(TAP_MD, 'flex w-full items-center justify-between gap-2 px-4 py-3 text-left')}
      >
        <span className="flex items-center gap-2">
          <span aria-hidden className="text-xs text-muted-foreground">{open ? '▾' : '▸'}</span>
          <span className="text-base font-semibold">Is the data up to date?</span>
        </span>
        <span className="text-xs text-muted-foreground">How current the numbers are, missing columns, licence changes</span>
      </button>
      <div id={BODY_ID} hidden={!open} className="space-y-4 border-t p-3">
        {children}
      </div>
    </div>
  )
}
