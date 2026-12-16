// app/api/cron/doc201-import-reminder/route.ts
//
// Daily staleness check (Vercel cron, 21:15 UTC = 05:15 PHT): if the newest
// COMMITTED 201-list import is older than DOC201_IMPORT_STALE_DAYS (21),
// nudge deployment admins. Re-nudges at most every RENUDGE_DAYS while stale
// so the admin inbox doesn't get a fresh row every single day. Registry kind
// doc201_import.stale (notifyAdmins no-ops if the registry row is disabled —
// that IS the kill-switch, and the run still records ok). Bearer auth,
// admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth; see app/api/cron/onduty-guard-code-digest/route.ts for the
// closest sibling shape.
//
// Fetch → decide → act: this route fetches the newest committed batch
// directly (NOT via lib/doc201/read.ts's getDoc201LastImport, which swallows
// its own read errors and returns null — indistinguishable from "genuinely no
// committed import" — a DB hiccup at the cron tick would otherwise falsely
// notify admins "no import has ever been committed"; here a read failure
// throws so withCronHealth records a failed run instead), then hands the
// result to the pure lib/doc201/import-reminder.ts decision fn, then acts
// (notify + cursor upsert) only on 'nudge'.
//
// Second, independent check riding the same daily tick (spec §8): the
// renewal-queue aging tripwire. The import-staleness branches used to
// early-return; they now COLLECT a result object instead so the aging check
// always runs afterward regardless of which import-staleness branch fired,
// and the two results merge into one returned payload.
//
// Third check on the same tick: per-COLUMN staleness (kind
// doc201_import.column_stale). Four of the nine 201 grid columns are
// optional at source, so a perfectly punctual export can still leave one
// document type frozen — the import-staleness check above cannot see that,
// because from its point of view the import arrived. This one also sets the
// cron-health `degraded` verdict, so the amber badge on /cron-health carries
// the signal even when the re-nudge window is holding the notification back.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { doc201ImportReminder } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import {
  decideDoc201ImportReminder,
  decideDoc201ColumnStaleness,
  formatColumnStalenessCursor,
} from '@/lib/doc201/import-reminder'
import { computeDoc201Freshness, unrecordedColumns } from '@/lib/doc201/freshness'
import { staleColumnsAlert } from '@/lib/doc201/freshness-labels'
import { decideDoc201RenewalAging, RENEWAL_AGING_THRESHOLD_DAYS } from '@/lib/doc201/renewal'
import { DOC201_IMPORT_STALE_DAYS } from '@/lib/doc201/expiry'
import { todayPHT, phtDateOf } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'doc201_import.stale'
const CURSOR_KEY = 'doc201.import_reminder.last_nudge_date'

const AGING_KIND = 'doc201_renewal.aging'
const AGING_CURSOR_KEY = 'doc201.renewal_aging.last_nudge_date'

const COLUMN_KIND = 'doc201_import.column_stale'
const COLUMN_CURSOR_KEY = 'doc201.column_staleness.last_nudge'
/** Batches to look back over when resolving per-column freshness. Matches
 *  getDoc201Freshness's default — ~6 months at the biweekly cadence, far
 *  enough back to find the last carrier of a long-dropped column. */
const FRESHNESS_LOOKBACK_BATCHES = 12

