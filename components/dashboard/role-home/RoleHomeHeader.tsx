// components/dashboard/role-home/RoleHomeHeader.tsx
import type { ReactNode } from 'react'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

function greeting(hourPHT: number): string {
  if (hourPHT < 12) return 'Good morning'
  if (hourPHT < 18) return 'Good afternoon'
  return 'Good evening'
}

/** Pull a friendly first name. Employee `full_name` is "LastName, FirstName M."
 *  (comma-separated) → the first name is after the comma; otherwise take the
 *  leading token. Falls back to the whole string. */
function firstName(name: string): string {
  const n = name.trim()
  if (!n) return 'there'
  if (n.includes(',')) {
    const after = n.split(',')[1]?.trim()
    if (after) return after.split(/\s+/)[0]
  }
  return n.split(/\s+/)[0]
}

export function RoleHomeHeader({ name, roleLabel, statusPill, extraPills, headingLevel = 1 }: {
  name: string; roleLabel: string;
  statusPill?: { label: string; tone: 'ok' | 'warn' | 'muted' } | null
  /** Extra badges rendered beside the status pill (server-safe nodes, e.g. the Head SA chip). */
  extraPills?: ReactNode
  /** 2 when the header is embedded in a page that already owns the <h1> (the SA "My day" section on a client Dashboard). */
  headingLevel?: 1 | 2
}) {
  const Heading = headingLevel === 2 ? 'h2' : 'h1'
  // One request instant for both, so the greeting hour and the date never
  // straddle midnight onto different days.
  const hourPHT = new Date(getRequestNow() + 8 * 3600 * 1000).getUTCHours()
  const today = getRequestTodayPHT() // 'YYYY-MM-DD' in PHT
  const pretty = new Date(today + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
  const toneClass = statusPill?.tone === 'ok' ? 'bg-emerald-100 text-emerald-700'
    : statusPill?.tone === 'warn' ? 'bg-amber-100 text-amber-700'
    : 'bg-slate-100 text-slate-600'
  return (
    <header className="mb-1">
      <div className="flex items-center justify-between gap-2">
        <Heading className="text-lg font-semibold text-slate-900">{greeting(hourPHT)}, {firstName(name)}</Heading>
        {(statusPill || extraPills) && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {extraPills}
            {statusPill && <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${toneClass}`}>{statusPill.label}</span>}
          </div>
        )}
      </div>
      <p className="text-sm text-slate-500">{pretty} · {roleLabel}</p>
    </header>
  )
}
