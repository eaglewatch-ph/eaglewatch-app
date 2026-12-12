// Applies a finished workbook import (plan Task 14, spec §5.8 / D4). Runs once at "finish": `matchHandFiled` over every chunk row,
// then each clear one-to-one match goes through the `mcdo_import_apply_match` RPC with the state it was READ in, so a UIR that
// changed, or was sent, between the read and the write is left alone ('stale'). The RPC is one transaction: an unlocked UIR becomes
// `skipped_duplicate` + receipt `duplicate`, an `uncertain` one `sent` + receipt `import_resolved`; the import-row link, the
// chain-group dirty mark (the next engine run re-decides it) and the event land in the same transaction, so a crash never leaves a
// state without its receipt. Responses already in `mcdo_receipts` (we sent them, or an admin confirmed them) count as ours and are
// never matched again; responses linked by an earlier import are skipped. Nothing is sent to McDo from here.
import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLoader, type McdoClient, type McdoLoader } from '../load'
import { matchRatePct, type ImportSummary } from './chunks'
import { matchHandFiled, type McdoCandidate, type MatchRow } from './match'
import type { SendState } from '../types'

/** Unlocked eligible states plus `uncertain`; `sending`, `sent`, `skipped_duplicate` and `not_eligible` are never candidates. */
export const CANDIDATE_STATES: SendState[] = ['received', 'held', 'skipped_repeat', 'awaiting_ai', 'queued', 'failed', 'uncertain']
/** The McDo type a UIR would be sent as: its override, else the active mapping of its colour + type; null when neither resolves. Shared with the loose matcher. */
export function resolveMcdoType(
  facts: { riskCategory: string | null; incidentType: string | null },
  override: string | null,
  mappings: ReadonlyArray<{ active: boolean; ourColour: string; ourType: string; mcdoType: string | null }>,
): string | null {
  const ourType = facts.incidentType?.trim() ?? ''
  const mapped = facts.riskCategory && ourType ? mappings.find((m) => m.active && m.ourColour === facts.riskCategory && m.ourType === ourType) : undefined
  return override ?? mapped?.mcdoType ?? null
}
/** Matches are applied a few at a time: different UIRs never contend for a lock. */
const BATCH = 8

type SendRead = { uir_id: string; state: SendState; input_rev: number; incident_day: string; override_mcdo_type: string | null }
type ImportRowRead = {
  response_id: string
  store_number: string
  date_reported: string | null
  when_date: string | null
  mcdo_type: string | null
  agency: string
}

interface Candidate extends McdoCandidate {
  inputRev: number
}

