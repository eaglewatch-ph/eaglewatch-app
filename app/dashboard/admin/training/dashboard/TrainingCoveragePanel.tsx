'use client'
// Training coverage panel — the denominator the queue below cannot show.
// Structure mirrors AdoptionFunnelPanel (expiring-files/renewals): a banner for
// the binding constraint, collapsed body, stage breakdown, per-track table.
import { useState } from 'react'
import { UserPlus } from 'lucide-react'
import { OPEN_BULK_INVITE_EVENT } from '@/lib/training/bulk-invite'
import type { TrainingCoveragePanelData } from '@/lib/training/coverage-queries'
import type { TrackCoverage } from '@/lib/training/coverage'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Number#toLocaleString is not a timezone call, so lint:tz allows it with no
// timeZone option. Four-figure counts read as noise without separators.
const num = (n: number) => n.toLocaleString('en-PH')
const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 100))

function VerdictChip({ data }: { data: TrainingCoveragePanelData }) {
  const v = data.verdict
  switch (v.kind) {
    case 'provisioning_bottleneck':
      return (
        <span className="inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800">
          Only {num(data.overall.reachable)} of {num(v.targeted)} assigned employees can be reached
          ({Math.round(v.reachRate * 100)}%) — {num(v.noAccount)} have no portal account. Provisioning
          is the ceiling; invite them before changing anything else.
        </span>
      )
    case 'activation_bottleneck':
      return (
        <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
          {num(v.notEnrolled)} of {num(v.reachable)} reachable employees are assigned training but
          have no enrollment ({Math.round(v.enrolledRate * 100)}% enrolled) — they have never opened
          the portal. The nightly sweep backfills these; a persistent figure means the sweep is failing.
        </span>
      )
    case 'engagement_bottleneck':
      return (
        <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
          Only {num(v.started)} of {num(v.enrolled)} enrolled employees have any activity
          ({Math.round(v.startedRate * 100)}%) — reach and enrollment are fine; the problem is
          getting people to start.
        </span>
      )
    case 'healthy':
      return (
        <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
          Coverage healthy — {Math.round(v.reachRate * 100)}% reachable, {Math.round(v.enrolledRate * 100)}% enrolled,
          {' '}{Math.round(v.startedRate * 100)}% started
        </span>
      )
    default: {
      // A 5th verdict kind added later is a compile error here, not a blank chip.
      const _exhaustive: never = v
      return _exhaustive
    }
  }
}

function TrackRow({ t }: { t: TrackCoverage }) {
  const stages: Array<{ label: string; value: number; tone: string }> = [
    { label: 'Reachable', value: t.reachable, tone: 'bg-sky-500' },
    { label: 'Enrolled', value: t.enrolled, tone: 'bg-indigo-500' },
    { label: 'Started', value: t.started, tone: 'bg-violet-500' },
    { label: 'Complete', value: t.complete, tone: 'bg-emerald-500' },
  ]
  return (
    <tr className="border-t align-top">
      <td className="py-2 pr-3">
        <div className="font-medium text-slate-800">{t.curriculumName}</div>
        {t.isDefault && <div className="text-[11px] text-slate-500">Default — targets everyone</div>}
      </td>
      <td className="py-2 pr-3 text-right tabular-nums">{num(t.targeted)}</td>
      <td className="py-2 pr-3 text-right tabular-nums text-red-700">{num(t.noAccount)}</td>
      <td className="py-2">
        <div className="space-y-1">
          {stages.map((s) => (
            <div key={s.label} className="grid grid-cols-[4.5rem_1fr_4.5rem] items-center gap-2 text-[11px]">
              <span className="text-slate-600">{s.label}</span>
              <div className="h-2.5 overflow-hidden rounded bg-slate-100"
                   role="img"
                   aria-label={`${t.curriculumName} — ${s.label}: ${s.value} of ${t.targeted} targeted (${pct(s.value, t.targeted)}%)`}>
                <div className={`h-full ${s.tone}`} style={{ width: `${pct(s.value, t.targeted)}%` }} />
              </div>
              <span className="text-right tabular-nums text-slate-700">
                {num(s.value)} · {pct(s.value, t.targeted)}%
              </span>
            </div>
          ))}
        </div>
      </td>
    </tr>
  )
}

