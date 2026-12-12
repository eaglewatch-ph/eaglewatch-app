// app/api/cron/dmc-drift-sweep/route.ts
//
// Vercel-Cron (20:20 UTC = 04:20 PHT). Re-checks SIGNED, non-voided DMCs
// against live DTR and writes the drift_* columns the list page badges from.
//
// A DMC re-derives its hours from live DTR on every render, so a chart the
// client already countersigned can quietly stop matching the database. #1001
// made that checkable on demand; this makes it noticed without anyone looking.
//
// Bearer auth, admin-client guard, heartbeat and outcome recording all live in
// withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { dmcDriftSweep } from '@/lib/cron-health/registry'
import { runDmcDriftCheck } from '@/lib/dmc/drift-check'
import {
  summarizeDriftForRow,
  decideDriftDigest,
  buildDriftAlertMessage,
  type DriftOutcome,
} from '@/lib/dmc/drift-summary'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { assertAdminNoticeDelivered, heldWithoutChannel } from '@/lib/notifications/notice-delivered'

/** The drifted-corpus row shape used to build the alert copy. */
type DriftedRow = {
  id: string
  period_code: string
  drift_total_delta: number | string | null
  detachments: { name: string | null } | null
}

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'manhour.dmc_snapshot_drift'
const FP_KEY = 'dmc.drift_sweep.last_fingerprint'
/** Per-run budget. Each document costs a full DTR pass over its period. */
const BATCH = 150

export const GET = withCronHealth(dmcDriftSweep, async (sb) => {
  // Oldest-checked first, never-checked before that. Self-round-robining: at
  // any corpus size every chart is reached within ceil(total / BATCH) nights.
  const { data: docs, error, count } = await sb
    .from('dmc_documents')
    .select('id, period_code, period_end', { count: 'exact' })
    .not('signed_at', 'is', null)
    .is('voided_at', null)
    .order('drift_checked_at', { ascending: true, nullsFirst: true })
    .order('period_end', { ascending: false })
    .limit(BATCH)
  if (error) throw new Error(`Sweep selection failed: ${error.message}`)

  const now = new Date().toISOString()
  let checked = 0
  let failed = 0

  for (const doc of docs ?? []) {
    let outcome: DriftOutcome
    try {
      const res = await runDmcDriftCheck(sb, doc.id)
      outcome =
        res.kind === 'checked'
          ? { kind: 'checked', report: res.check.report }
          : { kind: 'not_verifiable', reason: res.reason }
    } catch (e) {
      // TRANSIENT. summarizeDriftForRow deliberately writes no state and no
      // timestamp, so this row keeps its last good answer and sorts to the
      // front of tomorrow's run.
      outcome = { kind: 'failed', reason: e instanceof Error ? e.message : String(e) }
    }

    // Count AFTER the write, from the write's own outcome. Counting the check
    // first would let one document increment both tallies when the comparison
    // succeeds but persisting it fails — and `checked` would then claim a
    // document was checked when nothing was stored for it.
    const { error: upErr } = await sb
      .from('dmc_documents')
      .update(summarizeDriftForRow(outcome, now))
      .eq('id', doc.id)
    if (upErr || outcome.kind === 'failed') failed++
    else checked++
  }

  // 🚨 Read the drifted set from the WHOLE signed corpus, not from this batch.
  // With a per-run cap the batch is a rotating window, so a batch-derived
  // fingerprint would churn every night and re-alert charts already reported.
  //
  // Paged via fetchAllRows: PostgREST caps every response at 1,000 rows
  // server-side. A truncated read here would drop charts from the fingerprint
  // and silently suppress their alerts — the exact "looks clean because we
  // stopped looking" failure this whole feature exists to prevent.
  const drifted = await fetchAllRows<DriftedRow>(() =>
    sb
      .from('dmc_documents')
      .select('id, period_code, drift_total_delta, detachments(name)')
      .eq('drift_state', 'drifted')
      .not('signed_at', 'is', null)
      .is('voided_at', null),
  )
  const { data: fpRow } = await sb.from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()
  const decision = decideDriftDigest(drifted.map((d) => d.id), lastFp)

  if (decision.fire) {
    const newSet = new Set(decision.newIds)
    const { title, body } = buildDriftAlertMessage(
      drifted
        .filter((d) => newSet.has(d.id))
        .map((d) => ({
          label: `${d.detachments?.name ?? 'Unknown'} ${d.period_code}`,
          // numeric comes back from PostgREST as a STRING — coerce or the copy
          // renders concatenation instead of a signed number.
          delta: d.drift_total_delta == null ? null : Number(d.drift_total_delta),
        })),
    )
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only and claims no cadence slot (nothing to email; emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, decision.newIds)
    const gate = occ.inAppOnly ? ({ send: false, reason: 'held' } as const) : await digestCadenceGate('admin', KIND)
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'high',
      title,
      body,
      payload: { newIds: decision.newIds, driftedCount: drifted.length },
      restrictChannels: occ.restrictChannels ?? (gate.send ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry after the released slot reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${todayPHT()}`,
    })
    // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
    // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
    await occ.record(res)
    await releaseCadenceWhenNoEmail('admin', KIND, gate, res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'dmc_drift_sweep')
    // A held slot is another run's claim, not a delivery: with no channel left for this run, skip without advancing the cursor (#3196).
    if (heldWithoutChannel(res, gate, occ)) return { skipped: true, reason: 'cadence_held' }
  }

  // Advance on every successful sweep, fired or not, so steady state is silent.
  // A throw above skips this, so a failed run never advances the cursor.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  const total = count ?? 0
  const skipped = Math.max(0, total - (docs?.length ?? 0))
  // No silent caps: a truncated sweep must not read as "everything is clean".
  if (skipped > 0) console.log(`[dmc-drift-sweep] capped at ${BATCH}; ${skipped} charts deferred to the next run`)

  return {
    checked,
    failed,
    drifted: drifted.length,
    alerted: decision.fire ? decision.newIds.length : 0,
    skipped,
    ...(failed > 0
      ? { degraded: true, degraded_detail: `${failed} chart(s) failed to check and will retry next run` }
      : {}),
  }
})
