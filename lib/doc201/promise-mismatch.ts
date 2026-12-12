// lib/doc201/promise-mismatch.ts
// Server-only: the context of promises a confirmation flagged version_check = 'mismatch' (R8-2) -- when the renewal they came from was
// submitted and which expiry the paper stands for (HR-corrected, else proposed) -- for the Keep / Cancel prompt. Pass a client that may
// read the ledger and the submissions (the caller's own session client for HR pages, or the service role AFTER an HR gate).
import 'server-only'

export type MismatchContext = { ledgerId: number; submittedAt: string | null; promisedExpiry: string | null }

export async function loadMismatchContext(supabase: any, ledgerIds: number[]): Promise<Map<number, MismatchContext>> {
  const out = new Map<number, MismatchContext>()
  const ids = [...new Set(ledgerIds)].filter((n) => Number.isSafeInteger(n))
  if (ids.length === 0) return out
  const rd = async (q: PromiseLike<{ data: any; error: any }>) => { const { data, error } = await q; if (error) throw error; return (data ?? []) as any[] }

  const flagged = await rd(supabase.from('doc201_hard_copy_receipts').select('id, promise_id, carried_from_id').in('id', ids))
  const fromIds = flagged.map((r) => r.carried_from_id).filter((x) => x != null)
  const sources = fromIds.length ? await rd(supabase.from('doc201_hard_copy_receipts').select('id, for_submission_id').in('id', fromIds)) : []
  const subByRow = new Map<number, string>(sources.filter((s) => s.for_submission_id).map((s) => [Number(s.id), s.for_submission_id]))
  const promiseIds = flagged.map((r) => r.promise_id).filter(Boolean)
  const SEL = 'id, submitted_at, proposed_expiry, approved_expiry, hard_copy_promise_id'
  const subIds = [...new Set(subByRow.values())]
  const [byId, byPromise] = await Promise.all([
    subIds.length ? rd(supabase.from('doc201_renewal_submissions').select(SEL).in('id', subIds)) : [],
    promiseIds.length ? rd(supabase.from('doc201_renewal_submissions').select(SEL).in('hard_copy_promise_id', promiseIds)) : [],
  ])
  const subs = new Map<string, any>([...byId, ...byPromise].map((s) => [s.id, s]))
  const subByPromise = new Map<string, any>(byPromise.map((s) => [s.hard_copy_promise_id, s]))
  for (const r of flagged) {
    const sub = (r.carried_from_id != null ? subs.get(subByRow.get(Number(r.carried_from_id)) ?? '') : undefined) ?? subByPromise.get(r.promise_id)
    out.set(Number(r.id), { ledgerId: Number(r.id), submittedAt: sub?.submitted_at ?? null, promisedExpiry: sub ? (sub.approved_expiry ?? sub.proposed_expiry ?? null) : null })
  }
  return out
}
