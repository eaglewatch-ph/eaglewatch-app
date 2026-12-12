import 'server-only'
import { hasClientAudience } from '@/lib/reports/incident-recipients'
import { ensureCiShareLinkForEmail, type EnsuredShareLink } from '@/lib/critical-incidents/ensure-share-link'

/**
 * The incident-email share-link decision. Client contacts have no app
 * accounts, so the authed report link is a dead end for them: attach a public
 * link whenever any client-side address (TO, standing CC or BCC) is on this
 * email — missing that re-introduces PR #819's dead link. Only when the email
 * can actually go out: a flag-off / no-key / paused environment must not leave
 * a live token behind. Internal-only sends stay authed-link-only.
 */
export async function resolveIncidentShareLink(p: {
  incidentId: string
  userId: string
  allClientEmails: string[]
  to: string[]
  cc: string[]
  bcc: string[]
  deliveryAvailable: () => Promise<boolean>
}): Promise<EnsuredShareLink | null> {
  if (!hasClientAudience(p.allClientEmails, p.to, p.cc, p.bcc)) return null
  if (!(await p.deliveryAvailable())) return null
  return ensureCiShareLinkForEmail(p.incidentId, p.userId)
}

/**
 * Run `fn` at most once per success; every call shares the in-flight/settled
 * promise (one read per bulk request). A rejection is not cached — the next
 * call retries, so one transient failure does not poison the whole batch.
 * Explicit rather than relying on React cache(), which is not proven to
 * memoize inside a Server Action body.
 */
export function onceAsync<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null
  return () => (p ??= fn().catch((e) => { p = null; throw e }))
}
