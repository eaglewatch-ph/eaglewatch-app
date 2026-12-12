// Which `gh` failures are GitHub (or the network) hiccuping rather than GitHub
// ANSWERING — the merge gate retries the first kind and never the second.
//
// A 502 or a TLS timeout says nothing about the PR. A 404, a 422, "not
// mergeable", a merge conflict or a red check is GitHub's answer; asking again
// cannot change it and would only delay (or, for a mutation, repeat) the
// refusal. The list below is deliberately explicit and short: an unrecognised
// failure is NOT transient and stops the gate exactly as it did before.

/** Waits before retry 1, 2, 3 — so a call is attempted at most 1 + 3 = 4 times. */
export const TRANSIENT_BACKOFF_MS = [2_000, 5_000, 10_000]

/**
 * Waits before retry 1, 2, 3 when GitHub says we are RATE LIMITED. Much longer
 * than TRANSIENT_BACKOFF_MS: a secondary rate limit clears in minutes, and every
 * Claude session shares one account's budget, so asking again in 2 s only
 * deepens it. (The rate limit is a 403/429 — a 4xx — which is why it needs its
 * own check, isRateLimitedGhFailure.)
 */
export const RATE_LIMIT_BACKOFF_MS = [60_000, 120_000, 240_000]

// GitHub saying "slow down" — NOT a verdict on the PR, so unlike every other
// 4xx it is worth asking again after a wait. isRateLimitedGhFailure() is its
// own test, separate from isTransientGhFailure() (which still treats every 4xx,
// a rate-limited 403 included, as final): the gate asks it first and waits on
// the longer schedule. It carries its own guard so only a 403, a 429 or an
// unstatused failure can qualify — a 422 whose body merely mentions a rate
// limit is still GitHub's answer.
const RATE_LIMITED = [
  /secondary rate limit/i,
  /API rate limit (already )?exceeded/i,
  /\bHTTP 429\b/i,
  /abuse detection/i,
  /\brate limit\b/i,
]

// GitHub's own refusals and anything auth-shaped. Checked FIRST: a 4xx whose
// body happens to say "timeout" is still a 4xx.
const NEVER_RETRY = [
  /\bHTTP 4\d\d\b/i,
  /not mergeable/i,
  /merge conflict/i,
  /\bconflicting\b/i,
  /bad credentials/i,
  /gh auth login/i,
  /authentication/i,
  /not logged in/i,
  /required status check/i,
  /head branch was modified/i,
  /validation failed/i,
]

const TRANSIENT = [
  /\bHTTP 50[0234]\b/i,
  /\bbad gateway\b/i,
  /\bservice unavailable\b/i,
  /\bgateway time-?out\b/i,
  /\bTLS handshake timeout\b/i,
  /\bi\/o timeout\b/i,
  /\btimed? ?out\b/i,
  /\btimeout\b/i,
  /\bETIMEDOUT\b/,
  /\bECONNRESET\b/,
  /\bECONNREFUSED\b/,
  /\bENOTFOUND\b/,
  /\bEAI_AGAIN\b/,
  /\bEPIPE\b/,
  /\bconnection reset\b/i,
  /\bsocket hang up\b/i,
  /\bunexpected EOF\b/i,
  /Something went wrong while executing your query/i,
]

/**
 * @param {{ ok: boolean, code?: number, out?: string, err?: string, message?: string }} res a GhResult
 * @returns {boolean} true only for a failed call whose text names a transient fault
 */
export function isTransientGhFailure(res) {
  if (res.ok) return false
  // stderr first; the Node spawn message only when gh printed nothing (a spawn
  // timeout / ETIMEDOUT never reaches stderr).
  const text = (res.err || res.message || '').trim()
  if (!text) return false
  if (NEVER_RETRY.some((re) => re.test(text))) return false
  return TRANSIENT.some((re) => re.test(text))
}

/**
 * @param {{ ok: boolean, code?: number, out?: string, err?: string, message?: string }} res a GhResult
 * @returns {boolean} true only for a failed call whose text says GitHub rate limited us
 */
export function isRateLimitedGhFailure(res) {
  if (res.ok) return false
  const text = (res.err || res.message || '').trim()
  if (!text) return false
  const status = /\bHTTP (4\d\d)\b/i.exec(text)
  if (status && status[1] !== '403' && status[1] !== '429') return false
  return RATE_LIMITED.some((re) => re.test(text))
}
