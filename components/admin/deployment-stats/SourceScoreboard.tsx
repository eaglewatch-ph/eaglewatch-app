'use client'
// components/admin/deployment-stats/SourceScoreboard.tsx
// The chips-with-counts strip above a statistics table. With `onToggle` the
// chips FILTER the table by category: click to filter, click the active chip
// again to clear. Counts always cover the unfiltered table.
//
// What each label means opens on a tap from the ⓘ at the end of the strip (InfoIconPopover: tap, Enter/Space or
// hover). The ⓘ is the LAST ITEM OF THE CHIP GROUP, so it wraps with the chips and sits inline after the last one
// instead of alone on its own line (a wrapped group fills the row, which pushed a sibling ⓘ below it at 390px).
// (A chip's own `title` never opens on a phone, hence the ⓘ.) The filter button keeps its title only as a redundant
// extra: it also says what a click does. The pills inside carry no title of their own, so a hover never shows two
// tooltips.
import { SourceStatusChip, type ChipTone } from '@/components/dashboard/SourceStatusChip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { InfoIconPopover } from './InfoPopover'

export type ScoreboardItem = {
  key: string
  label: string
  desc: string
  tone: ChipTone
  count: number
}

export function SourceScoreboard({
  intro,
  items,
  active,
  onToggle,
  explainLabel,
  explainContentLabel,
}: {
  intro: string
  items: ScoreboardItem[]
  active?: string | null
  onToggle?: (key: string) => void
  /** The ⓘ's accessible name: say what it explains ("What the app-readiness labels mean"). */
  explainLabel: string
  /** The panel's accessible name ("App-readiness labels"). */
  explainContentLabel: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>{intro}</span>
      <div role="group" aria-label={intro} className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {items.map((item) =>
          onToggle ? (
            <button
              key={item.key}
              type="button"
              onClick={() => onToggle(item.key)}
              aria-pressed={active === item.key}
              title={`${item.desc}${
                active === item.key
                  ? ' (click again to show all rows)'
                  : ' (click to show only these rows)'
              }`}
              className={`inline-flex items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-muted ${
                active === item.key ? 'bg-info-bg ring-1 ring-ring' : ''
              } ${TAP_MD}`}
            >
              <SourceStatusChip label={item.label} tone={item.tone} />
              <span>{item.count}</span>
            </button>
          ) : (
            <span key={item.key} className="inline-flex items-center gap-1" title={item.desc}>
              <SourceStatusChip label={item.label} tone={item.tone} />
              <span>{item.count}</span>
            </span>
          ),
        )}
        <InfoIconPopover
          align="start"
          label={explainLabel}
          contentLabel={explainContentLabel}
          text={items.map((item) => (
            <>
              <strong>{item.label}</strong> — {item.desc}
            </>
          ))}
        />
      </div>
    </div>
  )
}
