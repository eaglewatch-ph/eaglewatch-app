// lib/store-shifts/list-url-state.ts
//
// Pure URL helper for the old Dashboard addresses: the old Stores routes and the forward into Territories.

/** Server `searchParams` object → query string, every key preserved. */
export function searchParamsToQuery(sp: Record<string, string | string[] | undefined>): string {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(sp)) {
    if (v === undefined) continue
    for (const one of Array.isArray(v) ? v : [v]) out.append(k, one)
  }
  return out.toString()
}
