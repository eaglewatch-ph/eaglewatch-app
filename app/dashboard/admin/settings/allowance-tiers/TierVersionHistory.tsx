// app/dashboard/admin/settings/allowance-tiers/TierVersionHistory.tsx
'use client'

import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { TierRow } from '@/lib/allowance/types'
import { tierVersionState, type TierVersionState } from '@/lib/allowance/tier-draft'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import TierRowsTable from './TierRowsTable'

interface VersionGroup {
  version: number
  effective_from: string
  effective_to: string
  rows: TierRow[]
}

function VersionDates({ v, state }: { v: VersionGroup; state: TierVersionState }) {
  const from = <PhtDate ymd={v.effective_from} />
  if (state === 'never-used') return <>set to start {from}</>
  const to = <PhtDate ymd={v.effective_to} />
  if (state === 'past') return <>used from {from}, replaced on {to}</>
  return <>{state === 'scheduled' ? 'starts' : 'used from'} {from}, to be replaced on {to}</>
}

export default function TierVersionHistory({ versions, today }: { versions: VersionGroup[]; today: string }) {
  const [expanded, setExpanded] = useState<number | null>(null)

  if (versions.length === 0) {
    return null
  }

  return (
    <Panel title="Earlier versions">
      <ul className="divide-y">
        {versions.map((v) => {
          const state = tierVersionState({ effective_from: v.effective_from, effective_to: v.effective_to || null }, today)
          const open = expanded === v.version
          const Chevron = open ? ChevronDown : ChevronRight
          return (
            <li key={v.version} className="py-1">
              <Button
                type="button"
                variant="ghost"
                aria-expanded={open}
                onClick={() => setExpanded(open ? null : v.version)}
                className={cn(TAP_MD, 'h-auto w-full justify-start whitespace-normal py-2 text-left font-normal')}
              >
                <Chevron aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">
                  <span className="font-semibold">Version {v.version}</span> · <VersionDates v={v} state={state} />
                </span>
                {state === 'in-use' && <StatusChip tone="success">In use</StatusChip>}
                {state === 'scheduled' && <StatusChip tone="info">Starts later</StatusChip>}
                {state === 'never-used' && <StatusChip tone="neutral">Never used</StatusChip>}
              </Button>
              {open && <div className="py-2"><TierRowsTable rows={v.rows} /></div>}
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}
