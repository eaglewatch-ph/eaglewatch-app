import { getGuardCoaching } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import GuardCoachingCard from '@/components/uir-stats/GuardCoachingCard'
import { coachingRange } from '@/lib/ai-grammar/coaching-view'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isNextControlFlowError } from '@/lib/pdf/error-response'

/** Awaited inside <Suspense>: a server-side call, so it never joins the browser's Server Action queue.
 *  Denied and "no data" are the same empty shape and render nothing; only a real error says anything.
 *  <Suspense> does not catch errors and the card is optional polish: a throw here (env, account check)
 *  must not replace the whole history page, so everything but a redirect / not-found is contained. */
export async function GuardCoachingSection({ guardId }: { guardId: string }) {
  const muted = <p className="text-xs text-gray-500">Coaching data couldn&apos;t be loaded.</p>
  try {
    const res = await getGuardCoaching(guardId, coachingRange(getRequestTodayPHT()))
    if (!('ok' in res) || !res.ok) return muted
    return <GuardCoachingCard data={res.data} />
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[uir-history] coaching failed', { error: e })
    return muted
  }
}
