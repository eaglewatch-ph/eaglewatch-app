'use client'
// components/uir-stats/charts/Waterfall.impl.tsx — a waterfall drawn as a stacked bar
// with a TRANSPARENT base series. `base` lifts each floating bar to its starting height
// and `delta` is the visible body; the opening and closing bars sit on a base of 0.
import { useState } from 'react'
import { Bar, CartesianGrid, ComposedChart, LabelList, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type WaterfallRow = {
  label: string
  /** Invisible plinth. */
  base: number
  /** Visible height of the bar. */
  delta: number
  /** The number to print above the bar — signed for the movement bars. */
  display: number
  kind: 'total' | 'up' | 'down'
  /**
   * Set only on a bar that DRILLS. The bar then renders as a real control: focusable in
   * tab order, activated by click or by Enter/Space, named by `announce`.
   *
   * recharts' own `onClick` is mouse-only, so wiring the drill through it would have made
   * the bars a pointer-only route to rows a keyboard user could not otherwise reach —
   * re-opening the WCAG 2.1.1 Level A finding that `components/stats/row-activation.ts`
   * closed for the drillable table rows. The affordance and the semantics are the same
   * ones that module documents: pointer cursor, a visible focus ring, Enter and Space.
   */
  activate?: { announce: string; onSelect: () => void }
}

type Props = { rows: WaterfallRow[]; height?: number }

const FILL: Record<WaterfallRow['kind'], string> = {
  total: '#1f2937', up: '#b91c1c', down: '#047857',
}

const CONFIG: ChartConfig = {
  delta: { label: 'UIRs', color: '#1f2937' },
}

/**
 * recharts hands a custom shape its own rect AND — unconditionally, with no `background`
 * prop needed on the <Bar> — the whole category COLUMN in `background`: full plot height,
 * band width. That column is what a drillable bar offers as its tap target, so a 3-UIR
 * bar five pixels tall is still reachable by a thumb.
 */
type ShapeProps = {
  x?: number; y?: number; width?: number; height?: number
  /** Nullable members, because that is how recharts' own `BarRectangleType` declares them. */
  background?: { x?: number | null; y?: number | null; width?: number | null; height?: number | null }
  payload?: WaterfallRow
}

/**
 * One bar. A plain <rect> when the bar is static; a focusable <g role="button"> around
 * the same rect when it drills.
 *
 * The focus ring is DRAWN rather than left to CSS `outline`: outline on an SVG element is
 * still inconsistent across engines, and a focus indicator that renders in only some
 * browsers is not an indicator. Its own state is local to the bar, so recharts' tooltip
 * re-renders do not disturb it.
 */
function WaterfallBar({ x, y, width, height, background, payload }: ShapeProps) {
  const [focused, setFocused] = useState(false)
  const act = payload?.activate
  const rect = <rect x={x} y={y} width={width} height={height} rx={2} fill={FILL[payload?.kind ?? 'total']} />
  // A zero bar is drawn at zero height — invisible. Offering it as a control would add an
  // empty tab stop pointing at nothing on screen, which is the same inert-control defect
  // ChartCard's "Show as table" button had on an empty card. The drawer row stays the
  // route to a bar that is not drawn.
  if (!act || !height || height <= 0) return rect
  // The transparent column IS the tap target — 94 x 350 px at desktop width, and on a
  // 320 px phone the six bands tile the plot edge to edge at ~40 px each. Widening one
  // past its band would overlap its neighbour, and the bands cannot each be 44 px wide.
  const hit = {
    x: background?.x ?? x ?? 0,
    y: background?.y ?? y ?? 0,
    width: background?.width ?? width ?? 0,
    height: background?.height ?? height,
  }
  return (
    /* tap-ok: the hit area is the whole chart column, not the drawn bar; the bands tile
       the plot so none can be 44px wide on a phone. "View all" opens the same three
       drills as TAP_ROW_MD rows. */
    <g role="button" tabIndex={0} aria-label={act.announce}
      data-bar={payload?.label}
      onClick={act.onSelect}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        act.onSelect()
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{ cursor: 'pointer', outline: 'none' }}>
      <rect x={hit.x} y={hit.y} width={hit.width} height={hit.height} fill="transparent" />
      {rect}
      {focused && (
        <rect x={(x ?? 0) - 3} y={(y ?? 0) - 3} width={(width ?? 0) + 6} height={height + 6} rx={4}
          fill="none" stroke="#2563eb" strokeWidth={2} />
      )}
    </g>
  )
}

export function Waterfall({ rows, height = 260 }: Props) {
  if (rows.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <ComposedChart data={rows} margin={{ top: 20, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={11} interval={0} />
        <YAxis tickLine={false} axisLine={false} fontSize={10} width={40} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent nameKey="delta" />} />
        {/* The plinth must never be visible, never animate, and never appear in the tooltip. */}
        <Bar dataKey="base" stackId="w" fill="transparent" isAnimationActive={false} legendType="none" tooltipType="none" />
        <Bar dataKey="delta" stackId="w" isAnimationActive={false} radius={[2, 2, 0, 0]}
          shape={(props: ShapeProps) => <WaterfallBar {...props} />}>
          <LabelList dataKey="display" position="top" fontSize={11}
            formatter={(v: unknown) => { const n = Number(v); return n > 0 ? `+${n.toLocaleString('en-PH')}` : n.toLocaleString('en-PH') }} />
        </Bar>
      </ComposedChart>
    </ChartContainer>
  )
}
