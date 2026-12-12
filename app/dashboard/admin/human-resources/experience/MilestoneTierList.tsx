// app/dashboard/admin/human-resources/experience/MilestoneTierList.tsx
'use client'
// Collapsible per-tier milestone list. 39 one-year anniversaries used to
// render as 39 full-width rows (~2,000 px) that pushed the drill tables far
// off-screen — cap at 8 visible with a Show-all toggle, and let rows flow
// into two columns on xl. Receives plain data only (RSC-safe).
import { useState } from 'react'
import Link from 'next/link'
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

export function MilestoneTierList({ rows, dotClass }: { rows: MilestoneTierRow[]; dotClass: string }) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? rows : rows.slice(0, VISIBLE_LIMIT)
  const hidden = rows.length - VISIBLE_LIMIT
  return (
    <div>
      <ul className="divide-y xl:grid xl:grid-cols-2 xl:gap-x-8 xl:divide-y-0">
        {/* Two rows on a phone, one row from `sm` up. The meta span
            (detachment + date) is ~253px of `shrink-0` content, which left
            the name ~70px on a 390px screen — real guards rendered as "P.."
            and "E". Stacking gives the name the full width instead of
            truncating it to a single letter. `TAP_LG` on the profile link:
            below `lg` this list is the phone layout (see tap-target.ts). */}
        {visible.map(r => (
          <li key={r.id} className="flex flex-col gap-0.5 py-2 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-2 xl:border-b">
            <span className="flex min-w-0 items-center gap-2">
              <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
              <Link href={profileHref(r.id)} className={`truncate text-blue-600 hover:underline ${TAP_LG} inline-flex items-center`}>{r.name}</Link>
              {r.code && <span className="shrink-0 text-gray-400">({r.code})</span>}
            </span>
            <span className="flex items-center gap-3 pl-4 text-xs text-gray-500 sm:shrink-0 sm:pl-0 sm:text-sm">
              <span className="min-w-0 truncate sm:max-w-40">{r.detachment}</span>
              <span className="shrink-0 tabular-nums">{r.anniversaryDate}</span>
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(e => !e)}
          className={`mt-1.5 inline-flex items-center text-xs font-medium text-indigo-600 hover:text-indigo-800 ${TAP_LG}`}
        >
          {expanded ? 'Show fewer ↑' : `Show all ${rows.length} ↓`}
        </button>
      )}
    </div>
  )
}
