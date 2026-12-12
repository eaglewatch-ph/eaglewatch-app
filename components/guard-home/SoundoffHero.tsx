import Link from 'next/link'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { PhtTime } from '@/components/datetime/PhtTime'
import type { TodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/guard/soundoff-state'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const BTN = 'block w-full rounded-xl px-4 py-4 text-center text-base font-semibold active:scale-[0.99] transition-transform'

export default async function SoundoffHero({ employeeId, state }: { employeeId: string; state: TodaySoundoffState }) {
  let openArrivals = 0
  if (isArrivalSoundoffGloballyEnabled()) {
    try {
      const { rows } = await getArrivalObligations({ guardId: employeeId })
      openArrivals = rows.filter((r) => r.status.state === 'pending' || r.status.state === 'overdue').length
    } catch (e) {
      // The reader throws on a failed read. Keep the home page up (the duty buttons matter more) and still offer the link, with no count:
      // the arrival page itself says whether it could load.
      console.error('[guard-home] arrival read failed', e)
      openArrivals = -1
    }
  }

  return (
    <section className="space-y-2" aria-label="Duty actions">
      {state.state === 'day_off' ? (
        <div className={`${BTN} bg-slate-100 text-slate-600`}>You&rsquo;re on a day off today.</div>
      ) : state.state === 'on_duty' ? (
        <Link href="/dashboard/reports/guard/soundoff/new" className={`${BTN} ${TAP_ALWAYS} bg-rose-600 text-white`}>
          End of Duty
          {state.startedAt && <span className="mt-0.5 block text-xs font-normal text-rose-100">On duty since <PhtTime value={state.startedAt} /></span>}
        </Link>
      ) : state.state === 'ended' ? (
        <div className={`${BTN} bg-emerald-50 text-emerald-700`}>
          Duty ended for today{state.endedAt ? ` at ${formatPhtTimeIso(state.endedAt)}` : ''}.
        </div>
      ) : (
        <Link href="/dashboard/reports/guard/soundoff/new" className={`${BTN} ${TAP_ALWAYS} bg-blue-600 text-white`}>
          Start of Duty
          <span className="mt-0.5 block text-xs font-normal text-blue-100">Not sounded off today</span>
        </Link>
      )}

      {openArrivals !== 0 && (
        <Link href="/dashboard/reports/guard/arrival" className={`${BTN} ${TAP_ALWAYS} bg-amber-500 text-white`}>
          Confirm Arrival{openArrivals > 0 ? ` (${openArrivals})` : ''}
        </Link>
      )}
    </section>
  )
}
