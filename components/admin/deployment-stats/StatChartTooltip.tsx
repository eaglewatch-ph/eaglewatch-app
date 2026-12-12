// components/admin/deployment-stats/StatChartTooltip.tsx
// The tooltip body shared by the Deployment Statistics charts when a chart can say
// more than a bare number: "≈6.8" for an estimate and where it came from, "5 of 7
// days have data" for a partial week, "Not yet covered by an import" for a bucket
// no import has reached. Lays out like components/ui/chart.tsx's ChartTooltipContent
// (indicator="line") so a chart that switches to it looks the same. The same facts
// are in the view-as-table, so nothing important lives only in a hover.
import type { TooltipModel } from '@/lib/deployment-stats/chart-view'

type Props = {
  /** Recharts injects these on hover. */
  active?: boolean
  label?: string | number
  payload?: ReadonlyArray<{ payload?: { day?: unknown } }>
  /** The model for one bucket (its x key), or null for nothing to show. */
  describe: (day: string) => TooltipModel | null
}

export function StatChartTooltipContent({ active, label, payload, describe }: Props) {
  if (!active || !payload?.length) return null
  const day = label != null ? String(label) : String(payload[0]?.payload?.day ?? '')
  const model = describe(day)
  if (!model || (model.lines.length === 0 && model.notes.length === 0)) return null

  return (
    <div className="grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
      <div className="font-medium">{model.title}</div>
      {model.lines.length > 0 && (
        <div className="grid gap-1.5">
          {model.lines.map((l) => (
            <div key={l.key} className="grid gap-0.5">
              <div className="flex w-full items-stretch gap-2">
                <div className="w-1 shrink-0 rounded-[2px]" style={{ backgroundColor: l.color }} />
                <div className="flex flex-1 items-center justify-between gap-3 leading-none">
                  <span className="text-muted-foreground">{l.label}</span>
                  <span className="font-mono font-medium tabular-nums text-foreground">{l.text}</span>
                </div>
              </div>
              {l.notes.map((n) => (
                <p key={n} className="pl-3 text-xs leading-tight text-muted-foreground">{n}</p>
              ))}
            </div>
          ))}
        </div>
      )}
      {model.notes.map((n) => (
        <p key={n} className="text-xs leading-tight text-muted-foreground">{n}</p>
      ))}
    </div>
  )
}