export async function applyImport(
  importId: string,
  actor: string,
  deps: { client?: McdoClient; loader?: McdoLoader } = {},
): Promise<ImportSummary> {
  const client: McdoClient = deps.client ?? createAdminClient()
  const loader = deps.loader ?? createLoader(client)

  const fail = (what: string, error: unknown): never => {
    throw Object.assign(new Error(`mcdo import read failed: ${what}`), { code: (error as { code?: string } | null)?.code })
  }

  // 1. The workbook rows of this import, the receipts, and the responses an import already linked.
  const rowsRead = await fetchAllRows<ImportRowRead>(
    () =>
      client
        .from('mcdo_form_import_rows')
        .select('response_id, store_number, date_reported, when_date, mcdo_type, agency')
        .eq('import_id', importId),
    1000,
    { tiebreak: 'id' },
  )
  const receipts = await fetchAllRows<{ response_id: string; uir_id: string }>(
    () => client.from('mcdo_receipts').select('response_id, uir_id'),
    1000,
    { tiebreak: 'response_id' },
  )
  const linked = await fetchAllRows<{ response_id: string }>(
    () => client.from('mcdo_form_import_rows').select('response_id').not('linked_uir_id', 'is', null),
    1000,
    { tiebreak: 'id' },
  )
  const knownReceipts = new Set(receipts.map((r) => r.response_id))
  const receiptedUirs = new Set(receipts.map((r) => r.uir_id))
  const alreadyLinked = new Set(linked.map((r) => r.response_id))

  // 2. Candidates: unlocked eligible UIRs and uncertain ones, with the McDo type each would be sent as.
  const sends = await fetchAllRows<SendRead>(
    () =>
      client
        .from('uir_mcdo_sends')
        .select('uir_id, state, input_rev, incident_day, override_mcdo_type')
        .in('state', CANDIDATE_STATES),
    1000,
    { tiebreak: 'uir_id' },
  )
  const open = sends.filter((s) => !receiptedUirs.has(s.uir_id))
  const [facts, mappings] = await Promise.all([loader.uirFacts(open.map((s) => s.uir_id)), loader.mappings()])
  const candidates: Candidate[] = []
  for (const s of open) {
    const f = facts.get(s.uir_id)
    const storeNumber = f?.store?.storeCode
    if (!f || !storeNumber) continue
    const mcdoType = resolveMcdoType(f, s.override_mcdo_type, mappings)
    if (!mcdoType) continue
    candidates.push({ uirId: s.uir_id, storeNumber, incidentDay: s.incident_day, mcdoType, state: s.state, inputRev: s.input_rev })
  }
  const byUir = new Map(candidates.map((c) => [c.uirId, c]))

  // 3. Match once over every row.
  const matchRows: MatchRow[] = rowsRead.map((r) => ({
    responseId: r.response_id,
    storeNumber: r.store_number,
    dateReported: r.date_reported,
    whenDate: r.when_date,
    mcdoType: r.mcdo_type,
    agency: r.agency,
  }))
  const result = matchHandFiled(matchRows, candidates, knownReceipts, alreadyLinked)

  // 4. Apply each match; the expected state is the one read above.
  let skippedAsDuplicate = 0
  let resolvedUncertain = 0
  let stale = 0
  let failed = 0

  async function applyOne(m: { responseId: string; uirId: string }): Promise<void> {
    const cand = byUir.get(m.uirId)
    if (!cand) return
    const resolving = cand.state === 'uncertain'
    // One RPC = one transaction: state, receipt, import-row link, chain-dirty mark and event land together or not at all.
    const res = await client.rpc('mcdo_import_apply_match', {
      p_uir: cand.uirId,
      p_expected_state: cand.state,
      p_expected_input_rev: cand.inputRev,
      p_response_id: m.responseId,
      p_import_id: importId,
      p_actor: actor,
      p_source: 'import',
    })
    if (res?.error) {
      console.error('[mcdo-import] apply match failed', { code: res.error.code })
      failed++
      return
    }
    // 'stale' (the row moved since the read), the two refusals that mean a receipt appeared since the read, and 'pair_rejected' (an admin cleared this pair by hand: #2399) change nothing.
    if (res?.data === 'stale' || res?.data === 'receipt_exists' || res?.data === 'response_in_use' || res?.data === 'pair_rejected') {
      stale++
      return
    }
    if (res?.data !== 'ok') {
      console.error('[mcdo-import] apply match refused', { code: String(res?.data ?? 'none') })
      failed++
      return
    }
    if (resolving) resolvedUncertain++
    else skippedAsDuplicate++
  }

  for (let i = 0; i < result.matched.length; i += BATCH) {
    await Promise.all(result.matched.slice(i, i + BATCH).map(applyOne))
  }

  const applied = skippedAsDuplicate + resolvedUncertain
  const eaglewatchRows = result.matched.length + result.ours.length + result.ambiguous.length + result.unmatched.length + result.skipped.length
  const matchedRows = applied + result.ours.length + result.skipped.length
  return {
    eaglewatchRows,
    matchedRows,
    skippedAsDuplicate,
    resolvedUncertain,
    ours: result.ours.length,
    alreadyLinked: result.skipped.length,
    ambiguous: result.ambiguous.length,
    unmatched: result.unmatched.length,
    stale,
    failed,
    totalRows: rowsRead.length,
    matchRatePct: matchRatePct(matchedRows, eaglewatchRows),
  }
}
