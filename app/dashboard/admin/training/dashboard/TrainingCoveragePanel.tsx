'use client'
// Training coverage panel — the denominator the queue below cannot show.
// Structure mirrors AdoptionFunnelPanel (expiring-files/renewals): a status word
// and sentence for the first thing to fix, collapsed body, stage breakdown,
// per-track table (cards on a phone).
import { useId, useState } from 'react'
import { UserPlus } from 'lucide-react'
import { OPEN_BULK_INVITE_EVENT } from '@/lib/training/bulk-invite'
import type { TrainingCoveragePanelData } from '@/lib/training/coverage-queries'
import type { TrackCoverage } from '@/lib/training/coverage'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusChipProps } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Number#toLocaleString is not a timezone call, so lint:tz allows it with no
// timeZone option. Four-figure counts read as noise without separators.
const num = (n: number) => n.toLocaleString('en-PH')
const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 100))
const rate = (r: number) => `${Math.round(r * 100)}%`

type Verdict = { tone: StatusChipProps['tone']; word: string; sentence: string }

function describeVerdict(data: TrainingCoveragePanelData): Verdict {
  const v = data.verdict
  const o = data.overall
  switch (v.kind) {
    case 'provisioning_bottleneck':
      return {
        tone: 'danger', word: 'Accounts missing',
        sentence: `Only ${num(o.reachable)} of ${num(v.targeted)} assigned employees can be reached (${rate(v.reachRate)}). ${num(v.noAccount)} have no portal account, so invite them first.`,
      }
    case 'activation_bottleneck':
      return {
        tone: 'warning', word: 'Not enrolled',
        sentence: `${num(o.reachableNotEnrolled)} of ${num(v.reachable)} reachable employees are assigned training but have no enrollment, and ${rate(v.enrolledRate)} are enrolled in every assigned track. The nightly job should enrol them; if this stays high, that job is not working.`,
      }
    case 'engagement_bottleneck':
      return {
        tone: 'warning', word: 'Not started',
        sentence: `Only ${num(v.started)} of ${num(v.enrolled)} enrolled employees have any activity (${rate(v.startedRate)}). Accounts and enrollment are fine; the next step is getting people to start.`,
      }
    case 'healthy':
      return {
        tone: 'success', word: 'Healthy',
        sentence: `${rate(v.reachRate)} can be reached, ${rate(v.enrolledRate)} are enrolled and ${rate(v.startedRate)} have started.`,
      }
    default: {
      // A 5th verdict kind added later is a compile error here, not a blank chip.
      const _exhaustive: never = v
      return _exhaustive
    }
  }
}

function TrackName({ t }: { t: TrackCoverage }) {
  return (
    <>
      <div className="break-words font-medium text-foreground">{t.curriculumName}</div>
      {t.isDefault && <div className="text-xs text-muted-foreground">Default: targets everyone</div>}
    </>
  )
}

function TrackStages({ t }: { t: TrackCoverage }) {
  // One colour for every stage: the words name them.
  const stages: Array<{ label: string; value: number }> = [
    { label: 'Reachable', value: t.reachable },
    { label: 'Enrolled', value: t.enrolled },
    { label: 'Started', value: t.started },
    { label: 'Complete', value: t.complete },
  ]
  return (
    <div className="space-y-1">
      {stages.map((s) => (
        <div key={s.label} className="grid grid-cols-[5rem_minmax(0,1fr)_6rem] items-center gap-2 text-xs">
          <span className="text-muted-foreground">{s.label}</span>
          <div className="h-2.5 overflow-hidden rounded bg-muted"
               role="img"
               aria-label={`${t.curriculumName} — ${s.label}: ${s.value} of ${t.targeted} targeted (${pct(s.value, t.targeted)}%)`}>
            <div className="h-full bg-primary" style={{ width: `${pct(s.value, t.targeted)}%` }} />
          </div>
          <span className="text-right tabular-nums text-foreground">
            {num(s.value)} · {pct(s.value, t.targeted)}%
          </span>
        </div>
      ))}
    </div>
  )
}

