// components/reports/ai-grammar/uir-pending-tally.ts
//
// Read-only counting of undecided AI suggestions for the UIR nudges (3c, owner decision 5).
// Uses the counts ROUTE (never the review route — that can make a paid model call). A nudge is a
// convenience, so this NEVER throws and is bounded in time: a failed, slow or refused chunk just
// means "not covered", and the caller proceeds (with "at least N" wording when it nudges anyway).
import { PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { NARRATIVE_FIELD_LABELS, type NarrativeField } from '@/lib/reports/narrative-fields'
import { fetchGrammarPendingCounts } from './grammar-fetch'

export const NUDGE_TIMEOUT_MS = 6000
/** = lib/uir/bulk.ts BULK_CAP: a bulk selection is never larger. */
export const NUDGE_MAX_IDS = 200

export type PendingTally = {
  /** Undecided suggestions across the ids the server answered for. */
  suggestions: number
  /** UIRs with at least one. */
  withSuggestions: number
  /** Ids a successful chunk answered for. */
  covered: number
  requested: number
  /** covered === requested: no "at least" needed. */
  complete: boolean
}

export function chunkIds(ids: readonly string[], size: number = PENDING_COUNT_MAX_IDS): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}

export async function tallyUirPending(ids: readonly string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<PendingTally> {
  const all = [...new Set(ids)]
  const asked = all.slice(0, NUDGE_MAX_IDS)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? NUDGE_TIMEOUT_MS)
  // A caller that goes away (the share dialog closing) aborts the same controller the timeout does.
  const onCallerAbort = () => ctl.abort()
  if (opts.signal?.aborted) ctl.abort()
  else opts.signal?.addEventListener('abort', onCallerAbort, { once: true })
  let suggestions = 0
  let withSuggestions = 0
  let covered = 0
  try {
    for (const chunk of chunkIds(asked)) {
      if (ctl.signal.aborted) break
      try {
        const r = await fetchGrammarPendingCounts('uir', chunk, ctl.signal)
        if ('ok' in r && r.ok) {
          covered += chunk.length
          for (const id of chunk) {
            const n = r.data[id] ?? 0
            if (n > 0) { suggestions += n; withSuggestions += 1 }
          }
        }
      } catch { /* this chunk failed or timed out: not covered */ }
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
  }
  return { suggestions, withSuggestions, covered, requested: all.length, complete: covered === all.length }
}

export function rowNudgeText(n: number): string {
  return `${n} AI grammar suggestion${n === 1 ? '' : 's'} on this UIR ${n === 1 ? "hasn't" : "haven't"} been reviewed — continue anyway?`
}

/** The share dialog's heads-up (U9): informational only, sharing is never blocked. */
export function sharePendingText(n: number): string {
  return `${n} AI grammar suggestion${n === 1 ? '' : 's'} on this UIR ${n === 1 ? "hasn't" : "haven't"} been reviewed yet. You can still share the link.`
}

/** The detail-page nudge (U4): names the fields the suggestions are on — "2 AI grammar suggestions on WHAT and Actions Taken
 *  haven't been reviewed — continue anyway?". No fields (or one the label map does not know) ⇒ the unnamed `rowNudgeText`. */
export function nudgeTextWithFields(n: number, fields: readonly NarrativeField[]): string {
  const labels: string[] = []
  for (const f of fields) {
    const label = NARRATIVE_FIELD_LABELS[f]
    if (!label) return rowNudgeText(n)
    if (!labels.includes(label)) labels.push(label)
  }
  if (labels.length === 0) return rowNudgeText(n)
  const named = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
  return `${n} AI grammar suggestion${n === 1 ? '' : 's'} on ${named} ${n === 1 ? "hasn't" : "haven't"} been reviewed — continue anyway?`
}

export function bulkNudgeText(t: PendingTally, selected: number): string {
  const k = t.withSuggestions
  const verb = k === 1 ? 'has' : 'have'
  const base = `${k} of the ${selected} selected UIRs still ${verb} AI suggestions you haven't reviewed`
  return t.complete ? `${base}.` : `At least ${base} (some could not be checked).`
}
