// components/reports/ai-grammar/grammar-fetch.ts
//
// The two AI-grammar reads that can be SLOW, fetched from route handlers
// instead of Server Actions (3a Codex C1). Next runs every Server Action
// through ONE client router queue, so a review that waits on a paid model call
// (up to ~50 s) would hold up the reviewer's Send / Save / Resolve clicks on the
// same page; a plain `fetch` does not join that queue. Any network error, a
// non-2xx status, a redirect (signed out -> login page) or an unparseable body
// REJECTS — callers treat that exactly like a rejected action call.
import type { GrammarReviewView } from '@/lib/ai-grammar/review'
import type { getGrammarPendingCounts, getUirGuardCorrectionRates, getCiSaCorrectionRates, DateRange } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

export type PendingCountsReply = Awaited<ReturnType<typeof getGrammarPendingCounts>>
export type RatesReply = Awaited<ReturnType<typeof getUirGuardCorrectionRates>>
export type CiRatesReply = Awaited<ReturnType<typeof getCiSaCorrectionRates>>

async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  })
  if (!res.ok || res.redirected) throw new Error(`AI grammar request failed (${res.status})`)
  return res.json()
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export async function fetchGrammarReview(kind: string, id: string): Promise<GrammarReviewView> {
  const v = await postJson('/api/ai-grammar/review', { kind, id })
  if (!isObject(v) || typeof v.status !== 'string') throw new Error('Unexpected AI grammar reply')
  return v as GrammarReviewView
}

export async function fetchGrammarPendingCounts(kind: string, ids: string[], signal?: AbortSignal): Promise<PendingCountsReply> {
  const v = await postJson('/api/ai-grammar/pending-counts', { kind, ids }, signal)
  if (!isObject(v) || (v.ok !== true && typeof v.error !== 'string')) throw new Error('Unexpected AI grammar reply')
  return v as PendingCountsReply
}

export async function fetchUirGuardRates(range: DateRange, signal?: AbortSignal): Promise<RatesReply> {
  const v = await postJson('/api/ai-grammar/uir-rates', range, signal)
  if (!isObject(v) || (v.ok !== true && typeof v.error !== 'string')) throw new Error('Unexpected AI grammar reply')
  return v as RatesReply
}

export async function fetchCiSaRates(range: DateRange, signal?: AbortSignal): Promise<CiRatesReply> {
  const v = await postJson('/api/ai-grammar/ci-rates', range, signal)
  if (!isObject(v) || (v.ok !== true && typeof v.error !== 'string')) throw new Error('Unexpected AI grammar reply')
  return v as CiRatesReply
}
