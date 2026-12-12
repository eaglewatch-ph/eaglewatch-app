// components/admin/deployment-stats/StatChartLegend.tsx
// Legend pieces for charts that draw import estimates: the one shared key
// ("Hatched = estimated from roster import" / "Hollow marker = …"), the keys for the import
// lines and the two shaded areas, and the SVG hatch pattern the estimated bar parts are filled with.
// Pattern + text, so the estimated part never relies on lightness or hue alone.
import { ChartLegendContent } from '@/components/ui/chart'
import { AWAITING_KEY_TEXT, IMPORT_LINE_KEY_TEXT, PROVISIONAL_KEY_TEXT } from '@/lib/deployment-stats/chart-view'

type KeyVariant = 'hatch' | 'hollow'

/** The single estimate key under the series entries. */
export function EstimateKey({ text, variant }: { text: string; variant: KeyVariant }) {
  return (
    <div className="flex items-center justify-center gap-1.5 pt-1 text-muted-foreground" data-estimate-key={variant}>
      {variant === 'hatch' ? (
        <span
          aria-hidden="true"
          className="inline-block h-2.5 w-3.5 shrink-0 rounded-[2px] border border-current"
          style={{
            backgroundImage: 'repeating-linear-gradient(45deg, currentColor 0 1px, transparent 1px 3px)',
          }}
        />
      ) : (
        <span
          aria-hidden="true"
          className="inline-block h-2.5 w-2.5 shrink-0 rounded-full border-2 border-current bg-card"
        />
      )}
      <span>{text}</span>
    </div>
  )
}

/** The key for the thin vertical import-day lines: a short line swatch and its text. Shown only
 *  when the chart draws at least one such line. */
export function ImportLineKey() {
  return (
    <div className="flex items-center justify-center gap-1.5 pt-1 text-muted-foreground" data-import-line-key="">
      <span aria-hidden="true" className="inline-block h-3 w-px shrink-0 bg-current" />
      <span>{IMPORT_LINE_KEY_TEXT}</span>
    </div>
  )
}

/** The key for the "not yet covered by an import" band. The band's own label shortens or drops on a long
 *  range (the band can be a few pixels wide), so this key — shown whenever a band is drawn — always names
 *  the shading. The swatch is the band's own fill: the muted colour at the band's opacity, with an edge so
 *  it still reads on a card. */
export function AwaitingKey() {
  return (
    <div className="flex items-center justify-center gap-1.5 pt-1 text-muted-foreground" data-awaiting-key="">
      <span
        aria-hidden="true"
        className="inline-block h-2.5 w-3.5 shrink-0 rounded-[2px] border border-muted-foreground/40 bg-muted-foreground/15"
      />
      <span>{AWAITING_KEY_TEXT}</span>
    </div>
  )
}

/** The key for the provisional shading over the last days of a late-filed metric — the same reason as
 *  AwaitingKey: its label can shorten or drop, the key always says what the lighter shading is. */
export function ProvisionalKey() {
  return (
    <div className="flex items-center justify-center gap-1.5 pt-1 text-muted-foreground" data-provisional-key="">
      <span
        aria-hidden="true"
        className="inline-block h-2.5 w-3.5 shrink-0 rounded-[2px] border border-dashed border-muted-foreground/40 bg-muted-foreground/[0.07]"
      />
      <span>{PROVISIONAL_KEY_TEXT}</span>
    </div>
  )
}

/** ChartLegendContent (one entry per series, exactly as before) plus the keys the chart needs: the
 *  estimate key (`keyText` + `variant`), the import-line key (`importLineKey`), and a key for each
 *  shaded area the chart draws (`awaitingKey`: a "not yet covered" band; `provisionalKey`: the provisional
 *  shading). */
export function LegendWithEstimateKey({
  keyText, variant, importLineKey, awaitingKey, provisionalKey, hideSeries, ...legendProps
}: {
  keyText?: string
  variant?: KeyVariant
  importLineKey?: boolean
  awaitingKey?: boolean
  provisionalKey?: boolean
  /** Leave the per-series entries out (the caller names the series itself); the keys stay. */
  hideSeries?: boolean
} & React.ComponentProps<typeof ChartLegendContent>) {
  return (
    <div className="flex flex-col items-center">
      {!hideSeries && <ChartLegendContent {...legendProps} className="flex-wrap" />}
      {keyText && variant && <EstimateKey text={keyText} variant={variant} />}
      {importLineKey && <ImportLineKey />}
      {awaitingKey && <AwaitingKey />}
      {provisionalKey && <ProvisionalKey />}
    </div>
  )
}

/** SVG <defs> with one hatch pattern per series: a light wash of the series colour
 *  plus diagonal strokes of it. `id`s must be unique per chart INSTANCE (callers
 *  build them from useId) — two charts on a page would otherwise share the first
 *  pattern. Rendered inside the chart's own <svg>. */
export function HatchDefs({ patterns }: { patterns: Array<{ id: string; color: string }> }) {
  return (
    <defs>
      {patterns.map((p) => (
        <pattern key={p.id} id={p.id} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width={6} height={6} fill={p.color} fillOpacity={0.2} />
          <line x1={0} y1={0} x2={0} y2={6} stroke={p.color} strokeWidth={2.5} strokeOpacity={0.85} />
        </pattern>
      ))}
    </defs>
  )
}
