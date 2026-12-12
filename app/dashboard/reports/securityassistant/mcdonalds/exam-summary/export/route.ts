import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { loadClientExamSummary } from '@/lib/client-exams/loader'
import { quarterLabel } from '@/lib/client-exams/periods'
import {
  isExamRowFilter,
  matchesFilter,
  matchesSearch,
  scorePct,
} from '@/lib/client-exams/summary-pure'
import type { ExamGuardRow } from '@/lib/client-exams/types'
import { isAdminRole } from '@/lib/roles'

export const dynamic = 'force-dynamic'

/**
 * CSV in GADC's own sheet layout: supervisor, then the fixed
 * Store / Status / Guard Name block, then the client's exam bank, then the
 * EWI App bank. Re-runs the page's loader and filters so the file always
 * matches what the screen showed.
 */
export async function GET(request: Request) {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles) || roles.includes('supervisor')
  const isSA = roles.includes('sa')
  if (!isAdmin && !isSA) redirect('/dashboard')

  const url = new URL(request.url)
  const supervisorFilter = url.searchParams.get('sa') ?? 'all'
  const statusFilter = url.searchParams.get('status') ?? 'all'
  // Validated, not cast. Now that `?filter=` is URL-backed on the page too, a
  // hand-edited or stale link reaches both surfaces, and they have to agree on
  // what an unknown value means. The page falls back to `all`; so does this.
  const filterParam = url.searchParams.get('filter')
  const rowFilter = isExamRowFilter(filterParam) ? filterParam : 'all'
  const search = url.searchParams.get('q') ?? ''

  // Same scope as the page: the admin tier only is unscoped (row-scoped RLS: a supervisor reads just their own sites).
  const accessibleDetachmentIds = await getSaActionableDetachmentIds(supabase, user.id, isAdminRole(roles))

  const payload = await loadClientExamSummary({
    supabase,
    clientName: 'McDonalds',
    requestedPeriod: url.searchParams.get('period') ?? undefined,
    isAdmin: isAdminRole(roles),
    accessibleDetachmentIds,
    canEdit: false,
  })

  const rows = payload.groups
    .flatMap((g) => g.rows)
    .filter(
      (row) =>
        (supervisorFilter === 'all' || (row.supervisorId ?? '__unassigned__') === supervisorFilter) &&
        (statusFilter === 'all' || row.status === statusFilter) &&
        matchesFilter(row, payload.defs, rowFilter) &&
        matchesSearch(row, search),
    )

  const scoreDefs = payload.defs.filter((d) => d.kind === 'score')

  const columns: CsvColumn<ExamGuardRow>[] = [
    { header: 'Supervisor', accessor: (r) => r.supervisorName },
    { header: 'Store', accessor: (r) => r.storeLabel },
    {
      header: 'Status',
      accessor: (r) =>
        `${r.status === 'reliever' ? 'Fixed Reliever' : 'Regular'}${r.borrowedIn ? ' (borrowed)' : ''}`,
    },
    { header: 'Guard Name', accessor: (r) => r.fullName },
    ...payload.defs.map((def) => ({
      header:
        def.kind === 'score'
          ? `GADC ${def.shortLabel} (/${def.maxScore})`
          : `GADC ${def.shortLabel}`,
      accessor: (r: ExamGuardRow) =>
        def.kind === 'score' ? r.gadc[def.examKey]?.score ?? '' : r.gadc[def.examKey]?.note ?? '',
    })),
    ...payload.defs
      .filter((d) => d.kind === 'score')
      .map((def) => ({
        header: `GADC ${def.shortLabel} %`,
        accessor: (r: ExamGuardRow) => scorePct(r.gadc[def.examKey]?.score ?? null, def.maxScore) ?? '',
      })),
    ...scoreDefs.map((def) => ({
      header: `EWI App ${def.shortLabel}`,
      accessor: (r: ExamGuardRow) => {
        const cell = r.app[def.examKey]
        if (cell?.state === 'taken') return `${cell.correct}/${cell.total}`
        if (cell?.state === 'prior') return 'not taken this qtr'
        if (cell?.state === 'no_account') return 'no app account'
        return 'not taken'
      },
    })),
    ...scoreDefs.map((def) => ({
      header: `EWI App ${def.shortLabel} %`,
      accessor: (r: ExamGuardRow) => {
        const cell = r.app[def.examKey]
        return cell?.state === 'taken' ? cell.scorePct : ''
      },
    })),
    ...scoreDefs.map((def) => ({
      header: `EWI App ${def.shortLabel} date`,
      accessor: (r: ExamGuardRow) => {
        const cell = r.app[def.examKey]
        return cell?.state === 'taken'
          ? new Date(cell.submittedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
          : ''
      },
    })),
    { header: 'Guard Code', accessor: (r) => r.guardCode ?? '' },
    // ── join keys ─────────────────────────────────────────────────────────
    // Appended at the END, never spliced in: this file is GADC's own sheet
    // layout and they paste it into a workbook whose downstream formulas are
    // positional. A new column in the middle silently shifts every one of them.
    //
    // Deliberately snake_case while the sheet's own columns are Title Case —
    // these two are machine join keys, not something a person reads off the
    // printout, and the casing says so.
    //
    // `employee_id` because `guard_code` is NOT stable: a guard who leaves and
    // reapplies is issued a fresh one (CLAUDE.md invariant #16), so a workbook
    // keyed on the code silently splits one person into two.
    { header: 'employee_id', accessor: (r) => r.employeeId },
    // One id per name in the Store column, same order, same ' / ' separator —
    // so a fixed reliever's "Eastwood / Blueridge" lines up positionally with
    // its two ids. The "— unassigned —" placeholder has no detachment, and
    // exports as an empty slot rather than a made-up id.
    { header: 'store_ids', accessor: (r) => r.storeRefs.map((s) => s.id ?? '').join(' / ') },
  ]

  const csv = toCsv(columns, rows)
  // The loader's resolved period, not the raw query param — a request for a
  // closed quarter exports the quarter the page actually showed.
  const filename = `gadc-exam-summary-${quarterLabel(payload.periodKey).replace(/\s+/g, '-').toLowerCase()}.csv`
  return csvResponse(filename, csv)
}
