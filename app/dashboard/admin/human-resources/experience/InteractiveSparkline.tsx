// app/dashboard/admin/human-resources/experience/InteractiveSparkline.tsx
'use client'
import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { useSearchParams } from 'next/navigation'
import { Maximize2 } from 'lucide-react'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { ChartSkeleton } from '@/components/ui/ChartSkeleton'
import { cn } from '@/lib/utils'
import { TAP_LG } from '@/lib/ui/tap-target'
import { sparklineSegments } from '@/lib/experience/sparkline'
import { displayStockDelta, roundToTenth, type StockDelta } from '@/lib/experience/stock-decomposition'
import { formatSparkValue, formatSignedYears, formatTotalYears, monthLabel } from './spark-format'
import type { SparkKind, SparkPoint } from './spark-types'

const ExpandChart = dynamic(
  () => import('./SparklineExpandChart.impl').then(m => m.SparklineExpandChartImpl),
  { ssr: false, loading: () => <ChartSkeleton className="h-full w-full" /> },
)

type NetTotal = { month: string; totalYears: number | null; delta: StockDelta | null }
type NetTotalsState =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; totals: NetTotal[] }
  | { status: 'error' }

const SPARK_W = 100
const SPARK_H = 24

/**
 * "How this month moved" — the arithmetic behind the newest point of the
 * Total experience line, spelled out: last month's total, plus what the
 * standing roster accrued, plus what joiners carried in, minus what leavers
 * carried out, equals this month's total.
 *
 * It reconciles to the last line EXACTLY (see stock-decomposition.ts), which
 * is the point: the Net change tile can read as a loss in the very month this
 * total climbs, and a reader who can follow the four steps stops needing to
 * take that on trust.
 *
 * The newest month rather than a hovered one: the chart's hover state lives
 * inside the lazily-imported recharts impl, and every month's split is already
 * in that chart's own tooltip — this strip exists to make the identity legible
 * once, not to be a second hover surface.
 */
