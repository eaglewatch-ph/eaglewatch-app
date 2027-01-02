import 'server-only'

/** One watchdog pass at a time (#576): every pass reads the alert state and later writes it, so two overlapping passes would both send. */
const PASS_CLAIM_KEY = 'cron.health.pass_claim'
/** Longer than the route's maxDuration (a live pass is never taken over), much shorter than the hourly schedule (a killed pass blocks nothing). */
const CLAIM_TTL_MS = 10 * 60_000
/** Clock difference between two instances; a time further ahead than this is not a claim. */
const FUTURE_TOLERANCE_MS = 60_000

/** The value is `<ISO time taken> <random token>`; '' or anything unreadable is free. */
function isHeld(value: string, nowMs: number, ttlMs: number): boolean {
  const ageMs = nowMs - Date.parse(value.split(' ')[0])
  return ageMs < ttlMs && ageMs > -FUTURE_TOLERANCE_MS
}

/** Claim a run in one app_settings row (compare-and-set). Null: another run holds it. Otherwise the release to call when this one ends.
 *  On a database error 'go-on' still returns the release (the caller runs unclaimed); 'throw' gives the error to the caller. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function claimPass(sb: any, key: string, ttlMs: number, onError: 'go-on' | 'throw'): Promise<(() => Promise<void>) | null> {
  const mine = `${new Date().toISOString()} ${crypto.randomUUID()}`
  // Conditional on our own value: it never frees another run's claim, and also covers a claim whose write landed but whose response was lost.
  const release = async (): Promise<void> => {
    try {
      const { error } = await sb.from('app_settings')
        .update({ value: '', updated_at: new Date().toISOString() }).eq('key', key).eq('value', mine).select('key')
      if (error) console.error('[cron/pass-claim] release failed', { switchKey: key, code: error.code ?? 'unknown' })
    } catch (e) {
      console.error('[cron/pass-claim] release failed', { switchKey: key, error: e })
    }
  }
  try {
    const { error: seedErr } = await sb.from('app_settings')
      .upsert({ key, value: '' }, { onConflict: 'key', ignoreDuplicates: true })
    if (seedErr) throw seedErr
    const { data: row, error: readErr } = await sb.from('app_settings').select('value').eq('key', key).maybeSingle()
    if (readErr) throw readErr
    const current = (row?.value as string | undefined) ?? ''
    if (isHeld(current, Date.now(), ttlMs)) return null
    const { data: taken, error: takeErr } = await sb.from('app_settings')
      .update({ value: mine, updated_at: new Date().toISOString() }).eq('key', key).eq('value', current).select('key')
    if (takeErr) throw takeErr
    return (taken ?? []).length > 0 ? release : null
  } catch (e) {
    const code = (e as { code?: string } | null)?.code ?? 'unknown'
    console.error('[cron/pass-claim] claim failed', { switchKey: key, code })
    if (onError === 'go-on') return release
    await release()
    throw new Error(`The run could not be claimed (database code ${code}).`)
  }
}

/** The watchdog's claim. A database error does not stop the pass: a possible duplicate beats a missed alert. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function claimWatchdogPass(sb: any): Promise<(() => Promise<void>) | null> {
  return claimPass(sb, PASS_CLAIM_KEY, CLAIM_TTL_MS, 'go-on')
}
