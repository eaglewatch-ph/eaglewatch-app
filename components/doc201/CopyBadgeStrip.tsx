// components/doc201/CopyBadgeStrip.tsx
// Soft + Hard copy badges of ONE guard x document cell, from the projection rows (both lanes: a pending renewal's hard badge reads
// "... · awaiting approval"). Pure presentation of lib/doc201/copy-badges view-models; no hooks, so it renders in server and client trees.
// `audience` only changes wording the badges cannot carry themselves (the guard's own sentence is rendered by the caller).

import { copyBadges, softBadge, hardBadge, type BadgeTone, type CopyStatusRow } from '@/lib/doc201/copy-badges'

const TONE: Record<BadgeTone, string> = {
  ok: 'bg-green-100 text-green-800',
  warn: 'bg-amber-100 text-amber-800',
  bad: 'bg-red-100 text-red-700',
  muted: 'bg-gray-100 text-gray-600',
}

export function Pill({ label, tone, testId }: { label: string; tone: BadgeTone; testId?: string }) {
  return (
    <span data-testid={testId} className={`inline-flex items-center max-w-full rounded-xl px-1.5 py-0.5 text-left text-[10px] font-semibold leading-tight whitespace-normal break-words ${TONE[tone]}`}>
      {label}
    </span>
  )
}

export default function CopyBadgeStrip({ rows, today }: { rows: CopyStatusRow[] | undefined; today: string }) {
  if (!rows || rows.length === 0) return null
  const current = rows.find((r) => r.lane === 'current')
  const pendingRow = rows.find((r) => r.lane === 'pending')
  // One soft badge: the CURRENT scan's (the pending lane's soft state is the submission's own scan, shown only when no current row exists).
  const soft = softBadge(current ?? pendingRow!)
  return (
    <span className="flex flex-wrap items-center gap-1" aria-label="Copy status">
      <Pill label={soft.label} tone={soft.tone} testId="soft-badge" />
      {rows.map((r) => {
        const { hard } = copyBadges(r, today)
        const pill = <Pill label={hard.label} tone={hard.tone} testId={`hard-badge-${r.lane}`} />
        const key = `${r.lane}:${r.submission_id ?? ''}`
        // Both lanes on one cell: name which hard badge is the renewal and which the document now on file (same words as the HR card).
        if (rows.length < 2) return <span key={key} className="contents">{pill}</span>
        return (
          <span key={key} className="inline-flex max-w-full items-center gap-1">
            <span data-testid={`lane-label-${r.lane}`} className="text-[10px] font-medium text-gray-500">{r.lane === 'pending' ? 'Renewal:' : 'Current:'}</span>
            {pill}
          </span>
        )
      })}
    </span>
  )
}

export { hardBadge }
