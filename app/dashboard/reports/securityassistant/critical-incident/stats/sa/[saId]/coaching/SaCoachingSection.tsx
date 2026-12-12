import { getSaCoaching } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import GuardCoachingCard from '@/components/uir-stats/GuardCoachingCard'
import { coachingRange } from '@/lib/ai-grammar/coaching-view'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isNextControlFlowError } from '@/lib/pdf/error-response'

/** Awaited inside <Suspense>: a server-side call, so it never joins the browser's Server Action queue.
 *  Denied and "no data" are the same empty shape and render nothing; only a real error says anything.
 *  <Suspense> does not catch errors and the card is optional polish: a throw here (env, account check)
 *  must not replace the whole page, so everything but a redirect / not-found is contained.
 *  Twin of the UIR GuardCoachingSection. */
export async function SaCoachingSection({ saId }: { saId: string }) {
  const muted = <p className="text-xs text-gray-500">Coaching data couldn&apos;t be loaded.</p>
  try {
    const res = await getSaCoaching(saId, coachingRange(getRequestTodayPHT()))
    if (!('ok' in res) || !res.ok) return muted
    return <GuardCoachingCard data={res.data} subject="sa" />
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[ci-stats] SA coaching failed', { error: e })
    return muted
  }
}
