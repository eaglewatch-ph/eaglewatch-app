// Pure helpers for the daily on-duty-missing-guard-code digest cron. No DB / no
// server deps so the cron route and unit tests can both call them.
//
// Unlike the weekly drift digest (which fires on ANY change to its set), this
// fires ONLY when a NEW guard enters the blank-code set — a guard leaving the
// set because their code was filled in must never re-nudge. The persisted
// cursor is therefore the full sorted id set (the fingerprint), so the next run
// can diff the current set against it and surface only the newly-appeared ids.

export type DigestGuard = { id: string; full_name: string | null }

/** Order-independent fingerprint of the current blank-code set: sorted, unique
 *  employee ids joined by ','. Doubles as the persisted cursor value we diff
 *  against next run. */
export function guardCodeFingerprint(guards: DigestGuard[]): string {
  return [...new Set(guards.map((g) => g.id))].sort().join(',')
}

export interface GuardCodeDigestDecision {
  fire: boolean
  fingerprint: string
  addedIds: string[]
  count: number
}

/** Fire only when the set GAINED at least one guard since last run. Parses the
 *  prior cursor (a fingerprint = sorted id list) back into a set and returns the
 *  ids present now but not before. A guard whose code was filled in drops out of
 *  the set silently (no nudge). */
export function decideGuardCodeDigest(guards: DigestGuard[], lastFingerprint: string): GuardCodeDigestDecision {
  const prev = new Set(lastFingerprint.split(',').filter(Boolean))
  const currentIds = [...new Set(guards.map((g) => g.id))]
  const addedIds = currentIds.filter((id) => !prev.has(id))
  return {
    fire: addedIds.length > 0,
    fingerprint: guardCodeFingerprint(guards),
    addedIds,
    count: guards.length,
  }
}

/** Notification title + body. Names up to 5 of the NEWLY-appeared guards; the
 *  deep link is supplied by the notification href, not inline text. */
export function buildGuardCodeDigestMessage(
  guards: DigestGuard[],
  addedIds: string[],
): { title: string; body: string } {
  const total = guards.length
  const added = new Set(addedIds)
  const newNames = guards.filter((g) => added.has(g.id)).map((g) => g.full_name || '(no name)')
  const shown = newNames.slice(0, 5)
  const more = newNames.length - shown.length
  const list = shown.join(', ') + (more > 0 ? `, +${more} more` : '')
  const nNew = addedIds.length
  return {
    title: `On-duty guards without a guard code: ${nNew} new`,
    body: `${nNew} guard${nNew === 1 ? '' : 's'} just showed up on duty with no guard code (${list}). Their sound-offs and manhours won't count until it's filled in. ${total} total flagged. Open the list to fix.`,
  }
}
