// app/dashboard/admin/human-resources/experience/subreason-worklist/page.tsx
// Sub-reason capture worklist (Experience D5 follow-on): recent exits whose
// WHY was never recorded, so HR can chase exit interviews systematically.
// Recording happens on the movement's detail page — the sync trigger carries
// it onto the employment record and into the Experience analytics. Exits with
// no movement on file (bulk imports / roster reseeds) have nowhere to record,
// so they are a count + CSV, not a fake to-do list.
import Link from 'next/link'
import { Download } from 'lucide-react'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { exitReasonLabel } from '@/lib/experience/constants'
import { loadSubReasonWorklist } from './data'

export const metadata = { title: 'Subreason Worklist' }


export const dynamic = 'force-dynamic'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
const MOVEMENT_PATH = '/dashboard/admin/deployment/guard-movement'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

/** Freshness pill: exit interviews decay fast — front-load the recent ones. */
function AgePill({ days }: { days: number }) {
  const cls = days <= 14
    ? 'bg-emerald-100 text-emerald-800'
    : days <= 45
      ? 'bg-amber-100 text-amber-800'
      : 'bg-gray-100 text-gray-600'
  return (
    <span className={cn('rounded px-1.5 py-0.5 text-xs tabular-nums', cls)}>
      {days === 0 ? 'today' : `${days.toLocaleString('en-US')}d ago`}
    </span>
  )
}

export default async function SubReasonWorklistPage() {
  await requireAdminSection('human-resources')
  const admin = createAdminClient()
  const d = await loadSubReasonWorklist(admin).catch((e: unknown) => {
    // Only a read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError || e instanceof FetchAllRowsError) return null
    throw e
  })
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={EXPERIENCE_PATH}>Back to Experience</Link>
    </Button>
  )

  if (!d) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Exits with no sub-reason" secondary={backLink} />
        <LoadFailedAlert what="the list of exits" />
      </div>
    )
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Exits with no sub-reason"
        caption={<>
          Exits from the last 12 months with no recorded sub-reason. Open the movement, pick the
          sub-reason the exit interview surfaced, and Save — it flows into the Experience
          page&rsquo;s &ldquo;Why they left&rdquo; analytics automatically.
        </>}
        secondary={backLink}
      />

      <div className="rounded-lg border bg-white p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-800">
            Recordable now ({d.recordable.length.toLocaleString('en-US')})
          </h2>
          <a
            href={`${EXPERIENCE_PATH}/subreason-worklist/export`} download
            className={cn('inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50', TAP_MD)}
          >
            <Download className="size-3.5" aria-hidden />Export CSV
          </a>
        </div>
        {d.recordable.length === 0
          ? (
            <p className="py-6 text-center text-sm text-gray-400">
              Nothing to chase — every movement-backed exit in the window already has a sub-reason.
            </p>
          )
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-gray-500">
                    <th className="py-1.5 pr-2 font-medium">Guard</th>
                    <th className="py-1.5 px-2 font-medium">Code</th>
                    <th className="py-1.5 px-2 font-medium">Exit date</th>
                    <th className="py-1.5 px-2 font-medium">Exited</th>
                    <th className="py-1.5 px-2 font-medium">Reason</th>
                    <th className="py-1.5 px-2 font-medium">Last detachment</th>
                    <th className="py-1.5 pl-2 font-medium">Record</th>
                  </tr>
                </thead>
                <tbody>
                  {d.recordable.map(r => (
                    <tr key={r.episodeId} className="border-b border-gray-100 last:border-0">
                      <td className="py-1.5 pr-2">
                        <Link href={profileHref(r.employeeId)} className={cn('text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>{r.name}</Link>
                      </td>
                      <td className="py-1.5 px-2">{r.code ?? '—'}</td>
                      <td className="py-1.5 px-2 tabular-nums">{r.exitDate}</td>
                      <td className="py-1.5 px-2"><AgePill days={r.daysSinceExit} /></td>
                      <td className="py-1.5 px-2">{exitReasonLabel(r.reason)}</td>
                      <td className="py-1.5 px-2">{r.detachment}</td>
                      <td className="py-1.5 pl-2">
                        {/* movementId is non-null for every recordable row by
                            construction (that's what the bucket means). */}
                        {/* Name alone collides (reapplied guards keep their
                            full_name; common names too) — fold code + reason
                            + date in so no two links share an accessible
                            name (WCAG 2.4.4; AwardsWorklist precedent). */}
                        <Link
                          href={`${MOVEMENT_PATH}/${r.movementId}`}
                          aria-label={`Record exit sub-reason for ${r.name}${r.code ? ` (${r.code})` : ''} — ${exitReasonLabel(r.reason)} on ${r.exitDate}`}
                          className={cn('text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
                        >
                          Record sub-reason →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>

      {d.unlinked.length > 0 && (
        <div className="rounded-lg border bg-white p-4">
          <h2 className="text-sm font-semibold text-gray-800">
            No movement on file ({d.unlinked.length.toLocaleString('en-US')})
          </h2>
          <p className="mt-1 text-sm text-gray-500">
            These exits were closed by bulk imports or roster reseeds without a filed movement —
            or their movement was later cancelled/withdrawn — so there is no live movement to
            record a sub-reason against. They are included in the CSV above for
            offline reference; every exit filed through the app going forward lands in the
            recordable list instead.
          </p>
        </div>
      )}
    </div>
  )
}