function ReconciliationStrip({ totals }: { totals: NetTotal[] }) {
  const idx = (() => {
    for (let i = totals.length - 1; i >= 1; i--) {
      if (totals[i].delta && totals[i].totalYears != null && totals[i - 1].totalYears != null) return i
    }
    return -1
  })()
  if (idx < 0) return null
  const cur = totals[idx]
  const prev = totals[idx - 1]
  const d = cur.delta as StockDelta
  // Rounded against the two endpoint totals this strip PRINTS, so the five
  // rows add up under a reader's finger — the identity is the whole point of
  // the strip, and independently-rounded parts don't have to sum to an
  // independently-rounded whole. See displayStockDelta.
  const shown = displayStockDelta(d, roundToTenth(cur.totalYears as number) - roundToTenth(prev.totalYears as number))
  const rows: { label: string; value: string; muted?: boolean }[] = [
    { label: `Total at end of ${monthLabel(prev.month)}`, value: formatTotalYears(prev.totalYears as number), muted: true },
    { label: `Accrued by the ${d.stayedCount.toLocaleString('en-US')} who stayed`, value: formatSignedYears(shown.accrualYears) },
    { label: `Carried in by ${d.joinedCount.toLocaleString('en-US')} who joined`, value: formatSignedYears(shown.joinedYears) },
    { label: `Carried out by ${d.leftCount.toLocaleString('en-US')} who left`, value: formatSignedYears(-shown.leftYears) },
  ]
  return (
    <div className="rounded-md border border-border bg-muted p-3">
      <p className="mb-1.5 text-xs font-semibold text-foreground">
        How {monthLabel(cur.month)} moved
      </p>
      <dl className="space-y-1">
        {rows.map(r => (
          <div key={r.label} className="flex items-baseline justify-between gap-3">
            <dt className={`text-xs ${r.muted ? 'text-muted-foreground' : 'text-foreground'}`}>{r.label}</dt>
            <dd className="font-mono text-xs tabular-nums text-foreground">{r.value}</dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-3 border-t border-border pt-1">
          <dt className="text-xs font-medium text-foreground">Total at end of {monthLabel(cur.month)}</dt>
          <dd className="font-mono text-xs font-medium tabular-nums text-foreground">
            {formatTotalYears(cur.totalYears as number)}
          </dd>
        </div>
      </dl>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        The three middle rows are the whole of the movement — {formatSignedYears(shown.changeYears)} this
        month. “Joined”/“left” count month-end membership, so they read slightly differently from the
        Gained/Lost tiles, which count hire and exit dates.
      </p>
    </div>
  )
}
/** Half the side of the isolated-point mark, in viewBox units. */
const DOT_HALF = 0.5
/** How long a touch "preview" (first tap) stays armed before a stray later
 *  tap is treated as a fresh first tap again, rather than the expand-trigger
 *  second tap. Long enough to read the value, short enough that coming back
 *  to the tile minutes later doesn't surprise-open the dialog. */
const TOUCH_ARM_MS = 3000

/**
 * The 12-month KPI-tile sparkline (Net/Gained/Lost/Early exits/Boomerang
 * rate), now interactive: hover shows the month + value for the nearest
 * point, and clicking opens a bigger axis-labelled version in a dialog.
 *
 * Geometry math is the same `sparklineSegments` the old server-rendered
 * version used (it degrades to one continuous segment when every point is
 * non-null, so it covers both the dense series — net/gained/lost — and the
 * gappy ones — early/boomerang — with no separate code path).
 *
 * Touch has no hover state, so a plain onClick would jump straight to the
 * dialog on the very first tap with no way to preview a value in place —
 * exactly the "only tap-to-expand works" gap on mobile. `onTouchStart` fires
 * before the browser's compatibility `click`, so the first tap arms a
 * preview (shows the tooltip, same as a mouse hovering) and suppresses that
 * click; the dialog only opens on a genuine second tap while still armed.
 * Mouse/keyboard activation never fires `touchstart`, so desktop behavior
 * (hover previews, click opens immediately) is unchanged.
 *
 * Net change's dialog additionally shows the reconstructed running "Total
 * experience" under each point's net figure — fetched lazily from
 * net-change-totals/route.ts only when this dialog opens (kind === 'net'),
 * not threaded through as a page prop: each point costs a whole-roster
 * snapshot RPC call, so paying for 12 of them on every page view (whether
 * or not this one tile's dialog is ever opened) would be wasteful.
 */
/** The unit filter the reconciliation fetch must carry. Same three keys the
 *  Experience page puts in its URL (lib/experience/unit-filter.ts). */
export type SparklineUnitScope = {
  detachment?: string | null
  client?: string | null
  group?: string | null
}

export function InteractiveSparkline({
  points, stroke, kind, label, caption = '12 mo', note, exportHref, reconcile = false, unitScope,
}: {
  points: SparkPoint[]
  stroke: string
  kind: SparkKind
  /** The window caption ("12 mo", "matured mo", …). Rendered INSIDE the
   *  button, beside the Expand affordance — see the button's own comment for
   *  why it moved in here from the tile. */
  caption?: string
  /** Scope for the month-end reconstruction fetch, when the surrounding page
   *  is NOT the Experience page. On the Experience page the unit filter lives
   *  in the URL, so the default (read it off `useSearchParams`) is right. On
   *  the detachment profile it does not: that page's URL carries no
   *  `?detachment=`, so without this the reconciliation strip inside a
   *  site-scoped panel would silently show COMPANY-WIDE totals beside a
   *  site-scoped line. Pass the ids explicitly there. */
  unitScope?: SparklineUnitScope
  /** Opt this tile's dialog into the month-end decomposition (accrual /
   *  joined / left) — set by the Total experience tile, which shows it as a
   *  reconciliation strip. The Net change tile gets it unconditionally from
   *  `kind === 'net'`, where it renders as stacked bars behind the line. Off
   *  for every other tile: the fetch is 13 whole-roster RPC calls, and
   *  "Average per guard" has no use for it. */
  reconcile?: boolean
  /** The tile's own label (e.g. "Net change from churn") — reused as the
   *  dialog title. */
  label: string
  /** Optional CSV of the plotted months, offered in the dialog footer. The
   *  dialog is where someone has already decided they care about this series,
   *  which makes it the one place a per-series download belongs — the tile
   *  itself has no room and the page has no KPI-level export menu. */
  exportHref?: string
  /** Optional caveat appended to the dialog's description — for a series
   *  whose shape needs explaining rather than a value (the New-hires share
   *  resetting each January; Experience at risk only being reconstructable
   *  back to the status ledger's start). */
  note?: string
}) {
  const [open, setOpen] = useState(false)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [touchArmed, setTouchArmed] = useState(false)
  const [netTotals, setNetTotals] = useState<NetTotalsState>({ status: 'idle' })
  const railRef = useRef<HTMLDivElement>(null)
  const expandRef = useRef<HTMLSpanElement>(null)
  const suppressNextClickRef = useRef(false)
  const armTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Gates the fetch below — NOT `netTotals.status` itself. Depending on
  // state the effect just set would retrigger it (setNetTotals('loading')
  // changes the dep, React tears down + reruns, the teardown marks THIS
  // fetch cancelled before its response ever lands — a self-cancelling
  // effect that showed "Loading total experience…" forever).
  const netTotalsFetchedRef = useRef(false)
  const searchParams = useSearchParams()
  // An explicit `unitScope` wins outright — including when a key is absent
  // from it. A caller that says "this panel is detachment X" means X and
  // nothing else; merging in whatever the host page happens to have in its
  // URL would let an unrelated `?client=` narrow the fetch further.
  const unit: SparklineUnitScope = unitScope ?? {
    detachment: searchParams.get('detachment'),
    client: searchParams.get('client'),
    group: searchParams.get('group'),
  }
  // Plain string, not the searchParams object — a stable dependency the
  // fetch-trigger effect can key off without re-running for URL params it
  // doesn't care about (e.g. ?tenure= from an unrelated drill-down).
  const unitKey = `${unit.detachment ?? ''}|${unit.client ?? ''}|${unit.group ?? ''}`

  useEffect(() => () => { if (armTimeoutRef.current) clearTimeout(armTimeoutRef.current) }, [])

  const wantsTotals = kind === 'net' || reconcile

  // Fetch once per mount, the first time a dialog that needs the month-end
  // reconstruction opens — not on every open/close, and not for the tiles
  // that don't show it.
  useEffect(() => {
    if (!wantsTotals || !open || netTotalsFetchedRef.current) return
    netTotalsFetchedRef.current = true
    let cancelled = false
    setNetTotals({ status: 'loading' })
    const qs = new URLSearchParams()
    for (const [key, v] of Object.entries(unit)) {
      if (v) qs.set(key, v)
    }
    const url = qs.toString()
      ? `/dashboard/admin/human-resources/experience/net-change-totals?${qs}`
      : '/dashboard/admin/human-resources/experience/net-change-totals'
    fetch(url)
      .then(res => { if (!res.ok) throw new Error(`${res.status}`); return res.json() })
      .then((body: { totals: NetTotal[] }) => {
        if (!cancelled) setNetTotals({ status: 'ready', totals: body.totals })
      })
      .catch(() => { if (!cancelled) setNetTotals({ status: 'error' }) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally
    // NOT netTotals.status (see netTotalsFetchedRef above); unitKey below
    // is what re-arms a stale fetch when the page's filter changes.
  }, [wantsTotals, open, unitKey])

  // Filter-scoped totals go stale if the admin changes the detachment/client
  // filter after already opening this dialog once — re-arm a fresh fetch
  // (rather than silently keeping the old filter's numbers) the next time
  // it opens.
  useEffect(() => {
    netTotalsFetchedRef.current = false
    setNetTotals({ status: 'idle' })
  }, [unitKey])

  const geom = sparklineSegments(points.map(p => p.value), SPARK_W, SPARK_H)
  const hasSpark = geom.segments.length > 0 || geom.dots.length > 0
  if (!hasSpark) return null

  function updateHoverFromClientX(clientX: number) {
    const rect = railRef.current?.getBoundingClientRect()
    if (!rect || points.length < 2) return
    const frac = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1)
    setHoverIdx(Math.round(frac * (points.length - 1)))
  }

  function disarmTouch() {
    if (armTimeoutRef.current) clearTimeout(armTimeoutRef.current)
    armTimeoutRef.current = null
    suppressNextClickRef.current = false
    setTouchArmed(false)
  }

  function handleMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    updateHoverFromClientX(e.clientX)
  }

  function handleTouchStart(e: React.TouchEvent<HTMLButtonElement>) {
    // A tap that lands ON the "Expand" chip is unambiguous — the reader asked
    // for the dialog, not a value preview — so it skips the arm-then-activate
    // dance entirely. Without this the one control that LOOKS like a button
    // would be the one that needs two taps, which is worse than the
    // undiscoverable version it replaced.
    if (expandRef.current && e.target instanceof Node && expandRef.current.contains(e.target)) {
      disarmTouch()
      return
    }
    const touch = e.touches[0]
    if (touch) updateHoverFromClientX(touch.clientX)
    if (!suppressNextClickRef.current && armTimeoutRef.current == null) {
      // Cold sparkline: this tap previews only. The click that's about to
      // fire from this same gesture gets suppressed below.
      suppressNextClickRef.current = true
      setTouchArmed(true)
      armTimeoutRef.current = setTimeout(disarmTouch, TOUCH_ARM_MS)
    } else {
      // Already armed from a previous tap — this is the "activate" tap.
      suppressNextClickRef.current = false
    }
  }

  function handleClick() {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false
      return
    }
    disarmTouch()
    setOpen(true)
  }

  const hoverPoint = hoverIdx != null ? points[hoverIdx] : null
  const hoverFrac = hoverIdx != null && points.length > 1 ? hoverIdx / (points.length - 1) : 0

  return (
    <>
      <div
        ref={railRef}
        className="relative"
        onMouseMove={points.length >= 2 ? handleMouseMove : undefined}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {/* The caption and the "Expand" affordance live INSIDE the button, not
            beside it, for two reasons measured on an iPhone 13:
              • the bare 24px svg was the entire tap target — barely half
                Apple's 44px minimum, and the single hardest thing to hit on
                the page. `TAP_LG` plus the caption row clears 44 naturally.
              • nothing said the line was tappable at all. On a mouse the
                zoom-in cursor hints it; a thumb has no cursor, so the only
                way to discover the expand dialog was to guess. */}
        <button
          type="button"
          onTouchStart={points.length >= 2 ? handleTouchStart : undefined}
          onClick={handleClick}
          aria-label={`Expand ${label} chart`}
          className={cn(
            'group block w-full cursor-zoom-in rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            TAP_LG,
          )}
        >
          <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} className="h-6 w-full" preserveAspectRatio="none">
            {geom.segments.map((pts, i) => (
              <polyline key={i} points={pts} fill="none" stroke={stroke} strokeWidth={1.5}
                vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {geom.dots.map((d, i) => (
              // Same clamp-into-viewbox rationale as before: a point at the
              // series min/max sits exactly on y=0/y=SPARK_H, where default
              // svg overflow:hidden would clip an already sub-pixel mark.
              <rect key={i}
                x={Math.min(Math.max(d.x, DOT_HALF), SPARK_W - DOT_HALF) - DOT_HALF}
                y={Math.min(Math.max(d.y, DOT_HALF), SPARK_H - DOT_HALF) - DOT_HALF}
                width={DOT_HALF * 2} height={DOT_HALF * 2} fill={stroke} />
            ))}
            {hoverPoint && (
              <line x1={hoverFrac * SPARK_W} x2={hoverFrac * SPARK_W} y1={0} y2={SPARK_H}
                stroke={stroke} strokeOpacity={0.35} strokeWidth={1} vectorEffect="non-scaling-stroke" />
            )}
          </svg>
          <span className="mt-0.5 flex items-start justify-between gap-2">
            {/* Wraps rather than truncates: in a phone-width tile the caption
                shares its row with the Expand chip, and "12 mo · year to
                date" clipped to "12 MO · YEA…" loses the very caveat it
                exists to carry (this series restarts every January). */}
            <span className="min-w-0 text-xs leading-tight text-muted-foreground">{caption}</span>
            {/* aria-hidden as a whole: the button's own aria-label already
                says "Expand <metric> chart", and a screen reader announcing
                "Expand" twice is worse than not announcing this at all. */}
            <span
              ref={expandRef}
              aria-hidden
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-xs font-medium text-link group-hover:bg-muted"
            >
              <Maximize2 className="size-3" />
              Expand
            </span>
          </span>
        </button>
        {hoverPoint && (
          <div
            role="tooltip"
            // Centred in the middle of the tile, anchored by its near edge toward
            // the ends so a 12 px bubble never runs off a phone screen.
            className={cn(
              'pointer-events-none absolute bottom-full z-20 mb-1 whitespace-nowrap rounded border border-border bg-white px-1.5 py-0.5 text-xs font-medium text-foreground shadow-sm',
              hoverFrac >= 0.3 && hoverFrac <= 0.7 && '-translate-x-1/2',
            )}
            style={hoverFrac < 0.3
              ? { left: `${Math.max(hoverFrac, 0) * 100}%` }
              : hoverFrac > 0.7
                ? { right: `${(1 - Math.min(hoverFrac, 1)) * 100}%` }
                : { left: `${hoverFrac * 100}%` }}
          >
            {/* `actual` first: on a clipped trend month `value` is the axis cap
                the line is drawn at, not the figure — see SparkPoint. */}
            {monthLabel(hoverPoint.month)}: {hoverPoint.value == null
              ? 'no data'
              : formatSparkValue(hoverPoint.actual ?? hoverPoint.value, kind)}
            {touchArmed && <span className="block text-muted-foreground">tap again to expand</span>}
          </div>
        )}
      </div>
      <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v) disarmTouch() }}>
        {/* `max-h`/`overflow-y-auto`: DialogContent ships neither, and on a
            390×664 phone the Total-experience dialog (description + 280px
            chart + the five-row reconciliation strip + the CSV link) is
            taller than the viewport — without a scroller the bottom of the
            chart is simply unreachable. `dvh` so an iOS URL bar sliding in
            doesn't clip it either.
            `grid-cols`: DialogContent's implicit grid column grows to its
            content's minimum width, and the chart's (aspect-video at 280px
            tall, ~500px) is wider than a phone. Let the column shrink. */}
        <DialogContent className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            {/* Clear of the close button (absolute, top right); both sides on phones, where the header is centred. */}
            <DialogTitle className="px-8 leading-tight sm:pl-0 sm:leading-none">{label}</DialogTitle>
            <DialogDescription>
              Monthly values, trailing 12 months — hover a point for the exact figure.
              {note && ` ${note}`}
              {wantsTotals && (
                netTotals.status === 'loading'
                  ? ' Loading total experience…'
                  : kind === 'net'
                    ? ' Bars split each month’s movement in total experience into accrual, joined and left — they add up to the change exactly (Eagle Watch service only, reconstructed from month-end rosters).'
                    : ' Total experience shown per month (Eagle Watch service only — reconstructed as of each month’s end).'
              )}
            </DialogDescription>
          </DialogHeader>
          <div style={{ height: 280 }}>
            <ExpandChart
              points={points} stroke={stroke} kind={kind} height={280}
              totals={netTotals.status === 'ready' ? netTotals.totals : null}
              decompose={kind === 'net'}
            />
          </div>
          {reconcile && netTotals.status === 'ready' && (
            <ReconciliationStrip totals={netTotals.totals} />
          )}
          {wantsTotals && netTotals.status === 'error' && (
            <p className="text-xs text-muted-foreground">
              {kind === 'net'
                ? 'Couldn’t load total experience for these months — the net-change figures above are still accurate.'
                : 'Couldn’t load the month-by-month breakdown — the figures above are still accurate.'}
            </p>
          )}
          {exportHref && (
            <a
              href={exportHref}
              // The visible text can stay generic (one dialog is open at a
              // time), but the accessible name names the metric — the six
              // stock tiles all offer this link and "Download CSV" alone
              // would be indistinguishable out of context (WCAG 2.4.4).
              aria-label={`Download ${label} monthly figures as CSV`}
              className={cn(
                'inline-flex items-center rounded text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                TAP_LG,
              )}
            >
              Download these monthly figures (CSV) →
            </a>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
