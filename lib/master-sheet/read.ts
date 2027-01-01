import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { Contributor, DifferenceKind } from './diff'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any

/** The two places differences are fixed: the Tools page (job specs, status) and the IDOF tab (headcount, the sheet's own arithmetic). */
export const TOOLS_KINDS: DifferenceKind[] = ['spec', 'status']
export const IDOF_KINDS: DifferenceKind[] = ['headcount', 'sheet_arithmetic']

export type OpenDifferenceRow = {
  id: string
  sheet_row_id: string | null
  detachment_id: string | null
  kind: DifferenceKind
  field: string
  sheet_value: string | null
  app_value: string | null
  contributors: Contributor[] | null
  first_seen_at: string
  detachment_name: string | null
}

/** Every open difference of the given kinds (paged, throws on an error), newest first seen last: one loader for every surface. */
export async function loadOpenDifferences(sb: Client, filter: { kinds: DifferenceKind[] }): Promise<OpenDifferenceRow[]> {
  const raw = await fetchAllRows<OpenDifferenceRow & { detachments: { name: string } | null }>(() =>
    sb.from('master_sheet_differences')
      .select('id, sheet_row_id, detachment_id, kind, field, sheet_value, app_value, contributors, first_seen_at, detachments!detachment_id(name)')
      .is('resolved_at', null)
      .in('kind', filter.kinds),
  )
  return raw.map(({ detachments, ...r }) => ({ ...r, detachment_name: detachments?.name ?? null }))
}

/**
 * Exact open counts per destination (head counts, never a loaded list). Throws on a read error. The two counts are separate queries and a
 * publish (one transaction that also marks its check published) could land between them, so they are taken again when the newest published
 * check changed meanwhile; then both counts come from one publication.
 */
export async function countOpenDifferences(sb: Client): Promise<{ tools: number; idof: number }> {
  let counts = { tools: 0, idof: 0 }
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await newestPublishedCheck(sb)
    counts = await countBothDestinations(sb)
    if ((await newestPublishedCheck(sb)) === before) break
  }
  return counts
}

async function newestPublishedCheck(sb: Client): Promise<string | null> {
  const { data, error } = await sb.from('master_sheet_runs').select('id').eq('kind', 'check').not('published_at', 'is', null).order('run_seq', { ascending: false }).limit(1)
  if (error) throw new Error('Could not load the sheet checks')
  return data?.[0]?.id ?? null
}

async function countBothDestinations(sb: Client): Promise<{ tools: number; idof: number }> {
  const count = async (kinds: DifferenceKind[]) => {
    const { count: n, error } = await sb.from('master_sheet_differences').select('id', { count: 'exact', head: true }).is('resolved_at', null).in('kind', kinds)
    if (error) throw new Error('Could not count the sheet differences')
    return n ?? 0
  }
  return { tools: await count(TOOLS_KINDS), idof: await count(IDOF_KINDS) }
}

export type CheckRun = { id: string; started_at: string; check_outcome: 'running' | 'ok' | 'failed' | null; published_at: string | null; error: string | null; error_kind: string | null }

/** The newest check and the newest one that published ("Last successful check"). */
export async function loadLastChecks(sb: Client): Promise<{ latest: CheckRun | null; lastOk: CheckRun | null }> {
  const cols = 'id, started_at, check_outcome, published_at, error, error_kind'
  const { data: a, error: e1 } = await sb.from('master_sheet_runs').select(cols).eq('kind', 'check').order('run_seq', { ascending: false }).limit(1)
  const { data: b, error: e2 } = await sb.from('master_sheet_runs').select(cols).eq('kind', 'check').eq('check_outcome', 'ok').order('run_seq', { ascending: false }).limit(1)
  if (e1 || e2) throw new Error('Could not load the sheet checks')
  return { latest: (a?.[0] ?? null) as CheckRun | null, lastOk: (b?.[0] ?? null) as CheckRun | null }
}

/** Open job-spec differences of ONE detachment (the note on its Client requirements tab). A viewer without Clients access gets 0 (RLS). */
export async function countOpenSpecDifferences(sb: Client, detachmentId: string): Promise<number> {
  const { count, error } = await sb.from('master_sheet_differences').select('id', { count: 'exact', head: true }).eq('detachment_id', detachmentId).eq('kind', 'spec').is('resolved_at', null)
  if (error) throw new Error('Could not count the sheet differences')
  return count ?? 0
}
