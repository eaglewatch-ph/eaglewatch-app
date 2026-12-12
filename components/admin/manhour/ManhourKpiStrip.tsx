// components/admin/manhour/ManhourKpiStrip.tsx — server-renderable KPI stat cards
// for the Manhour compliance overview. No 'use client' needed; the markup is
// static and MetricHint brings its own client boundary.
import Link from 'next/link'
import { MetricHint } from '@/components/ui/MetricHint'
import type { KpiBundle } from '@/lib/manhour/compliance-overview'

type KpiCardProps = {
  /** The primary large number to display. */
  value: string
  /** Main label below the number. */
  label: string
  /** Secondary sublabel — context like period or ratio. */
  sublabel?: string
  /** Destination page. */
  href: string
  /** Color tone: amber = something to act on, neutral = informational. */
  tone: 'amber' | 'neutral'
  /** Plain-language "what this actually counts" note, one string per
   *  paragraph — rendered as the ⓘ beside the label. */
  hint?: string[]
}

function KpiCard({ value, label, sublabel, href, tone, hint }: KpiCardProps) {
  const valueColor =
    tone === 'amber' ? 'text-amber-700' : 'text-gray-900'
  return (
    // A plain <div>, not the <Link> the whole card used to be: the ⓘ trigger
    // is a <button>, and button-inside-anchor is invalid HTML — the anchor
    // swallows the tap. The anchor now wraps the label text and stretches
    // over the card via an inset ::after overlay, so the card still navigates
    // from anywhere except the ⓘ, which sits above the overlay.
    <div className="relative flex flex-col gap-1 rounded-lg border border-gray-200 bg-white p-4 transition hover:border-indigo-400 hover:shadow-sm">
      <span className={`text-3xl font-bold tabular-nums ${valueColor}`}>{value}</span>
      {/* The hint trigger flows inside the label's own text run (same reason
          as the Experience tiles): these labels wrap, and a flex sibling
          would pin the ⓘ against the wrong line. */}
      <span className="text-sm font-medium text-gray-800">
        {/* tap-ok: stretched overlay (after:absolute after:inset-0) over the whole card — the
            overlay IS the target. Card floor ~112px even with no sublabel: p-4 (32px) +
            text-3xl value line (~36px) + this label line (~20px) + "View →" line (~16px) +
            2×gap-1 gaps (8px). */}
        <Link
          href={href}
          className="rounded-sm after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          {label}
        </Link>
        {hint && (
          <span className="relative z-10">
            <MetricHint label={label} paragraphs={hint} />
          </span>
        )}
      </span>
      {sublabel && <span className="text-xs text-gray-500">{sublabel}</span>}
      <span className="mt-1 text-xs text-indigo-600 font-medium">View →</span>
    </div>
  )
}

type Props = {
  kpis: KpiBundle
  /** Current half-month label like "Jun 2026 · 1–15" for contextual sublabels. */
  halfMonthLabel: string
  /** Today ISO for display e.g. "Jun 2, 2026". */
  todayLabel: string
}

export function ManhourKpiStrip({ kpis, halfMonthLabel, todayLabel }: Props) {
  const cards: KpiCardProps[] = [
    {
      value: String(kpis.biometricPending),
      label: 'Open biometric violations',
      sublabel: 'pending review',
      href: '/dashboard/admin/manhour/biometrics',
      tone: kpis.biometricPending > 0 ? 'amber' : 'neutral',
      hint: [
        'Crosscheck discrepancies nobody has actioned yet, across the whole agency and however far back they go — there is no date window on this number.',
        'Only untouched ones count: the moment a violation is acknowledged, exempted, escalated or resolved it drops out, so this is a to-do list rather than a total. It is a different count from the “Violations” figure inside a batch, which covers one site and one period and keeps the ones already dealt with.',
      ],
    },
    {
      value: String(kpis.singlePostFlaggedPosts),
      label: 'Flagged single posts',
      sublabel:
        kpis.singlePostTotalFlags > 0
          ? `${kpis.singlePostTotalFlags} total flags · ${halfMonthLabel}`
          : halfMonthLabel,
      href: '/dashboard/admin/manhour/single-post-recon',
      tone: kpis.singlePostFlaggedPosts > 0 ? 'amber' : 'neutral',
      hint: [
        'Single-post sites where this half-month’s DTR and sound-off records disagree with each other. It counts sites, not problems.',
        'One site can carry several kinds of flag, which is why the flag count beside it is usually the larger number. Current half-month only — it starts again at each cut-off.',
      ],
    },
    {
      value: String(kpis.singlePostCasesFiled),
      label: 'Single-post cases filed',
      sublabel: `IAS this period · ${halfMonthLabel}`,
      href: '/dashboard/admin/manhour/single-post-recon',
      tone: 'neutral',
      hint: [
        'Disciplinary cases raised out of those single-post findings during the current half-month.',
        'Every case filed against this period counts, whatever state it has since reached — filed, ongoing or closed. It is not a count of cases still open.',
      ],
    },
    {
      value: `${kpis.darSubmittedToday} / ${kpis.darEnrolledTotal}`,
      label: 'DAR submitted today',
      sublabel: todayLabel,
      href: '/dashboard/admin/manhour/dar',
      tone:
        kpis.darEnrolledTotal > 0 && kpis.darSubmittedToday < kpis.darEnrolledTotal
          ? 'amber'
          : 'neutral',
      hint: [
        'Sites that have already submitted today’s Daily Accomplishment Report, out of every site enrolled in DAR. Amended reports count as submitted.',
        'The right-hand number is enrolment as it stands right now, not as it stood this morning — a site enrolled today is already expected in the total.',
      ],
    },
    ...(kpis.manpowerPending !== null
      ? [
          {
            value: String(kpis.manpowerPending),
            label: 'Pending manpower deviations',
            sublabel: 'this period · extensions · undertime · unmanned',
            href: '/dashboard/admin/manhour/manpower-deviation',
            tone: (kpis.manpowerPending > 0 ? 'amber' : 'neutral') as 'amber' | 'neutral',
            hint: [
              'Extensions, undertime and unmanned posts still waiting for a reviewer, added together, for the current half-month.',
              'Half-month only. The Manpower Deviation page itself shows every period by default, so its pending numbers are normally larger — the two are not meant to match unless you set the same dates there.',
            ],
          },
        ]
      : []),
  ]

  return (
    <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-3">
      {cards.map((c, i) => (
        <KpiCard key={`${c.href}-${i}`} {...c} />
      ))}
    </div>
  )
}
