import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import type { ReclassifyDirectionFilter } from './reclassify-pure'

export interface ReclassificationRow {
  id: string
  employee_id: string
  full_name: string | null
  guard_code: string | null
  from_type: string
  to_type: string
  direction: 'promote' | 'demote' | 'lateral'
  detachment_name: string | null
  reason: string | null
  changed_at: string
  changed_by_email: string | null
}

const PAGE_SIZE = 50

export async function loadReclassificationHistory(opts: {
  page?: number
  direction?: ReclassifyDirectionFilter
  from?: string   // 'YYYY-MM-DD'
  to?: string     // 'YYYY-MM-DD'
  q?: string
}): Promise<{ rows: ReclassificationRow[]; total: number; pageSize: number; page: number }> {
  const supabase = await createClient()
  const page = Math.max(1, opts.page ?? 1)
  const fromIdx = (page - 1) * PAGE_SIZE
  const toIdx = fromIdx + PAGE_SIZE - 1

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (supabase as any)
    .from('employee_classification_changes')
    .select('id, employee_id, guard_code, from_type, to_type, direction, reason, changed_at, changed_by, employees!employee_id(full_name), detachments!detachment_id(name)', { count: 'exact' })
    .order('changed_at', { ascending: false })
    .order('id', { ascending: false }) // unique second order: rows sharing a time must not repeat or vanish between pages

  if (opts.direction) query = query.eq('direction', opts.direction)
  // Date range — PHT-day bounds (CLAUDE.md invariant #5: phtDayBoundsUtc).
  if (opts.from) query = query.gte('changed_at', phtDayBoundsUtc(opts.from).gteUtc)
  if (opts.to)   query = query.lte('changed_at', phtDayBoundsUtc(opts.to).lteUtc)

  // Search across person name / guard code / detachment name.
  const search = opts.q?.trim()
  if (search) {
    const like = `%${search}%`
    const [{ data: emps, error: empsError, status: empsStatus }, { data: dets, error: detsError, status: detsStatus }] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('employees').select('id').ilike('full_name', like).limit(100),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments').select('id').ilike('name', like).limit(100),
    ])
    const lookupError = empsError ?? detsError
    // A failed lookup must not look like "no match". Status 0 with no error is a request that got no reply.
    if (lookupError || empsStatus === 0 || detsStatus === 0) throw new Error('Could not read the promotions history', { cause: lookupError })
    const empIds = ((emps ?? []) as { id: string }[]).map((e) => e.id)
    const detIds = ((dets ?? []) as { id: string }[]).map((d) => d.id)
    // Build the .or() over base-table columns. Two gotchas: inside .or() the
    // ilike wildcard is `*` (PostgREST), NOT `%`; and reserved chars ( ) , "
    // break the .or() grammar — so only add the guard_code branch for
    // code-like input (free-text names match via empIds from the .ilike above).
    const ors: string[] = []
    if (/^[A-Za-z0-9 ._-]+$/.test(search)) ors.push(`guard_code.ilike.*${search}*`)
    if (empIds.length) ors.push(`employee_id.in.(${empIds.join(',')})`)
    if (detIds.length) ors.push(`detachment_id.in.(${detIds.join(',')})`)
    query = ors.length
      ? query.or(ors.join(','))
      : query.eq('id', '00000000-0000-0000-0000-000000000000') // no possible match
  }

  const { data, count, error, status } = await query.range(fromIdx, toIdx)
  // A failed read must not look like an empty list. PGRST103 is the page past the end, handled below.
  if ((error && error.code !== 'PGRST103') || status === 0) throw new Error('Could not read the promotions history', { cause: error })

  // A page past the end of the list: an error (PGRST103) with no count, or an empty page when it starts exactly at the end.
  // Show the last page that exists; page 1 is always readable and carries the total.
  if (page > 1 && (error?.code === 'PGRST103' || (!error && data.length === 0))) {
    const first = await loadReclassificationHistory({ ...opts, page: 1 })
    const last = Math.ceil(first.total / PAGE_SIZE)
    return last > 1 ? loadReclassificationHistory({ ...opts, page: last }) : first
  }

  // Resolve changed_by UUIDs → emails via a single profiles query.
  const rawRows = (data ?? []) as any[]
  const changedByIds = Array.from(
    new Set(rawRows.map((r) => r.changed_by).filter((v): v is string => !!v))
  )
  let emailById = new Map<string, string>()
  if (changedByIds.length > 0) {
    const { data: profiles, error: profilesError, status: profilesStatus } = await (supabase as any)
      .from('profiles')
      .select('id, email')
      .in('id', changedByIds)
    // A failed lookup must not look like "nobody on record".
    if (profilesError || profilesStatus === 0) throw new Error('Could not read the promotions history', { cause: profilesError })
    for (const p of (profiles ?? []) as { id: string; email: string | null }[]) {
      if (p.email) emailById.set(p.id, p.email)
    }
  }

  const rows: ReclassificationRow[] = rawRows.map((r) => ({
    id: r.id,
    employee_id: r.employee_id,
    full_name: r.employees?.full_name ?? null,
    guard_code: r.guard_code,
    from_type: r.from_type,
    to_type: r.to_type,
    direction: r.direction,
    detachment_name: r.detachments?.name ?? null,
    reason: r.reason,
    changed_at: r.changed_at,
    changed_by_email: r.changed_by ? (emailById.get(r.changed_by) ?? null) : null,
  }))
  return { rows, total: count ?? 0, pageSize: PAGE_SIZE, page }
}
