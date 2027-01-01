// app/dashboard/admin/audit-log/dtr-confirmations/export/route.ts
//
// CSV export for the DTR confirmation audit page. Honors the same query
// params as the page (from, to, action). Capped at 5,000 rows. Uses the
// standard server client (not admin client) since any admin can view this.

import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { todayPHT, addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { profileName } from '@/lib/profiles/profile-names'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

type ExportRow = {
  when: string
  action: string
  work_date: string
  guard: string
  detachment: string
  actor: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'When (PHT)',   accessor: (r) => r.when },
  { header: 'Action',       accessor: (r) => r.action },
  { header: 'Work Date',    accessor: (r) => r.work_date },
  { header: 'Guard',        accessor: (r) => r.guard },
  { header: 'Detachment',   accessor: (r) => r.detachment },
  { header: 'Actor',        accessor: (r) => r.actor },
]

export async function GET(req: NextRequest) {
  try {
    await requireAdmin()
  } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    return new Response('Forbidden', { status: 403 })
  }

  const sp     = req.nextUrl.searchParams
  const today  = todayPHT()
  const from   = sp.get('from') ?? addDaysPHT(today, -30)
  const to     = sp.get('to')   ?? today
  const action = sp.get('action') ?? ''

  const supabase = await createClient()

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS + 1) silently stopped at 1,000 events and the truncation note below could
  // never fire. fetchKeysetRows pages the (audited_at desc, id desc) order by keyset.
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any)
      .from('dtr_confirmation_audit')
      .select(`
        id, work_date, action, audited_at, actor_id, detachment_id,
        guard:employees!guard_id(full_name, guard_code)
      `)
      .gte('audited_at', phtDayBoundsUtc(from).gteUtc)
      .lte('audited_at', phtDayBoundsUtc(to).lteUtc)
      if (action === 'confirmed' || action === 'unconfirmed') q = q.eq('action', action)
      return q
    }, { sort: { column: 'audited_at', ascending: false }, maxRows: MAX_ROWS })
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }

  type RawRow = {
    id: string
    work_date: string
    action: string
    audited_at: string
    actor_id: string | null
    detachment_id: string | null
    guard: { full_name?: string; guard_code?: string } | null
  }
  const { rows: readRows, truncated } = read
  const pageRows = readRows as RawRow[]

  const actorIds = Array.from(new Set(pageRows.map((r) => r.actor_id).filter((v): v is string => !!v)))
  const detIds   = Array.from(new Set(pageRows.map((r) => r.detachment_id).filter((v): v is string => !!v)))

  // Up to 5,000 events can name more actors/detachments than one .in() carries (URL length, the 1,000-row response cap): chunk them, and fail the
  // export rather than print blank names for ids whose lookup was lost.
  const actorById = new Map<string, { full_name: string | null; first_name: string | null; last_name: string | null }>()
  const detNameById = new Map<string, string>()
  try {
    const [actors, dets] = await Promise.all([
      selectInChunksStrict<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(
        actorIds,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('profiles').select('id, full_name, first_name, last_name').in('id', chunk),
      ),
      selectInChunksStrict<{ id: string; name: string | null }>(
        detIds,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('detachments').select('id, name').in('id', chunk),
      ),
    ])
    for (const a of actors) actorById.set(a.id, a)
    for (const d of dets) if (d.name) detNameById.set(d.id, d.name)
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }

  const rows: ExportRow[] = pageRows.map((r) => {
    const act   = r.actor_id ? actorById.get(r.actor_id) : null
    const guard = r.guard ?? null
    return {
      when: formatPhtDateTime(new Date(r.audited_at), 'medium'),
      action:     r.action,
      work_date:  r.work_date,
      guard:      [guard?.guard_code, guard?.full_name].filter(Boolean).join(' · ') || '',
      detachment: r.detachment_id ? detNameById.get(r.detachment_id) ?? '' : '',
      // No actor id column here: an account with no name is told apart by the start of its id.
      actor:      r.actor_id ? profileName(act) ?? `(unnamed account ${r.actor_id.slice(0, 8)})` : '',
    }
  })

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated
    ? `# Export limited to first ${MAX_ROWS} rows — narrow the date range to see older events.\r\n`
    : ''

  return csvResponse('dtr-confirmations-export.csv', notice + csv)
}
