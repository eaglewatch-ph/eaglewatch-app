// lib/dashboard/export/pdf/pdf-charts.tsx
// Two small SVG chart primitives for the monthly statistics PDF (react-pdf <Svg>), plus the pure scale maths behind them.
// SERVER-ONLY (react-pdf): import from PDF documents and nodejs route handlers only.
//
// Absent ≠ zero: a null value is a gap (no bar, a broken line), never a zero-height bar. An awaiting day is drawn as a
// light grey band behind the bars so the reader sees "not imported yet" instead of an empty day that looks like nothing happened.

import { Svg, Rect, Line, Polyline, Text as SvgText, View, Text } from '@react-pdf/renderer'
import { PDF_COLORS } from './styles'

export type ChartSeries = { label: string; color: string; values: Array<number | null> }

export type ChartScale = {
  /** Top of the axis (an integer, at least 1). */
  max: number
  /** Value → distance from the top of the plot (0 = top, `height` = baseline). */
  y: (v: number) => number
  /** Axis labels: 0, the middle, the max (integers, no repeats). */
  ticks: number[]
}

/** A zero-based axis for bar charts. All-null / all-zero input gives max 1 (never a divide by zero). */
export function chartScale(values: Array<number | null>, height: number): ChartScale {
  let top = 0
  for (const v of values) if (v !== null && Number.isFinite(v) && v > top) top = v
  const max = Math.max(1, Math.ceil(top))
  return {
    max,
    y: (v) => height - (Math.max(0, v) / max) * height,
    ticks: [...new Set([0, Math.round(max / 2), max])],
  }
}

/** A padded axis for stock lines (1,800 workers moving by 30 would be a flat line on a zero-based axis). */
export function lineScale(values: Array<number | null>, height: number): { min: number; max: number; y: (v: number) => number; ticks: number[] } {
  const present = values.filter((v): v is number => v !== null && Number.isFinite(v))
  if (present.length === 0) return { min: 0, max: 1, y: (v) => height - v * height, ticks: [0, 1] }
  const lo = Math.min(...present)
  const hi = Math.max(...present)
  const pad = Math.max(1, Math.ceil((hi - lo) * 0.1))
  const min = Math.max(0, Math.floor(lo - pad))
  const max = Math.ceil(hi + pad)
  const span = max - min
  return {
    min,
    max,
    y: (v) => height - ((v - min) / span) * height,
    ticks: [...new Set([min, Math.round((min + max) / 2), max])],
  }
}

const LEFT = 30
const BOTTOM = 14
const TOP = 4
const AWAITING_FILL = '#e5e7eb'

/** "2026-10-07" → "7": the day of the month, the one axis label that fits 31 slots. */
const dayLabel = (day: string): string => String(Number(day.slice(8, 10)))

function Axes({ width, height, ticks, y, days }: { width: number; height: number; ticks: number[]; y: (v: number) => number; days: string[] }) {
  const plotW = width - LEFT
  const slot = plotW / Math.max(1, days.length)
  const every = days.length > 16 ? 5 : 1
  return (
    <>
      {ticks.map((t) => (
        <Line key={`g${t}`} x1={LEFT} x2={width} y1={TOP + y(t)} y2={TOP + y(t)} stroke={PDF_COLORS.borderLt} strokeWidth={0.5} />
      ))}
      {ticks.map((t) => (
        <SvgText key={`t${t}`} x={LEFT - 3} y={TOP + y(t) + 2} style={{ fontSize: 6 }} fill={PDF_COLORS.faint} textAnchor="end">
          {String(t)}
        </SvgText>
      ))}
      {days.map((d, i) =>
        i % every === 0 || i === days.length - 1 ? (
          <SvgText key={`d${d}`} x={LEFT + slot * i + slot / 2} y={TOP + height + 9} style={{ fontSize: 6 }} fill={PDF_COLORS.faint} textAnchor="middle">
            {dayLabel(d)}
          </SvgText>
        ) : null,
      )}
    </>
  )
}

export function ChartLegend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 2 }}>
      {items.map((it) => (
        <View key={it.label} style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
          <View style={{ width: 7, height: 7, backgroundColor: it.color }} />
          <Text style={{ fontSize: 7, color: PDF_COLORS.muted }}>{it.label}</Text>
        </View>
      ))}
    </View>
  )
}

/** Bars per day: `stacked` piles the series on top of each other, `grouped` puts them side by side. */
export function PdfBarChart({ days, awaiting, series, mode, width, height }: {
  days: string[]
  awaiting: boolean[]
  series: ChartSeries[]
  mode: 'stacked' | 'grouped'
  width: number
  height: number
}) {
  const totals = days.map((_, i) => {
    const vals = series.map((s) => s.values[i]).filter((v): v is number => v !== null)
    return vals.length === 0 ? null : mode === 'stacked' ? vals.reduce((a, b) => a + b, 0) : Math.max(...vals)
  })
  const { y, ticks } = chartScale(totals, height)
  const slot = (width - LEFT) / Math.max(1, days.length)
  const barW = mode === 'stacked' ? slot * 0.7 : (slot * 0.8) / Math.max(1, series.length)
  return (
    <View>
      <Svg width={width} height={height + TOP + BOTTOM}>
        {awaiting.map((a, i) =>
          a ? <Rect key={`a${days[i]}`} x={LEFT + slot * i} y={TOP} width={slot} height={height} fill={AWAITING_FILL} /> : null,
        )}
        <Axes width={width} height={height} ticks={ticks} y={y} days={days} />
        {days.map((d, i) => {
          let stackTop = height
          return series.map((s, si) => {
            const v = s.values[i]
            if (v === null || v <= 0) return null
            const h = height - y(v)
            const x = mode === 'stacked' ? LEFT + slot * i + slot * 0.15 : LEFT + slot * i + slot * 0.1 + barW * si
            const top = mode === 'stacked' ? stackTop - h : height - h
            if (mode === 'stacked') stackTop -= h
            return <Rect key={`${d}-${s.label}`} x={x} y={TOP + top} width={barW} height={h} fill={s.color} />
          })
        })}
        <Line x1={LEFT} x2={width} y1={TOP + height} y2={TOP + height} stroke={PDF_COLORS.border} strokeWidth={0.7} />
      </Svg>
    </View>
  )
}

/** Lines over days; a null value breaks the line. */
export function PdfLineChart({ days, series, width, height }: {
  days: string[]
  series: ChartSeries[]
  width: number
  height: number
}) {
  const { y, ticks } = lineScale(series.flatMap((s) => s.values), height)
  const slot = (width - LEFT) / Math.max(1, days.length)
  return (
    <View>
      <Svg width={width} height={height + TOP + BOTTOM}>
        <Axes width={width} height={height} ticks={ticks} y={y} days={days} />
        {series.flatMap((s) => {
          const segments: Array<Array<[number, number]>> = []
          let run: Array<[number, number]> = []
          s.values.forEach((v, i) => {
            if (v === null) {
              if (run.length) segments.push(run)
              run = []
            } else {
              run.push([LEFT + slot * i + slot / 2, TOP + y(v)])
            }
          })
          if (run.length) segments.push(run)
          return segments.map((seg, k) =>
            seg.length === 1 ? (
              <Rect key={`${s.label}-${k}`} x={seg[0][0] - 1} y={seg[0][1] - 1} width={2} height={2} fill={s.color} />
            ) : (
              <Polyline key={`${s.label}-${k}`} points={seg.map(([px, py]) => `${px},${py}`).join(' ')} stroke={s.color} strokeWidth={1.2} fill="none" />
            ),
          )
        })}
      </Svg>
    </View>
  )
}
