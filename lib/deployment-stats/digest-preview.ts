// lib/deployment-stats/digest-preview.ts
//
// "Preview next Monday's email" on the Past digests page: the digest the next Monday run WOULD build, from today's numbers. Read-only,
// never frozen, never sent: it only SELECTs (the stored previous week, for the restatement section) and builds in memory.
//
// It reads through the REQUEST's cookie client (admin tier can read the statistics tables, mig A); the caller authorizes the scope first
// (`resolvePreviewScope`). The stored previous-week row is optional: the table may not exist yet (P13), then there is simply no
// restatement section. Days after today are awaiting import, so the digest itself says "provisional" and prints no zero for them.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { buildStatHeadlines } from './headlines'
import { loadKpiAppFill } from './kpi-fill-load'
import { KPI_SHEET_ROWS } from './kpi-sheet-data'
import { buildKpiTable } from './kpi-table'
import { loadImportState, loadStats } from './load'
import { MISSING_TABLE_CODES, hasCode } from './schema-errors'
import { buildWeeklyDigest, digestWeek, type DigestFigure, type DigestScope, type DigestWeek, type WeeklyDigest } from './weekly-digest'

// The Supabase boundary is untyped while the generated DB types lag the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = SupabaseClient<any, any, any>

/** The Monday AFTER `today` (PHT): on a Monday itself, a week on (today's email is already out). */
export function nextDigestMonday(today: string): string {
  const ahead = (1 - dayOfWeekPHT(today) + 7) % 7
  return addDaysPHT(today, ahead === 0 ? 7 : ahead)
}

export type DigestPreview = { digest: WeeklyDigest; week: DigestWeek; sendMonday: string }

export async function buildDigestPreview(input: { sb: Sb; scope: DigestScope; today: string; appUrl: string }): Promise<DigestPreview> {
  const { sb, scope, today, appUrl } = input
  const sendMonday = nextDigestMonday(today)
  const week = digestWeek(sendMonday)
  if (!week) throw new Error('next digest Monday is not a Monday') // unreachable: nextDigestMonday returns a Monday

  const [rows, importState, fill, emailedPrev] = await Promise.all([
    loadStats({ from: week.prev2Start, to: week.weekEnd }, sb),
    loadImportState(week.prev2Start, week.weekEnd, sb),
    loadKpiAppFill(sb, today),
    readEmailedPrev(sb, week.prevStart, scope),
  ])

  const thisWeek = buildStatHeadlines(rows, { from: week.weekStart, to: week.weekEnd, prevFrom: week.prevStart, prevTo: week.prevEnd }, importState)
  const prevWeek = buildStatHeadlines(
    rows, { from: week.prevStart, to: week.prevEnd, prevFrom: week.prev2Start, prevTo: addDaysPHT(week.prevStart, -1) }, importState,
  )
  const kpiTable = buildKpiTable(KPI_SHEET_ROWS, fill, { throughYear: Number(week.weekEnd.slice(0, 4)) })
  const digest = buildWeeklyDigest({ week, scope, thisWeek, prevWeek, importState, kpiTable, emailedPrev, appUrl })
  return { digest, week, sendMonday }
}

/** What the previous week's email of this scope printed, if that stored row is readable: null otherwise (missing table, no row, error). */
async function readEmailedPrev(sb: Sb, prevStart: string, scope: DigestScope): Promise<DigestFigure[] | null> {
  const { data, error } = await sb.from('deployment_stat_digest_weeks').select('figures').eq('week_start', prevStart).eq('scope', scope).maybeSingle()
  if (error) {
    if (!hasCode(error, MISSING_TABLE_CODES)) console.error('[stats-digest] preview restatement read failed')
    return null
  }
  const figures = (data as { figures?: { this?: unknown } | null } | null)?.figures
  return Array.isArray(figures?.this) ? (figures.this as DigestFigure[]) : null
}