export const GET = withCronHealth(doc201ImportReminder, async (sb) => {
  const today = todayPHT()

  // ---- import staleness (existing check) ----
  // On imported_at ON PURPOSE (#1763): this nags about the act of importing —
  // "HR hasn't run an import lately" — not about the data's age. The screens
  // headline the export's as-of date (lib/doc201/freshness DataAsOf); an old
  // export imported today is still a recent import here.
  const { data: batch, error } = await sb
    .from('doc201_import_batches')
    .select('imported_at')
    .eq('status', 'committed')
    .not('imported_at', 'is', null)
    .order('imported_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    throw new Error('doc201-import-reminder: last-import read failed: ' + error.message)
  }
  const lastImportedAt: string | null = batch?.imported_at
    ? phtDateOf(batch.imported_at as string)
    : null

  const { data: cur } = await sb
    .from('app_settings').select('value').eq('key', CURSOR_KEY).maybeSingle()
  const lastNudgeDate: string = cur?.value ?? ''

  const decision = decideDoc201ImportReminder({ lastImportedAt, lastNudgeDate, today })

  let importStalenessResult: Record<string, unknown>
  if (decision.kind === 'fresh') {
    importStalenessResult = { stale: false, daysSince: decision.daysSince }
  } else if (decision.kind === 'skip_renudge') {
    // NOT the reserved `skipped: true` (with-cron-health.ts) on purpose — this
    // handler computed fully (fetched + evaluated staleness) and only skipped
    // the final notify/cursor write, so the run should still count toward the
    // normal duration baseline rather than being folded out as a cheap no-op.
    importStalenessResult = {
      stale: true,
      daysSince: decision.daysSince,
      renudgeSkipped: 'renudge_window',
      lastNudge: decision.lastNudgeDate,
    }
  } else {
    const title = '201 list import overdue'
    const body = decision.neverImported
      ? 'No 201-list import has ever been committed. Run one through 201 Files Audit → Import 201 list.'
      : `The newest committed 201-list import is ${decision.daysSince} days old (threshold ${DOC201_IMPORT_STALE_DAYS}). Run the next export through 201 Files Audit → Import 201 list so expiry data stays current.`
    await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'medium',
      title,
      body,
      payload: { daysSince: decision.daysSince, neverImported: decision.neverImported },
    })
    await sb
      .from('app_settings')
      .upsert({ key: CURSOR_KEY, value: today }, { onConflict: 'key' })

    importStalenessResult = { stale: true, nudged: true, daysSince: decision.daysSince }
  }

  // ---- renewal queue aging (spec §8) — always runs, independent of the
  // import-staleness branch above. Same read-throws-on-error posture as the
  // import read (cron readers throw — repo lesson).
  const { data: oldest, count: pendingCount, error: agingReadErr } = await sb
    .from('doc201_renewal_submissions')
    .select('submitted_at', { count: 'exact' })
    .eq('status', 'pending')
    .order('submitted_at', { ascending: true })
    .limit(1)
  if (agingReadErr) {
    throw new Error('doc201-import-reminder: renewal-aging read failed: ' + agingReadErr.message)
  }
  const oldestPendingSubmittedOn: string | null = oldest?.[0]?.submitted_at
    ? phtDateOf(oldest[0].submitted_at as string)
    : null

  const { data: agingCur } = await sb
    .from('app_settings').select('value').eq('key', AGING_CURSOR_KEY).maybeSingle()
  const agingLastNudgeDate: string = agingCur?.value ?? ''

  const agingDecision = decideDoc201RenewalAging({
    oldestPendingSubmittedOn,
    pendingCount: pendingCount ?? 0,
    lastNudgeDate: agingLastNudgeDate,
    today,
  })

  let renewalAging: Record<string, unknown> = { kind: agingDecision.kind }
  if (agingDecision.kind === 'nudge') {
    await notifyAdmins({
      allFailed: 'queue',
      type: AGING_KIND,
      priority: 'medium',
      title: `${agingDecision.pendingCount} 201 renewal${agingDecision.pendingCount === 1 ? '' : 's'} awaiting review`,
      body: `The oldest supervisor-submitted renewal has waited ${agingDecision.oldestDays} days (threshold ${RENEWAL_AGING_THRESHOLD_DAYS}). Review them on 201 Files Audit → Renewals.`,
      payload: { pendingCount: agingDecision.pendingCount, oldestDays: agingDecision.oldestDays },
    })
    await sb
      .from('app_settings')
      .upsert({ key: AGING_CURSOR_KEY, value: today }, { onConflict: 'key' })

    renewalAging = { kind: 'nudge', pendingCount: agingDecision.pendingCount, oldestDays: agingDecision.oldestDays }
  }

  // ---- per-COLUMN staleness — third independent check on the same tick.
  //
  // The first check asks whether a 201 list is arriving at all. This one asks
  // whether the list that IS arriving still carries every column: four of the
  // nine are optional at source, and an export that drops one leaves that
  // document type frozen while the import itself looks perfectly healthy. Past
  // the same 21-day threshold, a frozen column is as stale as no import.
  //
  // Read directly rather than via getDoc201Freshness: that reader swallows its
  // own errors and degrades to the empty state, which here would read as "no
  // column is lagging" — a read failure would silently clear the alarm. Cron
  // readers throw (see the header note on the import read above).
  const { data: freshBatches, error: freshErr } = await sb
    .from('doc201_import_batches')
    .select('imported_at, file_date, stats')
    .eq('status', 'committed')
    .not('imported_at', 'is', null)
    .order('imported_at', { ascending: false })
    .limit(FRESHNESS_LOOKBACK_BATCHES)
  if (freshErr) {
    throw new Error('doc201-import-reminder: freshness read failed: ' + freshErr.message)
  }
  const freshness = computeDoc201Freshness(
    ((freshBatches ?? []) as any[]).map((b) => ({
      importDate: phtDateOf(b.imported_at as string),
      fileDate: (b.file_date as string | null) ?? null,
      absentColumns: (b.stats?.absentOptionalColumns as string[] | undefined) ?? null,
      unrecordedColumns: unrecordedColumns(b.stats),
    })),
  )

  const { data: colCur } = await sb
    .from('app_settings').select('value').eq('key', COLUMN_CURSOR_KEY).maybeSingle()

  const columnDecision = decideDoc201ColumnStaleness({
    freshness,
    importStale: decision.kind !== 'fresh',
    cursor: colCur?.value ?? '',
    today,
  })

  // `nudge` implies a non-empty stale set, so the null branch is unreachable
  // today — guarded rather than asserted so no future change can turn this
  // into a notification with "not imported in -Infinity days" in the title.
  const alert = columnDecision.kind === 'nudge'
    ? staleColumnsAlert(columnDecision.stale, DOC201_IMPORT_STALE_DAYS)
    : null
  if (columnDecision.kind === 'nudge' && alert) {
    await notifyAdmins({
      allFailed: 'queue',
      type: COLUMN_KIND,
      priority: 'high',
      title: alert.title,
      body: alert.body,
      payload: {
        columns: columnDecision.stale.map((t) => ({
          key: t.key, label: t.label, asOf: t.asOf,
          daysSinceCarried: t.daysSinceCarried, droppedFrom: t.droppedFrom,
        })),
        thresholdDays: DOC201_IMPORT_STALE_DAYS,
      },
    })
    await sb
      .from('app_settings')
      .upsert(
        { key: COLUMN_CURSOR_KEY, value: formatColumnStalenessCursor(today, columnDecision.fingerprint) },
        { onConflict: 'key' },
      )
  }

  const columnStaleness: Record<string, unknown> = {
    kind: columnDecision.kind,
    columns: columnDecision.stale.map((t) => `${t.label}:${t.daysSinceCarried}d`),
    neverCarried: columnDecision.neverCarried,
  }

  // A stale column is a STATE, not an event, so the amber cron-health verdict
  // tracks it independently of the re-nudge window: it stays lit for as long
  // as the column is behind, including through the suppressed_import_stale
  // branch (the data is stale either way — only the notify is held back).
  // Never `failing`: the cron did its job, and paging on a data problem the
  // cron cannot fix is how alert fatigue starts.
  const degraded = columnDecision.stale.length > 0
  const degradedDetail = degraded
    ? columnDecision.stale
        .map((t) => `${t.label} last imported ${t.asOf} (${t.daysSinceCarried}d, threshold ${DOC201_IMPORT_STALE_DAYS})`)
        .join('; ')
    : null

  return {
    ...importStalenessResult,
    renewalAging,
    columnStaleness,
    ...(degraded ? { degraded: true, degraded_detail: degradedDetail } : {}),
  }
})
