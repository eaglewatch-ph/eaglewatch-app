// lib/doc201/digest-claims.ts
// The once-per-window claim of the two weekly doc201 digests (the HR overdue-promises digest, kind 'overdue_digest', and the HR licence-change
// notice, kind 'license_offscreen_digest'), through the doc201_digest_claim_* RPCs (migration 20261120100000). A claim has a lifecycle:
//   take      -> claimed (the caller now owns the send), already_sent (the window was delivered) or in_progress (another run holds an
//                undelivered claim younger than the stale window and is probably mid-send).
//   delivered -> the send went out; the row is stamped and can never be taken or released again.
//   release   -> the send failed (or found the kind disabled): the row is deleted so the next run sends.
// A claim whose owner died between take and delivered (a killed function, or a failed release during the same outage that failed the send)
// is RECLAIMED by the next take after DOC201_DIGEST_CLAIM_STALE_SECONDS, with a new token: the abandoned owner's token is dead. Constant error
// text only (h14); the callers log.

/** An undelivered claim older than this is treated as abandoned. Longer than the 300 s maxDuration of both cron routes, so a live run is
 *  never reclaimed out from under itself; a manual re-run inside the window answers in_progress and sends nothing. */
export const DOC201_DIGEST_CLAIM_STALE_SECONDS = 900

export type DigestClaim = { status: 'claimed'; token: string } | { status: 'already_sent' } | { status: 'in_progress' }

/** Takes the claim of (kind, window). THROWS on an RPC error or an answer it does not know (callers turn that into "send nothing"). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function takeDigestClaim(sb: any, kind: string, window: string): Promise<DigestClaim> {
  const { data, error } = await sb.rpc('doc201_digest_claim_take', {
    p_kind: kind, p_window_key: window, p_stale_after_seconds: DOC201_DIGEST_CLAIM_STALE_SECONDS,
  })
  if (error) throw new Error('doc201_digest_claim_take failed')
  const j = (data ?? {}) as { status?: string; claim_token?: string }
  if (j.status === 'claimed' && j.claim_token) return { status: 'claimed', token: j.claim_token }
  if (j.status === 'already_sent') return { status: 'already_sent' }
  if (j.status === 'in_progress') return { status: 'in_progress' }
  throw new Error('doc201_digest_claim_take returned an unknown answer')
}

/** Stamps the claim delivered. Returns false when the token no longer owns an undelivered row (the claim was reclaimed). THROWS on an RPC error. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function markDigestDelivered(sb: any, kind: string, window: string, token: string): Promise<boolean> {
  const { data, error } = await sb.rpc('doc201_digest_claim_delivered', { p_kind: kind, p_window_key: window, p_token: token })
  if (error) throw new Error('doc201_digest_claim_delivered failed')
  return data === true
}

/** Gives an undelivered claim back (token-fenced; a delivered claim is never deleted). Returns whether a row was released. THROWS on an RPC error. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function releaseDigestClaim(sb: any, kind: string, window: string, token: string): Promise<boolean> {
  const { data, error } = await sb.rpc('doc201_digest_claim_release', { p_kind: kind, p_window_key: window, p_token: token })
  if (error) throw new Error('doc201_digest_claim_release failed')
  return data === true
}
