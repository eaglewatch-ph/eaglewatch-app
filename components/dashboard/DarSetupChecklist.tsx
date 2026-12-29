'use client'

// The four steps that make a site's DAR usable, first on the detachment's DAR tab. Plain data props only: the page
// (server) loads them. A client component for one reason: the Supervisors link switches tabs on this same page.
import Link from 'next/link'
import type { MouseEvent, ReactNode } from 'react'
import { Check } from 'lucide-react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import type { DarReadiness } from '@/lib/dar/readiness'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'

type StepStatus = 'done' | 'todo' | 'waiting'

export type DarSetupChecklistProps = {
  detachmentId: string
  readiness: DarReadiness
  /** The posts read failed: a count of 0 must not read as "no posts". */
  postsUnknown?: boolean
  dsStart: string | null
  dsEnd: string | null
  nsStart: string | null
  nsEnd: string | null
  darEnabled: boolean
  darEnabledAt: string | null
  /** classifyHoursOwnership(...).label: whether DAR fills payroll hours here today. */
  hoursLabel: string
}

const LINK = 'inline-flex items-center text-sm font-medium text-link hover:underline'

function hours(start: string | null, end: string | null): string | null {
  return start && end ? `${start.slice(0, 5)} – ${end.slice(0, 5)}` : null
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export function DarSetupChecklist({
  detachmentId,
  readiness,
  postsUnknown = false,
  dsStart,
  dsEnd,
  nsStart,
  nsEnd,
  darEnabled,
  darEnabledAt,
  hoursLabel,
}: DarSetupChecklistProps) {
  const { writeParams } = useUrlParams()
  const base = `/dashboard/admin/clients/detachments/${detachmentId}`

  // Shallow: the server page never reads `tab`, and DetachmentForm follows the URL. A new-tab click stays a link.
  function openSupervisorsTab(e: MouseEvent) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    writeParams((sp) => sp.set('tab', 'supervisors'), { shallow: true })
  }

  const hasPosts = !postsUnknown && readiness.activePosts > 0
  const ds = hours(dsStart, dsEnd)
  const ns = hours(nsStart, nsEnd)
  const missingShifts = [!ds && 'day shift', !ns && 'night shift'].filter(Boolean).join(' and ')
  const setShifts = [ds && `Day ${ds}.`, ns && `Night ${ns}.`].filter(Boolean).join(' ')
  const canSignIn = readiness.canOpen + readiness.coverageCanOpen > 0

  const steps: { title: string; status: StepStatus; text: ReactNode; link: ReactNode }[] = [
    {
      title: 'Add the posts',
      status: hasPosts ? 'done' : readiness.hasSubmittedProposal ? 'waiting' : 'todo',
      text: postsUnknown
        ? 'Could not load the posts. Reload the page.'
        : hasPosts
          ? `${count(readiness.activePosts, 'active post')}.`
          : readiness.hasSubmittedProposal
            ? 'A post request is waiting for approval.'
            : 'No posts yet. Posts are the places guards stand; the DAR lists one line per post.',
      link: <Link href={`${base}/posts`} className={cn(TAP_MD, LINK)}>Open the posts page</Link>,
    },
    {
      title: "Set the site's shift hours",
      status: ds && ns ? 'done' : 'todo',
      text: [setShifts, missingShifts && `Not set: ${missingShifts}.`].filter(Boolean).join(' '),
      link: <Link href={`${base}/posts#site-shift-hours`} className={cn(TAP_MD, LINK)}>Open the shift hours</Link>,
    },
    {
      title: 'A supervisor who can sign in',
      status: canSignIn ? 'done' : 'todo',
      text: [
        readiness.assigned === 0
          ? 'No supervisor is assigned.'
          : `${count(readiness.assigned, 'supervisor')}, ${readiness.canOpen} can sign in.`,
        readiness.coverageCanOpen > 0 && `${count(readiness.coverageCanOpen, 'covering supervisor')} can sign in.`,
      ].filter(Boolean).join(' '),
      link: (
        <Link href={`${base}?tab=supervisors`} onClick={openSupervisorsTab} className={cn(TAP_MD, LINK)}>
          Open the Supervisors tab
        </Link>
      ),
    },
    {
      title: 'Turn DAR on',
      status: darEnabled ? 'done' : 'todo',
      text: darEnabled ? (
        <>
          On{darEnabledAt ? <> since <PhtDate instant={darEnabledAt} /></> : null}. DAR payroll hours: {hoursLabel}.
        </>
      ) : hasPosts ? (
        "Off. Once it is on, only the DAR fills payroll hours here, and guards' sound-offs stop filling them."
      ) : (
        'Off. Add the posts first (step 1). Once DAR is on, only the DAR fills payroll hours here.'
      ),
      link: <a href="#dar-enrollment" className={cn(TAP_MD, LINK)}>Go to the DAR switch</a>,
    },
  ]
  const allDone = steps.every((s) => s.status === 'done')

  const body = (
    <>
      <ol className="space-y-3">
        {steps.map((s, i) => (
          <li key={s.title} data-step={i + 1} className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip tone={s.status === 'done' ? 'success' : 'warning'} icon={s.status === 'todo' ? 'attention' : 'waiting'}>
                {s.status === 'done' ? 'Done' : s.status === 'waiting' ? 'Waiting' : 'To do'}
              </StatusChip>
              <p className="min-w-0 break-words text-sm font-semibold">{i + 1}. {s.title}</p>
            </div>
            <p className="mt-1 break-words text-sm text-muted-foreground">{s.text}</p>
            {s.link}
          </li>
        ))}
      </ol>
      <Link href="/dashboard/admin/clients/idof/post-proposals?tab=guide" className={cn(TAP_MD, LINK, 'mt-2')}>
        Read the posts guide
      </Link>
    </>
  )

  if (!allDone) {
    return <Panel title="DAR setup" titleAs="h3">{body}</Panel>
  }
  return (
    <details className="rounded-lg border bg-card">
      <summary className={cn(TAP_MD, 'flex cursor-pointer select-none items-center gap-2 px-4 py-2 text-sm font-semibold')}>
        <Check className="size-4 shrink-0 text-success-fg" aria-hidden="true" />
        DAR setup: all done
      </summary>
      <div className="border-t p-4">{body}</div>
    </details>
  )
}
