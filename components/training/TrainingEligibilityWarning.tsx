'use client'

// Advisory training-eligibility warning on the Assignment Order form
// (spec: training-assignment-gate). Mirrors RehireFlagWarning: fetch on
// mount via server action; renders nothing while loading / compliant /
// enforcement off. Never disables submit.
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { GraduationCap } from 'lucide-react'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'
import { getTrainingWarningsForGuards } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

const fmtDate = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
      })
    : null

export default function TrainingEligibilityWarning({
  guardId, guardName,
  // What "advisory" means on THIS surface — the AO forms keep the default;
  // approval panels (transfer, RBTD) pass their own outcome wording.
  advisoryClause = 'the Assignment Order still files',
}: { guardId: string; guardName: string; advisoryClause?: string }) {
  const [warning, setWarning] = useState<AssignmentTrainingWarning | null>(null)

  useEffect(() => {
    let cancelled = false
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (cancelled ? null : getTrainingWarningsForGuards([guardId]))).then((res) => {
      if (cancelled || !res) return
      if ('ok' in res) setWarning(res.warnings[guardId] ?? null)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [guardId])

  if (!warning) return null

  const headline = warning.reason === 'overdue'
    ? `has an overdue training refresher${warning.curriculumName ? ` — ${warning.curriculumName}` : ''}`
    : `has not completed enforced training${warning.curriculumName ? ` — ${warning.curriculumName}` : ''}`
  const detail = warning.severity === 'past_grace'
    ? (warning.reason === 'overdue' && warning.worstDueAt
        ? `Overdue since ${fmtDate(warning.worstDueAt)}.`
        : 'Past the grace window.')
    : (warning.graceEndsAt ? `Grace window ends ${fmtDate(warning.graceEndsAt)}.` : '')

  return (
    // role="status" because the panel arrives after mount — without it a screen
    // reader never announces the warning. Mirrors RetroGateBanner.
    <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-1.5">
      <p className="font-medium inline-flex items-center gap-1.5">
        <GraduationCap className="h-4 w-4 flex-none" aria-hidden />
        {guardName} {headline}
      </p>
      <p className="flex items-center gap-2 flex-wrap">
        <span>{detail ? `${detail} ` : ''}This is advisory — {advisoryClause}.</span>
        <Link
          href={`/dashboard/admin/training/refreshers?q=${encodeURIComponent(guardName)}`}
          className={`inline-flex items-center underline ${TAP_ALWAYS}`}
        >
          View refreshers
        </Link>
      </p>
    </div>
  )
}
