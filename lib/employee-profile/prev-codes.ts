export type PrevCode = { code: string; endDate: string | null }

type HistoryRow = { guard_code: string | null; end_date: string | null }

export function resolvePrevCodeEndDates(
  prevCodes: string[] | null | undefined,
  history: HistoryRow[] | null | undefined,
): PrevCode[] {
  if (!prevCodes || prevCodes.length === 0) return []
  const endByCode = new Map<string, string | null>()
  for (const row of history ?? []) {
    if (row.guard_code && !endByCode.has(row.guard_code)) {
      endByCode.set(row.guard_code, row.end_date ?? null)
    }
  }
  const seen = new Set<string>()
  const out: PrevCode[] = []
  for (const code of prevCodes) {
    if (!code || seen.has(code)) continue
    seen.add(code)
    out.push({ code, endDate: endByCode.get(code) ?? null })
  }
  return out
}
