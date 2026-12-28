// app/dashboard/admin/human-resources/experience/MilestoneTierList.tsx
'use client'
// Collapsible per-tier milestone list. 39 one-year anniversaries used to
// render as 39 full-width rows (~2,000 px) that pushed the drill tables far
// off-screen — cap at 8 visible with a Show-all toggle, and let rows flow
// into two columns on xl. Receives plain data only (RSC-safe).
import { useState } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_LG } from '@/lib/ui/tap-target'

const VISIBLE_LIMIT = 8
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

export type MilestoneTierRow = {
  id: string
  name: string
  code: string | null
  detachment: string
  anniversaryDate: string
}

export function MilestoneTierList({ rows }: { rows: MilestoneTierRow[] }) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? rows : rows.slice(0, VISIBLE_LIMIT)
  const hidden = rows.length - VISIBLE_LIMIT
  return (
    <div>
      <ul className="divide-y xl:grid xl:grid-cols-2 xl:gap-x-8 xl:divide-y-0">
        {/* Two rows on a phone, one row from `sm` up: beside the detachment and
            date a name had too little width. `TAP_LG` on the profile link:
            below `lg` this list is the phone layout (see tap-target.ts). */}
        {visible.map(r => (
          <li key={r.id} className="flex flex-col gap-0.5 py-2 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-2 xl:border-b">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              <Link href={profileHref(r.id)} className={cn(TAP_LG, 'inline-flex min-w-0 items-center break-words text-link hover:underline')}>{r.name}</Link>
              {r.code && <span className="text-muted-foreground">({r.code})</span>}
            </span>
            <span className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground sm:justify-end sm:text-sm">
              <span className="min-w-0 break-words sm:text-right">{r.detachment}</span>
              <PhtDate ymd={r.anniversaryDate} className="shrink-0 tabular-nums" />
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(e => !e)}
          className={cn(TAP_LG, 'mt-1.5')}
        >
          {expanded ? 'Show fewer' : `Show all ${rows.length}`}
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </Button>
      )}
    </div>
  )
}
