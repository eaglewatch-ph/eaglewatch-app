// app/dashboard/admin/deployment/awol-notices/addresses/export/route.ts
//
// CSV export of the address-completeness report. Headers exactly match what
// the bulk importer accepts (round-trip: export → edit → import, no renames).
// Mirrors the sibling export routes' gate + shape.

import { NextRequest } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { fetchKeysetRows, sortByColumnNullsLastThenId } from '@/lib/dashboard/fetch-keyset-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { addressTier } from '@/lib/awol/address-complete'
import { needsFollowUp, latestSentNotice, bounceHint, type QueueNotice } from '@/lib/awol/returned-queue'
import { todayPHT } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000
// Cases whose guards' addresses are read together while walking the sorted cases (the address read is service-role and chunked on its own).
const WALK_BLOCK = 1000
// Ceiling on cases read before the walk below keeps the first MAX_ROWS matching guards. The helper has no "no cap" mode; open AWOL cases are far below this, and hitting it fails the export loudly.
const READ_CEILING = 200_000

type ExportRow = {
  guard_code: string
  full_name: string
  address_street: string
  address_barangay: string
  address_city: string
  address_postal_code: string
  detachment: string
  case_state: string
  tier: string
}

// The fields of an open case (and its embeds) this route reads.
type OpenCaseNotice = {
  id: string
  sequence: number
  date_sent: string | null
  delivery_status: string | null
  returned_at: string | null
  returned_resolution: QueueNotice['returnedResolution']
}
type OpenCase = {
  employee_id: string | null
  confirmed_at: string | null
  current_notice_sequence: number | null
  employees: { full_name?: string | null; guard_code?: string | null } | null
  detachments: { name?: string | null } | null
  awol_notices: OpenCaseNotice[] | null
}

// Raw header keys — MUST stay in sync with lib/awol/address-import.ts aliases.
const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'guard_code',          accessor: (r) => r.guard_code },
  { header: 'full_name',           accessor: (r) => r.full_name },
  { header: 'address_street',      accessor: (r) => r.address_street },
  { header: 'address_barangay',    accessor: (r) => r.address_barangay },
  { header: 'address_city',        accessor: (r) => r.address_city },
  { header: 'address_postal_code', accessor: (r) => r.address_postal_code },
  { header: 'detachment',          accessor: (r) => r.detachment },
  { header: 'case_state',          accessor: (r) => r.case_state },
  { header: 'tier',                accessor: (r) => r.tier },
]

