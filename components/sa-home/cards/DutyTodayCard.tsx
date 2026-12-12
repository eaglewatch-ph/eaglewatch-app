import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getSaTodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/sa/soundoff-state'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { PhtTime } from '@/components/datetime/PhtTime'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const BTN = 'block w-full rounded-xl px-4 py-4 text-center text-base font-semibold active:scale-[0.99] transition-transform'
const SA_SOUNDOFF_HREF = '/dashboard/reports/securityassistant/soundoff/new'

function stateSubtitle(state: string): string {
  if (state === 'on_duty') return 'on duty'
  if (state === 'ended') return 'duty ended'
  if (state === 'unavailable') return 'status unknown'
  if (state === 'day_off') return 'day off'
  return 'not sounded off'
}

export default async function DutyTodayCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const state = ctx.sa?.todayState
    ?? (ctx.employeeId
      ? await getSaTodaySoundoffState(supabase, ctx.employeeId)
      : { state: 'not_started' as const, startedAt: null, endedAt: null })

  const subtitle = stateSubtitle(state.state)

  return (
    <CardShell cardKey="sa-duty-today" title="My duty today" subtitle={subtitle} spanCols={2}>
      {state.state === 'unavailable' ? (
        // A failed read is unknown, never "not on duty": say so, and keep the sound-off page one tap away.
        <div className="space-y-2">
          <p className="text-sm text-amber-700 py-1">Couldn&apos;t load your duty status — reload the page.</p>
          <Link href={SA_SOUNDOFF_HREF} className={`${BTN} ${TAP_ALWAYS} bg-slate-100 text-slate-700`}>Open sound-off</Link>
        </div>
      ) : state.state === 'day_off' ? (
        <div className={`${BTN} bg-slate-100 text-slate-600`}>Day off today.</div>
      ) : state.state === 'on_duty' ? (
        <Link href={SA_SOUNDOFF_HREF} className={`${BTN} ${TAP_ALWAYS} bg-rose-600 text-white`}>
          End of Duty
          {state.startedAt && (
            <span className="mt-0.5 block text-xs font-normal text-rose-100">
              On duty since <PhtTime value={state.startedAt} />
            </span>
          )}
        </Link>
      ) : state.state === 'ended' ? (
        <div className={`${BTN} bg-emerald-50 text-emerald-700`}>
          Duty ended for today{state.endedAt ? ` at ${formatPhtTimeIso(state.endedAt)}` : ''}.
        </div>
      ) : (
        <Link href={SA_SOUNDOFF_HREF} className={`${BTN} ${TAP_ALWAYS} bg-blue-600 text-white`}>
          Start of Duty
          <span className="mt-0.5 block text-xs font-normal text-blue-100">Not sounded off today</span>
        </Link>
      )}
    </CardShell>
  )
}
