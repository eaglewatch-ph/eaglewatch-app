import type { SaClientFilter, SaLoaderClient } from '@/lib/dashboard/role-home/types'

/** Which loader-backed clients to call for a given filter + the subject's tiles.
 *  'Other' → [] (no loader). 'all' → the McDo/PS the SA actually has. */
export function resolveLoaderClients(
  filter: SaClientFilter,
  available: Exclude<SaClientFilter, 'all'>[],
): SaLoaderClient[] {
  const loaderable = available.filter(
    (c): c is SaLoaderClient => c === 'McDonalds' || c === 'Planet Sports',
  )
  if (filter === 'all') return loaderable
  if (filter === 'McDonalds' || filter === 'Planet Sports') {
    return loaderable.includes(filter) ? [filter] : []
  }
  return [] // 'Other'
}
