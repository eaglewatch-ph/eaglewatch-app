// app/dashboard/admin/deployment/guard-movement/QueueCountTiles.tsx
//
// The Queue's four pressable count tiles (#2609 PR 3b-1): Waiting for return approval, Approved (waiting for
// Assignment Order), Oldest waiting, Flagged. Each tile with a target is a link that jumps to the section it counted
// (`#queue-section-<id>`, the anchor StatusSection renders); a tile with nothing to jump to is a plain box.
// Built from a Panel-style border plus the FilterChip pressed edge with local classes (no `components/ui` edits).
// Phones: 2x2 grid. Every tile is at least 44 px tall; its accessible name is "<label>: <value>".

import { cn } from '@/lib/utils'
import type { QueueTile } from './queue-tiles'

const TONE: Record<QueueTile['tone'], string> = {
  neutral: 'border-border text-foreground',
  yellow: 'border-amber-300 bg-amber-50 text-amber-900',
  red: 'border-red-300 bg-red-50 text-red-900',
}

export default function QueueCountTiles({ tiles }: { tiles: QueueTile[] }) {
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4" data-testid="gm-queue-tiles">
      {tiles.map((t) => {
        const body = (
          <>
            <span className="block text-xs font-medium text-muted-foreground">{t.label}</span>
            <span className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
              <span className="text-xl font-bold tabular-nums">{t.value}</span>
              {t.hint && <span className="text-xs text-muted-foreground">{t.hint}</span>}
            </span>
          </>
        )
        const cls = cn('block min-h-11 rounded-lg border bg-white px-3 py-2 border-b-2', TONE[t.tone])
        return t.targetSectionId ? (
          <a
            key={t.key}
            href={`#queue-section-${t.targetSectionId}`}
            aria-label={`${t.label}: ${t.value}`}
            className={cn(cls, 'hover:shadow-sm active:translate-y-px')}
          >
            {body}
          </a>
        ) : (
          <div key={t.key} role="group" aria-label={`${t.label}: ${t.value}`} className={cls}>
            {body}
          </div>
        )
      })}
    </div>
  )
}