export default function TrainingCoveragePanel({ data, canInvite }: {
  data: TrainingCoveragePanelData
  /** True only for someone who gets the Bulk invite box: the shortcuts open it. */
  canInvite: boolean
}) {
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const o = data.overall
  const verdict = describeVerdict(data)

  // Shortcut into the bulk-invite dialog on the un-provisioned cohort. This is
  // deliberately NOT a queue filter: people with no account have no enrollment
  // row, so they were never among the rows below to be filtered down to. The
  // only useful action on that number is to invite them.
  const openInvite = () => {
    window.dispatchEvent(
      new CustomEvent(OPEN_BULK_INVITE_EVENT, { detail: 'all_unprovisioned' }),
    )
  }
  const invitable = canInvite && o.noAccount > 0

  const items: Array<{ label: string; value: number; onClick?: () => void }> = [
    { label: 'Assigned training', value: o.targeted },
    { label: 'Reachable (has an account)', value: o.reachable },
    { label: 'No portal account', value: o.noAccount, onClick: invitable ? openInvite : undefined },
    { label: 'Enrolled in every assigned track', value: o.fullyEnrolled },
    { label: 'Enrolled in some', value: o.partiallyEnrolled },
    { label: 'Enrolled in none', value: o.notEnrolled },
    { label: 'Started something', value: o.started },
    { label: 'Finished everything assigned', value: o.allComplete },
  ]

  return (
    <Panel className="mb-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">Training coverage</h2>
        <StatusChip tone={verdict.tone} icon="attention">{verdict.word}</StatusChip>
      </div>
      <p className="mt-1 break-words text-sm text-foreground">{verdict.sentence}</p>
      {/* The invite shortcut sits outside the collapsed body: it must stay
          reachable while the panel is closed, which is how it is 95% of the time. */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={TAP_MD}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
        >
          {open ? 'Hide details' : 'Show details'}
        </Button>
        {invitable && (
          <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'h-auto whitespace-normal md:min-h-8')} onClick={openInvite}>
            <UserPlus aria-hidden="true" />
            {num(o.noAccount)} with no account: invite
          </Button>
        )}
      </div>

      {open && (
        <div id={detailsId} className="mt-4 space-y-5 border-t pt-4">
          <div>
            <p className="mb-2 text-xs font-semibold text-foreground">Who is in the programme at all</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {items.map((it) => {
                const body = (
                  <>
                    <p className="text-xs text-muted-foreground">{it.label}</p>
                    <p className="text-sm font-semibold tabular-nums text-foreground">{num(it.value)}</p>
                  </>
                )
                return it.onClick ? (
                  <button
                    key={it.label}
                    type="button"
                    onClick={it.onClick}
                    className={cn('rounded-md border border-input bg-card px-2 py-1.5 text-left hover:bg-accent', TAP_MD)}
                    title="Open the bulk-invite dialog on everyone without an account"
                  >
                    {body}
                  </button>
                ) : (
                  <div key={it.label} className="rounded-md border bg-muted px-2 py-1.5">
                    {body}
                  </div>
                )
              })}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              The list below only shows people who already have an enrollment row:{' '}
              {num(o.fullyEnrolled + o.partiallyEnrolled)} of {num(o.targeted)} assigned employees.
              It leaves out the {num(o.noAccount)} with no portal account and the{' '}
              {num(o.reachableNotEnrolled)} reachable employees with no enrollment.
            </p>
          </div>

          <table className="hidden w-full text-xs md:table">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="pb-1 font-medium">Track</th>
                <th className="pb-1 pr-3 text-right font-medium">Targeted</th>
                <th className="pb-1 pr-3 text-right font-medium">No account</th>
                <th className="pb-1 font-medium">Stages</th>
              </tr>
            </thead>
            <tbody>
              {data.tracks.map((t) => (
                <tr key={t.curriculumId} className="border-t align-top">
                  <td className="py-2 pr-3"><TrackName t={t} /></td>
                  <td className="py-2 pr-3 text-right tabular-nums">{num(t.targeted)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-danger-fg">{num(t.noAccount)}</td>
                  <td className="w-1/2 py-2"><TrackStages t={t} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="space-y-2 md:hidden">
            {data.tracks.map((t) => (
              <li key={t.curriculumId} className="space-y-2 rounded-md border p-3 text-xs">
                <div><TrackName t={t} /></div>
                <p className="text-muted-foreground">
                  Targeted <span className="tabular-nums text-foreground">{num(t.targeted)}</span>
                  {' · '}No account <span className="tabular-nums text-danger-fg">{num(t.noAccount)}</span>
                </p>
                <TrackStages t={t} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  )
}
