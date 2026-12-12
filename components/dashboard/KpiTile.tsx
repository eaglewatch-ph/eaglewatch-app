// components/dashboard/KpiTile.tsx
import Link from 'next/link'
import type { LucideIcon } from 'lucide-react'
import { TrendSparkline } from './TrendSparkline'
import { SourceStatusChip, type ChipTone } from './SourceStatusChip'
import { MetricHint } from '@/components/ui/MetricHint'
import { InfoPopover } from '@/components/admin/deployment-stats/InfoPopover'

type KpiTileProps = {
  label: string
  value: string | number
  unit?: string
  trend?: { text: string; tone: 'good' | 'bad' | 'neutral' }
  /** Optional plain line under the trend (e.g. "Through 3 Nov · 2 days awaiting import"). Plain data. */
  note?: string
  icon: string | LucideIcon
  href: string
  sparkline?: Array<number | null>
  /** Opt-in: a null sparkline point is a real gap ("not known yet", e.g. awaiting a roster import), so no line is
   *  drawn across it. Off by default: other tiles keep one line joining their non-null points. */
  sparklineBreakAtNulls?: boolean
  /** Optional source pill next to the label (plain data — serializable). */
  badge?: { label: string; desc: string; tone: ChipTone }
  /** Plain-language "what this actually counts" note — one string per
   *  paragraph, rendered as the ⓘ beside the label. Plain data, so it
   *  crosses the server→client boundary safely. */
  hint?: string[]
}

const toneClass = {
  good:    'text-green-600',
  bad:     'text-red-600',
  neutral: 'text-gray-500',
} as const

export function KpiTile({ label, value, unit, trend, note, icon: Icon, href, sparkline, sparklineBreakAtNulls = false, badge, hint }: KpiTileProps) {
  return (
    // The card is a plain <div>, not the <Link> it used to be, because the ⓘ
    // trigger is a <button> and button-inside-anchor is invalid HTML — the
    // anchor swallows the tap, leaving the hint unreachable. Instead the
    // anchor wraps the label text and stretches over the whole card with an
    // inset ::after overlay, so the card still navigates from anywhere except
    // the ⓘ, which sits above the overlay on its own stacking context.
    // Accessible name stays the label text inside the anchor.
    <div className="relative bg-white border border-gray-200 rounded-lg p-3 transition-colors hover:border-blue-300">
      {typeof Icon === 'string' ? (
        <span className="absolute top-2.5 right-2.5 text-xs opacity-50" aria-hidden="true">{Icon}</span>
      ) : (
        <Icon className="absolute top-2.5 right-2.5 size-3.5 text-gray-400" aria-hidden="true" />
      )}
      <div className="text-xs text-gray-500 font-medium pr-5">
        <span className="inline-flex flex-wrap items-center gap-1">
          {/* The `after:inset-0` overlay below is this control's hit area and it
              covers the whole tile — label, hero number and sparkline, well over
              44px in both axes. Sizing the anchor would pad the label row inside
              the tile and not change where a thumb can land. */}
          {/* tap-ok: stretched link — the after:inset-0 overlay IS the hit area (see above) */}
          <Link
            href={href}
            className="rounded-sm after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            {label}
          </Link>
          {/* The source pill explains itself on a tap, Enter/Space or hover (a bare title never opens on a phone).
              z-10 lifts it above the stretched link's overlay, like the ⓘ below. */}
          {badge && (
            badge.desc ? (
              <span className="relative z-10">
                <InfoPopover
                  align="start"
                  trigger={<SourceStatusChip label={badge.label} tone={badge.tone} />}
                  label={`${badge.label} — what this label means`}
                  contentLabel={`About the ${badge.label} label`}
                  text={badge.desc}
                  triggerClassName="inline-flex items-center"
                />
              </span>
            ) : (
              <SourceStatusChip label={badge.label} tone={badge.tone} />
            )
          )}
          {/* -ml-1 cancels MetricHint's own leading margin, which exists for
              the plain-text label runs it usually sits in; here the flex
              parent's gap already provides the spacing. */}
          {hint && (
            <span className="relative z-10 -ml-1">
              <MetricHint label={label} paragraphs={hint} />
            </span>
          )}
        </span>
      </div>
      <div className="text-xl font-bold text-gray-900 tabular-nums leading-none mt-1.5">
        {value}{unit && <span className="text-xs text-gray-400 font-medium ml-0.5">{unit}</span>}
      </div>
      {trend && <div className={`text-xs mt-1.5 ${toneClass[trend.tone]}`}>{trend.text}</div>}
      {note && <div className="text-xs mt-1 text-gray-500">{note}</div>}
      {sparkline && (
        <div className="mt-1.5">
          <TrendSparkline points={sparkline} breakAtNulls={sparklineBreakAtNulls} />
        </div>
      )}
    </div>
  )
}
