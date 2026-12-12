// Pure reducer over per-detachment bulk-generate outcomes. Empty-roster sites
// STILL generate a valid shell, so `skippedEmpty` is a transparency sub-count
// of `generated` (how many had a 0-guard roster), not an exclusion.

export type DdoBulkItemResult =
  | { ok: true; id: string; detachmentId: string; empty: boolean }
  | { ok: false; detachmentId: string; name: string; error: string }

export type DdoBulkSummary = {
  generated: number
  skippedEmpty: number
  failed: { detachmentId: string; name: string; error: string }[]
  ids: string[]
}

export function summarizeDdoBulk(results: DdoBulkItemResult[]): DdoBulkSummary {
  const ok = results.filter(
    (r): r is Extract<DdoBulkItemResult, { ok: true }> => r.ok,
  )
  const failed = results
    .filter((r): r is Extract<DdoBulkItemResult, { ok: false }> => !r.ok)
    .map((r) => ({ detachmentId: r.detachmentId, name: r.name, error: r.error }))
  return {
    generated: ok.length,
    skippedEmpty: ok.filter((r) => r.empty).length,
    failed,
    ids: ok.map((r) => r.id),
  }
}
