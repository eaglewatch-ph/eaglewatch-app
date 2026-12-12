'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { parseClientNumber } from '@/lib/clients/client-identity'

export type ClientSearchResult = {
  id: string
  name: string
  client_number: number | null
}

const DEFAULT_LIMIT = 20

// Company search for the admin Cmd-K palette. Same gate, tokenizer and default cap as
// searchDetachments (lib/detachment-search.ts): each token must match the company name, and an
// all-digit token also matches the legacy Client ID ("053" -> 53). Reads only.
export async function searchClients(
  q: string,
  opts: { limit?: number } = {},
): Promise<ClientSearchResult[]> {
  await requireSaOrAdmin()

  const tokens = tokenizeDetachmentSearch(q)
  if (tokens.length === 0) return []

  const supabase = await createClient()
  const limit = opts.limit ?? DEFAULT_LIMIT

  // Client IDs the digit tokens spell. An out-of-range number (no company can have it) is a name token only.
  const numbers: number[] = []
  const tokenNumber = (t: string): number | null => {
    if (!/^\d+$/.test(t)) return null
    const parsed = parseClientNumber(t)
    return parsed.ok ? parsed.value : null
  }
  for (const t of tokens) {
    const n = tokenNumber(t)
    if (n != null) numbers.push(n)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function build(exactNumbersOnly: boolean): any {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = (supabase as any).from('clients').select('id, name, client_number')
    for (const t of tokens) {
      const n = tokenNumber(t)
      query = n == null
        ? query.ilike('name', `%${t}%`)
        : query.or(`name.ilike.%${t}%,client_number.eq.${n}`)
    }
    if (exactNumbersOnly) query = query.in('client_number', numbers)
    return query.order('name').limit(limit)
  }

  // The exact-number lookup is its own query so a Client ID hit is never pushed past the cap by
  // companies whose names merely contain the digits.
  const [nameRes, exactRes] = await Promise.all([
    build(false),
    numbers.length > 0 ? build(true) : Promise.resolve({ data: [], error: null }),
  ])

  // A failed read is an error, never "no companies": the palette's catch logs it and keeps the people and site hits.
  const error = nameRes.error ?? exactRes.error
  if (error) {
    console.error('[searchClients] read failed', { error })
    throw new Error('Company search failed')
  }

  const seen = new Set<string>()
  const merged: ClientSearchResult[] = []
  for (const r of [...(exactRes.data ?? []), ...(nameRes.data ?? [])]) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    merged.push({ id: r.id, name: r.name ?? '', client_number: r.client_number ?? null })
    if (merged.length >= limit) break
  }
  return merged
}
