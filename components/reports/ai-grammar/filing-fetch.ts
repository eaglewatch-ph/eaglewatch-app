// components/reports/ai-grammar/filing-fetch.ts
// The two filing reads, fetched from route handlers instead of Server Actions (3a Codex C1: a Server
// Action joins Next's single client queue and would hold up the form's own submit). Kept apart from
// grammar-fetch.ts on purpose — the check-again PR is editing that module's neighbours. Any network
// error, non-2xx, redirect (signed out -> login page), unparseable body or abort REJECTS the check;
// callers treat that as an AUTO-skip (file without the step).
import type { CheckFilingGrammarInput, CheckFilingGrammarResult } from '@/lib/ai-grammar/filing'
import { isGrammarKind, type GrammarKind } from '@/lib/ai-grammar/kinds'

async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  })
  if (!res.ok || res.redirected) throw new Error(`AI grammar filing request failed (${res.status})`)
  return res.json()
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export async function fetchFilingCheck(input: CheckFilingGrammarInput, signal?: AbortSignal): Promise<CheckFilingGrammarResult> {
  const v = await postJson('/api/ai-grammar/filing', input, signal)
  if (!isObject(v) || typeof v.status !== 'string') throw new Error('Unexpected AI grammar filing reply')
  return v as CheckFilingGrammarResult
}

export const FILING_KINDS_TTL_MS = 30_000
/** A shared kinds request that has not answered by now is aborted and cleared (Codex plan review F5). */
export const FILING_KINDS_FETCH_TIMEOUT_MS = 10_000
let kindsCache: { at: number; kinds: ReadonlySet<GrammarKind> } | null = null
let kindsInflight: Promise<ReadonlySet<GrammarKind>> | null = null
const NONE: ReadonlySet<GrammarKind> = new Set()

export function resetFilingKindsCache(): void {
  kindsCache = null
  kindsInflight = null
}

/** Which kinds are on for me. Never rejects: any failure ⇒ the empty set (no step), and is not cached.
 *  Concurrent callers share one request (StrictMode, ten supervisor sections on one page). */
export function fetchFilingKinds(): Promise<ReadonlySet<GrammarKind>> {
  if (kindsCache && Date.now() - kindsCache.at < FILING_KINDS_TTL_MS) return Promise.resolve(kindsCache.kinds)
  if (kindsInflight) return kindsInflight
  const p = (async (): Promise<ReadonlySet<GrammarKind>> => {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), FILING_KINDS_FETCH_TIMEOUT_MS)
    try {
      const v = await postJson('/api/ai-grammar/filing-kinds', {}, ctl.signal)
      if (!isObject(v) || !Array.isArray(v.kinds)) return NONE
      const kinds: ReadonlySet<GrammarKind> = new Set(v.kinds.filter(isGrammarKind))
      kindsCache = { at: Date.now(), kinds }
      return kinds
    } catch {
      return NONE
    } finally {
      clearTimeout(timer)
      kindsInflight = null
    }
  })()
  kindsInflight = p
  return p
}

/** The asymmetric rule begin() applies BEFORE awaiting a read (final review Imp2). A cached Off answer for `kind` — of ANY
 *  age, for the life of this page — is trusted at once, so a writer whose kind is Off never waits on a round-trip; when it is
 *  past the TTL it is refreshed in the background, and a refresh that flips the kind On takes effect on the next attempt.
 *  Only a cached On (re-read once stale, so a kind switched Off is never checked: "never call while Off") or no answer at all
 *  waits for fetchFilingKinds(). A failed read is never cached, so it never counts as Off here. */
export function cachedFilingKindOff(kind: GrammarKind): boolean {
  if (!kindsCache || kindsCache.kinds.has(kind)) return false
  if (Date.now() - kindsCache.at >= FILING_KINDS_TTL_MS) void fetchFilingKinds()   // never rejects
  return true
}