export default function TrainingCoveragePanel({ data }: { data: TrainingCoveragePanelData }) {
  const [open, setOpen] = useState(false)
  const o = data.overall

  // Shortcut into the bulk-invite dialog on the un-provisioned cohort. This is
  // deliberately NOT a queue filter: people with no account have no enrollment
  // row, so they were never among the rows below to be filtered down to. The
  // only useful action on that number is to invite them.
  const openInvite = () => {
    window.dispatchEvent(
      new CustomEvent(OPEN_BULK_INVITE_EVENT, { detail: 'all_unprovisioned' }),
    )
  }

  const items: Array<{ label: string; value: number; onClick?: () => void }> = [
    { label: 'Assigned training', value: o.targeted },
    { label: 'Reachable (has an account)', value: o.reachable },
    { label: 'No portal account', value: o.noAccount, onClick: o.noAccount > 0 ? openInvite : undefined },
    { label: 'Enrolled in every assigned track', value: o.fullyEnrolled },
    { label: 'Enrolled in some', value: o.partiallyEnrolled },
    { label: 'Enrolled in none', value: o.notEnrolled },
    { label: 'Started something', value: o.started },
    { label: 'Finished everything assigned', value: o.allComplete },
  ]

  return (
    <div className="mb-3 rounded-lg border border-gray-200 bg-white">
      {/* The invite shortcut sits OUTSIDE the toggle button — a link nested in a
          button is invalid, and it must stay reachable while the panel is
          collapsed, which is how it is 95% of the time. */}
      <div className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={cn('flex flex-wrap items-center gap-2 text-left', TAP_MD)}
          aria-expanded={open}
        >
          <span className="text-sm font-semibold text-gray-900">Training coverage</span>
          <VerdictChip data={data} />
          <span className="text-xs text-gray-400">{open ? 'Hide' : 'Show'}</span>
        </button>
        {o.noAccount > 0 && (
          <button
            type="button"
            onClick={openInvite}
            className={cn('inline-flex items-center gap-1.5 rounded-full bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 ring-1 ring-inset ring-red-600/20 hover:bg-red-100', TAP_MD)}
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            {num(o.noAccount)} with no account — invite
          </button>
        )}
      </div>

      {open && (
        <div className="space-y-5 border-t border-gray-100 px-4 py-4">
          <div>
            <p className="mb-2 text-xs font-semibold text-gray-700">Who is in the programme at all</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {items.map((it) => {
                const body = (
                  <>
                    <p className="text-[11px] text-gray-500">{it.label}</p>
                    <p className="text-sm font-semibold tabular-nums text-gray-900">{num(it.value)}</p>
                  </>
                )
                return it.onClick ? (
                  <button
                    key={it.label}
                    type="button"
                    onClick={it.onClick}
                    className={cn('rounded border border-gray-100 bg-gray-50 px-2 py-1.5 text-left hover:border-red-200 hover:bg-red-50', TAP_MD)}
                    title="Open the bulk-invite dialog on everyone without an account"
                  >
                    {body}
                  </button>
                ) : (
                  <div key={it.label} className="rounded border border-gray-100 bg-gray-50 px-2 py-1.5">
                    {body}
                  </div>
                )
              })}
            </div>
            <p className="mt-2 text-xs text-gray-600">
              The queue below only lists people who already have an enrollment row, so it shows{' '}
              {num(o.fullyEnrolled + o.partiallyEnrolled)} of {num(o.targeted)} assigned employees.
              It says nothing about the {num(o.noAccount)} with no portal account or the{' '}
              {num(o.notEnrolled)} reachable employees with no enrollment.
            </p>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[38rem] text-xs">
              <thead>
                <tr className="text-left uppercase text-slate-500">
                  <th className="pb-1">Track</th>
                  <th className="pb-1 text-right">Targeted</th>
                  <th className="pb-1 text-right">No account</th>
                  <th className="pb-1">Stages</th>
                </tr>
              </thead>
              <tbody>
                {data.tracks.map((t) => <TrackRow key={t.curriculumId} t={t} />)}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