export async function GET(req: NextRequest) {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }

  const tierParam = req.nextUrl.searchParams.get('tier') ?? 'all'
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim().toLowerCase()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = await createClient() as any

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 open cases. last_duty_date is NOT a safe cursor: the
  // AWOL sweep rewrites it on open cases, so a case could repeat or vanish between pages. fetchKeysetRows pages by the immutable id alone (sort: null);
  // EVERY open case is read this way, then sorted in memory into the CSV's order (last duty date ascending, no date last, then id); the cap is applied further down, to exported rows.
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(
      () =>
        supabase
          .from('awol_cases')
          // The mailing address used to ride along in this embed. The employees
          // column grant closes it to every signed-in user, so it is read with the
          // service-role client below and this query stays on the session client,
          // where awol_cases' own RLS still applies.
          .select('id, employee_id, confirmed_at, current_notice_sequence, last_duty_date, employees(full_name, guard_code), detachments!detachment_id(name), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution)')
          .is('closed_at', null),
      { sort: null, maxRows: READ_CEILING },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  // Reading hit the ceiling: the earliest cases may be missing, so fail rather than print a wrong file.
  if (read.truncated) return new Response(`Export failed: more than ${READ_CEILING} open cases`, { status: 500 })
  const sorted = sortByColumnNullsLastThenId(read.rows, 'last_duty_date')

  // Bounced is orthogonal to the completeness tier (spec §9) — computed via
  // the same shared predicates the Addresses tab / page.tsx use, so the
  // Bounced filter chip exports exactly the rows it shows. Every case here is
  // open (`closed_at IS NULL`), so caseClosedAt is null.
  const isBounced = (c: OpenCase): boolean => {
    const qNotices: QueueNotice[] = (c.awol_notices ?? []).map((x) => ({
      id: x.id,
      sequence: x.sequence,
      dateSent: x.date_sent,
      deliveryStatus: x.delivery_status,
      returnedResolution: x.returned_resolution ?? null,
      returnedAt: x.returned_at ?? null,
    }))
    const latest = latestSentNotice(qNotices)
    return bounceHint({
      needsFollowUp: needsFollowUp(qNotices, null) !== null,
      resolution: latest?.returnedResolution ?? null,
      noticeId: latest?.id ?? null,
      returnedAt: latest?.returnedAt ?? null,
      returnedReason: null,
    }) !== null
  }
  const matchesQ = (c: OpenCase): boolean => {
    if (!q) return true
    return String(c.employees?.full_name ?? '').toLowerCase().includes(q) || String(c.employees?.guard_code ?? '').toLowerCase().includes(q)
  }

  // Walk the cases in order, apply the guard dedup and the tier / Bounced / q filters, and stop at MAX_ROWS exported rows: the cap counts rows in the file,
  // not open cases, so a matching guard late in the order is never cut by cases that did not match. A (MAX_ROWS + 1)th match marks the file truncated.
  // The tier filter needs the address, so it is read per block of the walk (guards of this block not seen yet), not for every guard up front.
  const seen = new Set<string>()
  const rows: ExportRow[] = []
  let truncated = false
  walk: for (let start = 0; start < sorted.length; start += WALK_BLOCK) {
    const block = sorted.slice(start, start + WALK_BLOCK) as unknown as OpenCase[]
    // Guards of this block not seen yet, first case per guard. Under tier=all / bounced the address does not decide who is exported (the notices and the name
    // do), so only guards that already match are read, and no more than the remaining capacity: the (MAX_ROWS + 1)th match is enough to mark the file
    // truncated and never needs its address.
    const wanted: string[] = []
    const queued = new Set<string>()
    for (const c of block) {
      if (!c.employee_id || seen.has(c.employee_id) || queued.has(c.employee_id)) continue
      queued.add(c.employee_id)
      if ((tierParam === 'all' || tierParam === 'bounced') && ((tierParam === 'bounced' && !isBounced(c)) || !matchesQ(c))) continue
      wanted.push(c.employee_id as string)
    }
    const piiByGuard = await loadEmployeePii(
      tierParam === 'all' || tierParam === 'bounced' ? wanted.slice(0, MAX_ROWS - rows.length) : wanted,
      ['address_street', 'address_barangay', 'address_city', 'address_postal_code'],
      "getAdminAccess() + canViewSection('deployment') at the top of this route",
    )
    for (const c of block) {
      if (!c.employee_id || seen.has(c.employee_id)) continue
      seen.add(c.employee_id)
      // Merge the service-role address back onto the embedded roster fields so
      // every reader below is unchanged.
      const e = { ...(c.employees ?? {}), ...(piiByGuard.get(c.employee_id) ?? {}) }
      const tier = addressTier({
        address_street: e.address_street ?? null,
        address_barangay: e.address_barangay ?? null,
        address_city: e.address_city ?? null,
        address_postal_code: e.address_postal_code ?? null,
      })
      if (tierParam === 'bounced') {
        if (!isBounced(c)) continue
      } else if (tierParam !== 'all' && tier !== tierParam) {
        continue
      }
      const name = (e.full_name ?? '') as string
      const code = (e.guard_code ?? '') as string
      if (!matchesQ(c)) continue
      if (rows.length === MAX_ROWS) {
        truncated = true
        break walk
      }
      rows.push({
        guard_code: code,
        full_name: name,
        address_street: e.address_street ?? '',
        address_barangay: e.address_barangay ?? '',
        address_city: e.address_city ?? '',
        address_postal_code: e.address_postal_code ?? '',
        detachment: c.detachments?.name ?? '',
        case_state: c.confirmed_at ? `active_seq_${c.current_notice_sequence ?? 0}` : 'review',
        tier,
      })
    }
  }

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — this file holds the first ${MAX_ROWS} matching guards by last duty date; the later matching guards are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`awol-address-report-${today}.csv`, notice + csv)
}
