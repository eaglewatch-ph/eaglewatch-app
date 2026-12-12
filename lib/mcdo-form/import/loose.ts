// Server side of the looser duplicate matcher (issue #2387): the wide comparison population, the preview that stores a reviewed pair set, the
// apply that writes exactly that set (and nothing newly found), and the bulk undo. The pure decisions live in match-loose.ts / loose-view.ts /
// desc-sig.ts; every write is one of the migration's RPCs (one transaction each), so a crash never leaves a state without its receipt.
// Nothing here sends to McDo, and no narrative text is stored: a UIR's text is fingerprinted in memory and dropped.
import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLoader, type McdoClient, type McdoLoader } from '../load'
import { incidentPht } from '../incident-time'
import { normalizeStoreNumber } from '../store-number'
import { CANDIDATE_STATES, resolveMcdoType } from './apply'
import { composeDescription, fingerprint, minutesOfClock12 } from './desc-sig'
import { classifyCandidate, provenanceOf, sampleOf, type LoosePreviewView, type LooseShownPair } from './loose-view'
import { LOOSE_ALGO_VERSION, matchLoose, type LooseCand, type LoosePair, type LooseResult, type LooseRow } from './match-loose'
import { matchHandFiled, type McdoCandidate, type MatchRow } from './match'
import type { SendState } from '../types'

const BATCH = 8
const OUR_AGENCY = 'eaglewatch'
const fold = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()
/** At most this many already-sent / uncertain pairs are listed on screen; the totals are always shown. */
const LIST_CAP = 200

export type LooseError =
  | 'unknown_import'
  | 'not_finished'
  | 'applying'
  | 'in_progress'
  | 'already_applied'
  | 'preview_replaced'
  | 'nothing_to_apply'
  | 'failed'
/** `partial`: an apply that wrote some pairs before it failed carries what it had decided, so the caller can audit and word the failure truthfully. */
export type LooseOutcome<T> = { ok: true; data: T } | { error: LooseError; partial?: T }
interface Deps {
  client?: McdoClient
  loader?: McdoLoader
}

type ImportRowRead = {
  response_id: string
  store_number: string
  date_reported: string | null
  when_date: string | null
  mcdo_type: string | null
  agency: string
  when_time: string | null
  desc_sig: number[] | null
  desc_nums: string[] | null
  nums_overflow: boolean
  desc_format: number | null
  linked_uir_id: string | null
}
type SendRead = {
  uir_id: string
  state: SendState
  input_rev: number
  incident_day: string
  override_mcdo_type: string | null
  chain_group: string | null
  chain_first_uir_id: string | null
  repeat_of_uir_id: string | null
}

const readFailed = (what: string, error: unknown): never => {
  throw Object.assign(new Error(`mcdo loose read failed: ${what}`), { code: (error as { code?: string } | null)?.code })
}

export interface Computed {
  result: LooseResult
  leftoverRows: number
  /** The `input_rev` each proposed UIR had when read (pinned by the apply). */
  inputRev: Map<string, number>
}

/**
 * Everything a preview or an apply decides on, read now: the unlinked EAGLEWATCH rows of the import, and EVERY non-deleted McDo-client UIR on
 * their store + day in any review or send state (pending approval, not eligible, sending, sent, ...). Tier 1 reserves both sides first.
 */
export async function computeProposals(importId: string, client: McdoClient, loader: McdoLoader): Promise<Computed> {
  const rowsRead = await fetchAllRows<ImportRowRead>(
    () =>
      client
        .from('mcdo_form_import_rows')
        .select('response_id, store_number, date_reported, when_date, mcdo_type, agency, when_time, desc_sig, desc_nums, nums_overflow, desc_format, linked_uir_id')
        .eq('import_id', importId),
    1000,
    { tiebreak: 'id' },
  )
  const receipts = await fetchAllRows<{ response_id: string; uir_id: string; source: string }>(
    () => client.from('mcdo_receipts').select('response_id, uir_id, source'),
    1000,
    { tiebreak: 'response_id' },
  )
  const linked = await fetchAllRows<{ response_id: string }>(
    () => client.from('mcdo_form_import_rows').select('response_id').not('linked_uir_id', 'is', null),
    1000,
    { tiebreak: 'id' },
  )
  const knownReceipts = new Set(receipts.map((r) => r.response_id))
  const alreadyLinked = new Set(linked.map((r) => r.response_id))
  const receiptByUir = new Map(receipts.map((r) => [r.uir_id, r]))

  const leftover = rowsRead.filter((r) => fold(r.agency) === OUR_AGENCY && !knownReceipts.has(r.response_id) && !alreadyLinked.has(r.response_id))
  const empty: Computed = {
    result: { pairs: [], weak: 0, unavailable: 0, considered: 0, rejectedNumbers: 0, rejectedTime: 0, previouslyCleared: 0 },
    leftoverRows: leftover.length,
    inputRev: new Map(),
  }
  if (leftover.length === 0) return empty

  const days = new Set<string>()
  const stores = new Set<string>()
  for (const r of leftover) {
    if (r.when_date) days.add(r.when_date)
    if (r.date_reported) days.add(r.date_reported)
    const s = normalizeStoreNumber(r.store_number)
    if (s) stores.add(s)
  }
  // #2399: pairs an admin cleared one by one from a report page are never proposed again (the clear wipes the import row's own link, so this is the only memory). The bulk undo of an import is not a rejection (#2721): its pairs are removed from the table again and can be proposed on the next check
  const cleared = await fetchAllRows<{ response_id: string; uir_id: string }>(
    () => client.from('mcdo_duplicate_rejections').select('response_id, uir_id'),
    1000,
    { tiebreak: ['response_id', 'uir_id'] },
  )
  const clearedPairs = new Set(cleared.map((c) => `${c.response_id}|${c.uir_id}`))
  const settings = await loader.settings()
  if (days.size === 0 || stores.size === 0 || !settings?.mcdoClientId) return empty
  const sortedDays = [...days].sort()

  // 1. every non-deleted McDo-client UIR whose PHT incident day is one of those days
  const window = await fetchAllRows<{ id: string; incident_date: string }>(
    () =>
      client
        .from('guard_uirs')
        .select('id, incident_date')
        .eq('client_id', settings.mcdoClientId)
        .is('deleted_at', null)
        .gte('incident_date', phtDayBoundsUtc(sortedDays[0]!).gteUtc)
        .lte('incident_date', phtDayBoundsUtc(sortedDays[sortedDays.length - 1]!).lteUtc),
    1000,
    { tiebreak: 'id' },
  )
  const dayOfUir = new Map<string, string>()
  for (const u of window) {
    const day = incidentPht(u.incident_date, null, '').day
    if (days.has(day)) dayOfUir.set(u.id, day)
  }
  const popIds = [...dayOfUir.keys()]
  const facts = await loader.uirFacts(popIds)

  // 2. their send rows and repeat chains
  const sends = await selectAllInChunks<SendRead>(
    popIds,
    (chunk) =>
      client
        .from('uir_mcdo_sends')
        .select('uir_id, state, input_rev, incident_day, override_mcdo_type, chain_group, chain_first_uir_id, repeat_of_uir_id')
        .in('uir_id', chunk),
    { tiebreak: 'uir_id' },
  )
  const sendByUir = new Map(sends.map((s) => [s.uir_id, s]))
  const groups = [...new Set(sends.map((s) => s.chain_group).filter((g): g is string => !!g))]
  const repeatMembers = await selectAllInChunks<{ chain_group: string; chain_first_uir_id: string | null }>(
    groups,
    (chunk) => client.from('uir_mcdo_sends').select('uir_id, chain_group, chain_first_uir_id').eq('state', 'skipped_repeat').in('chain_group', chunk),
    { tiebreak: 'uir_id' },
  )
  const chainsWithRepeat = new Set(repeatMembers.map((m) => `${m.chain_group}|${m.chain_first_uir_id ?? ''}`))
  const mappings = await loader.mappings()

  const looseCands: LooseCand[] = []
  const tier1Cands: McdoCandidate[] = []
  const reservedUirs = new Set<string>()
  const inputRev = new Map<string, number>()
  for (const uirId of popIds) {
    const f = facts.get(uirId)
    const storeNumber = f?.store?.storeCode
    const store = storeNumber ? normalizeStoreNumber(storeNumber) : ''
    if (!f || !storeNumber || !store || !stores.has(store)) continue
    const send = sendByUir.get(uirId) ?? null
    const receipt = receiptByUir.get(uirId) ?? null
    // a UIR a tier-1 duplicate already parked belongs to its response: it neither competes nor can be touched
    if (send?.state === 'skipped_duplicate' && receipt?.source === 'duplicate') {
      reservedUirs.add(uirId)
      continue
    }
    const { mutable, kind } = classifyCandidate(
      send
        ? {
            state: send.state,
            hasReceipt: !!receipt,
            receiptSource: receipt?.source ?? null,
            repeatOfUirId: send.repeat_of_uir_id,
            chainExcluded: !!send.chain_group && chainsWithRepeat.has(`${send.chain_group}|${send.chain_first_uir_id ?? ''}`),
          }
        : null,
    )
    const incident = incidentPht(f.incidentDateIso, f.whenText, f.filedAtIso)
    const fp = fingerprint(composeDescription(f.texts.what, f.texts.how))
    const incidentDay = send?.incident_day ?? dayOfUir.get(uirId)!
    looseCands.push({
      uirId,
      storeNumber,
      incidentDay,
      incidentMinutes: minutesOfClock12(incident.time),
      sig: fp.sig,
      nums: fp.nums,
      numsOverflow: fp.numsOverflow,
      mutable,
      kind,
    })
    if (send) inputRev.set(uirId, send.input_rev)
    if (send && CANDIDATE_STATES.includes(send.state) && !receipt) {
      const mcdoType = resolveMcdoType(f, send.override_mcdo_type, mappings)
      if (mcdoType) tier1Cands.push({ uirId, storeNumber, incidentDay: send.incident_day, mcdoType, state: send.state })
    }
  }

  // 3. tier 1 keeps first claim on both sides: a pair it would match is never a loose candidate
  const matchRows: MatchRow[] = leftover.map((r) => ({
    responseId: r.response_id,
    storeNumber: r.store_number,
    dateReported: r.date_reported,
    whenDate: r.when_date,
    mcdoType: r.mcdo_type,
    agency: r.agency,
  }))
  const tier1 = matchHandFiled(matchRows, tier1Cands, new Set(), new Set())
  const reservedRows = new Set(tier1.matched.map((m) => m.responseId))
  for (const m of tier1.matched) reservedUirs.add(m.uirId)

  const looseRows: LooseRow[] = leftover
    .filter((r) => !reservedRows.has(r.response_id))
    .map((r) => ({
      responseId: r.response_id,
      storeNumber: r.store_number,
      day: r.when_date ?? r.date_reported,
      whenTime: r.when_time,
      sig: r.desc_sig,
      nums: r.desc_nums,
      numsOverflow: r.nums_overflow,
      descFormat: r.desc_format,
    }))
  return { result: matchLoose(looseRows, looseCands, reservedUirs, clearedPairs), leftoverRows: leftover.length, inputRev }
}

async function importStatus(client: McdoClient, importId: string): Promise<'unknown_import' | 'not_finished' | 'ok'> {
  const { data, error } = await client.from('mcdo_form_imports').select('id, status, summary').eq('id', importId).maybeSingle()
  if (error) readFailed('import', error)
  if (!data) return 'unknown_import'
  return (data.status === 'finished' || data.status === 'confirmed') && data.summary != null ? 'ok' : 'not_finished'
}

/**
 * Preview: read-only for UIRs and responses. Stores the proposal set under a NEW generation id (replacing every undecided proposal of this
 * import) and returns what the admin reviews. Consent binds to that id: an apply carrying an older one is refused.
 */
export async function previewLoose(importId: string, actor: string, deps: Deps = {}): Promise<LooseOutcome<LoosePreviewView>> {
  const client: McdoClient = deps.client ?? createAdminClient()
  const loader = deps.loader ?? createLoader(client)
  const status = await importStatus(client, importId)
  if (status !== 'ok') return { error: status }

  const computed = await computeProposals(importId, client, loader)
  const previewId = crypto.randomUUID()
  const pairs = computed.result.pairs.map((p) => ({
    response_id: p.responseId,
    uir_id: p.uirId,
    input_rev: p.kind === 'apply' ? (computed.inputRev.get(p.uirId) ?? null) : null,
    score: p.score,
    margin: p.margin,
    kind: p.kind,
  }))
  const res = await client.rpc('mcdo_loose_preview_store', {
    p_import_id: importId,
    p_preview_id: previewId,
    p_actor: actor,
    p_algo: LOOSE_ALGO_VERSION,
    p_loose: provenanceOf(computed.result, computed.leftoverRows),
    p_pairs: pairs,
  })
  if (res?.error) {
    console.error('[mcdo-loose] preview store failed', { code: res.error.code })
    return { error: 'failed' }
  }
  if (res?.data === 'applying') return { error: 'applying' }
  if (res?.data === 'not_finished' || res?.data === 'unknown_import') return { error: res.data }
  if (res?.data !== 'ok') {
    console.error('[mcdo-loose] preview store refused', { code: String(res?.data ?? 'none') })
    return { error: 'failed' }
  }
  const view = await readLoosePreview(importId, { client })
  return view ? { ok: true, data: view } : { error: 'failed' }
}

export interface LooseApplyCounts {
  applied: number
  stale: number
  sentSince: number
  refused: number
  failed: number
}

/**
 * Apply the reviewed generation: claim it (one apply per generation), then write ONLY the pairs it proposed, each re-checked against the data
 * as it is now (still the same pair, still unambiguous, UIR text unchanged, not sent since). Pairs found since the preview are never applied.
 * A pair that no longer holds is recorded as stale / sent-since / refused; a failed write leaves the generation re-appliable.
 */
export async function applyLoose(importId: string, previewId: string, actor: string, deps: Deps = {}): Promise<LooseOutcome<LooseApplyCounts>> {
  const client: McdoClient = deps.client ?? createAdminClient()
  const loader = deps.loader ?? createLoader(client)

  const claim = await client.rpc('mcdo_loose_apply_claim', { p_import_id: importId, p_preview_id: previewId, p_actor: actor })
  if (claim?.error) {
    console.error('[mcdo-loose] apply claim failed', { code: claim.error.code })
    return { error: 'failed' }
  }
  if (claim?.data !== 'ok') {
    const code = String(claim?.data ?? '')
    return { error: (['unknown_import', 'not_finished', 'in_progress', 'already_applied', 'preview_replaced'] as const).find((c) => c === code) ?? 'failed' }
  }

  const counts: LooseApplyCounts = { applied: 0, stale: 0, sentSince: 0, refused: 0, failed: 0 }
  const finish = async (done: boolean): Promise<boolean> => {
    const r = await client.rpc('mcdo_loose_apply_finish', { p_import_id: importId, p_preview_id: previewId, p_done: done, p_result: { applied: counts.applied, stale: counts.stale, sent_since: counts.sentSince, refused: counts.refused, failed: counts.failed } })
    if (r?.error || r?.data !== 'ok') {
      console.error('[mcdo-loose] apply finish failed', { code: r?.error?.code ?? String(r?.data ?? 'none') })
      return false
    }
    return true
  }

  try {
    const proposals = await fetchAllRows<{ response_id: string; proposed_uir_id: string; proposed_input_rev: number }>(
      () =>
        client
          .from('mcdo_form_import_rows')
          .select('response_id, proposed_uir_id, proposed_input_rev')
          .eq('import_id', importId)
          .eq('preview_id', previewId)
          .eq('proposal_kind', 'apply')
          .is('proposal_outcome', null),
      1000,
      { tiebreak: 'id' },
    )
    const now = await computeProposals(importId, client, loader)
    const still = new Map(now.result.pairs.filter((p) => p.kind === 'apply').map((p) => [p.responseId, p.uirId]))
    const states = await selectAllInChunks<{ uir_id: string; state: SendState }>(
      proposals.map((p) => p.proposed_uir_id),
      (chunk) => client.from('uir_mcdo_sends').select('uir_id, state').in('uir_id', chunk),
      { tiebreak: 'uir_id' },
    )
    const stateOf = new Map(states.map((s) => [s.uir_id, s.state]))

    const mark = async (responseId: string, outcome: 'stale' | 'sent_since' | 'refused'): Promise<void> => {
      const r = await client
        .from('mcdo_form_import_rows')
        .update({ proposal_outcome: outcome })
        .eq('import_id', importId)
        .eq('response_id', responseId)
        .eq('preview_id', previewId)
        .is('proposal_outcome', null)
      if (r?.error) console.error('[mcdo-loose] outcome write failed', { code: r.error.code })
    }

    const one = async (p: { response_id: string; proposed_uir_id: string; proposed_input_rev: number }): Promise<void> => {
      const state = stateOf.get(p.proposed_uir_id)
      if (state === 'sent' || state === 'sending') {
        counts.sentSince++
        await mark(p.response_id, 'sent_since')
        return
      }
      if (!state || still.get(p.response_id) !== p.proposed_uir_id) {
        counts.stale++
        await mark(p.response_id, 'stale')
        return
      }
      const res = await client.rpc('mcdo_import_apply_match', {
        p_uir: p.proposed_uir_id,
        p_expected_state: state,
        p_expected_input_rev: p.proposed_input_rev,
        p_response_id: p.response_id,
        p_import_id: importId,
        p_actor: actor,
        p_source: 'import',
        p_link_kind: 'duplicate_loose',
      })
      if (res?.error) {
        console.error('[mcdo-loose] apply match failed', { code: res.error.code })
        counts.failed++
        return
      }
      const code = String(res?.data ?? '')
      if (code === 'ok') counts.applied++
      else if (code === 'stale' || code === 'receipt_exists' || code === 'response_in_use' || code === 'preview_stale') {
        counts.stale++
        await mark(p.response_id, 'stale')
      } else {
        counts.refused++
        await mark(p.response_id, 'refused')
      }
    }
    for (let i = 0; i < proposals.length; i += BATCH) await Promise.all(proposals.slice(i, i + BATCH).map(one))
  } catch (e) {
    console.error('[mcdo-loose] apply stopped', { code: (e as { code?: string } | null)?.code })
    counts.failed++
    await finish(false)
    return { error: 'failed', partial: counts }
  }
  if (!(await finish(counts.failed === 0))) return { error: 'failed', partial: counts }
  return { ok: true, data: counts }
}

export interface LooseUndoCounts {
  undone: number
  /** Not undone: the link was changed since (another import relinked the UIR, the UIR moved on, a receipt is not this link's). */
  changed: number
  failed: number
}

/** Bulk undo of one import's loose links. Each link is proven under lock by the RPC; anything that changed since is reported, never forced. */
export async function undoLooseLinks(importId: string, actor: string, deps: Deps = {}): Promise<LooseOutcome<LooseUndoCounts>> {
  const client: McdoClient = deps.client ?? createAdminClient()
  let links: Array<{ response_id: string; linked_uir_id: string; preview_id: string | null }>
  try {
    const status = await importStatus(client, importId)
    if (status === 'unknown_import') return { error: 'unknown_import' }
    links = await fetchAllRows<{ response_id: string; linked_uir_id: string; preview_id: string | null }>(
      () => client.from('mcdo_form_import_rows').select('response_id, linked_uir_id, preview_id').eq('import_id', importId).eq('link_kind', 'duplicate_loose').not('linked_uir_id', 'is', null),
      1000,
      { tiebreak: 'id' },
    )
  } catch (e) {
    // nothing was undone yet: a plain failure, no partial counts (the caller then says nothing was written)
    console.error('[mcdo-loose] undo read failed', { code: (e as { code?: string } | null)?.code })
    return { error: 'failed' }
  }
  const counts: LooseUndoCounts = { undone: 0, changed: 0, failed: 0 }
  // p_preview_id binds each undo to the link read here: a link re-applied by a later preview since is answered 'changed', never cleared
  const one = async (l: { response_id: string; linked_uir_id: string; preview_id: string | null }): Promise<void> => {
    const res = await client.rpc('mcdo_loose_undo_link', { p_import_id: importId, p_response_id: l.response_id, p_uir: l.linked_uir_id, p_actor: actor, p_preview_id: l.preview_id })
    if (res?.error) {
      console.error('[mcdo-loose] undo failed', { code: res.error.code })
      counts.failed++
    } else if (res?.data === 'ok') counts.undone++
    else counts.changed++
  }
  for (let i = 0; i < links.length; i += BATCH) {
    // every RPC of the batch settles before counts are read, so a sibling that still undoes a link is counted; a rejection stops the later batches
    const settled = await Promise.allSettled(links.slice(i, i + BATCH).map(one))
    const stopped = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (stopped) {
      console.error('[mcdo-loose] undo stopped', { code: (stopped.reason as { code?: string } | null)?.code })
      return { error: 'failed', partial: counts }
    }
  }
  return { ok: true, data: counts }
}

/** The SQL treats an apply claim older than this as dead (a worker killed mid-apply); the card must not keep it locked either. Same 10 minutes as finishMcdoImport's claim. */
const APPLY_LEASE_MS = 10 * 60 * 1000
const leaseExpired = (at: unknown): boolean => {
  const t = typeof at === 'string' ? Date.parse(at) : NaN
  return !Number.isFinite(t) || Date.now() - t > APPLY_LEASE_MS
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** How many of an import's rows are linked by the looser check (what the bulk undo would reverse). */
export async function countLooseLinks(client: McdoClient, importId: string): Promise<number> {
  const { count, error } = await client
    .from('mcdo_form_import_rows')
    .select('id', { count: 'exact', head: true })
    .eq('import_id', importId)
    .eq('link_kind', 'duplicate_loose')
    .not('linked_uir_id', 'is', null)
  if (error) readFailed('loose links', error)
  return count ?? 0
}

/** What the card shows for an import: the stored preview generation, its decisions and the lists. Null when the import does not exist. */
export async function readLoosePreview(importId: string, deps: { client?: McdoClient } = {}): Promise<LoosePreviewView | null> {
  const client: McdoClient = deps.client ?? createAdminClient()
  const { data: imp, error } = await client.from('mcdo_form_imports').select('id, loose_preview_id, loose_preview_at, loose_apply_state, loose_apply_at, loose').eq('id', importId).maybeSingle()
  if (error) readFailed('import preview', error)
  if (!imp) return null
  const rows = await fetchAllRows<{
    response_id: string
    proposed_uir_id: string
    proposed_score: number
    proposed_margin: number
    proposal_kind: LoosePair['kind']
    proposal_outcome: string | null
    preview_id: string | null
  }>(
    () =>
      client
        .from('mcdo_form_import_rows')
        .select('response_id, proposed_uir_id, proposed_score, proposed_margin, proposal_kind, proposal_outcome, preview_id')
        .eq('import_id', importId)
        .not('proposal_kind', 'is', null),
    1000,
    { tiebreak: 'id' },
  )
  const looseLinks = await countLooseLinks(client, importId)

  // Applied pairs of older generations are kept as the record of what was linked; counts, sample and lists are of the CURRENT generation only,
  // so the admin consents to the pairs about to be written. `applied` below still counts every generation.
  const pairs: LoosePair[] = rows.filter((r) => r.preview_id === (imp.loose_preview_id ?? null)).map((r) => ({ responseId: r.response_id, uirId: r.proposed_uir_id, score: r.proposed_score, margin: r.proposed_margin, kind: r.proposal_kind }))
  const listOf = (kind: LoosePair['kind']): LooseShownPair[] =>
    pairs.filter((p) => p.kind === kind).slice(0, LIST_CAP).map((p) => ({ responseId: p.responseId, uirId: p.uirId, score: p.score, margin: p.margin }))
  const countOf = (kind: LoosePair['kind']): number => pairs.filter((p) => p.kind === kind).length
  const outcomes = (o: string): number => rows.filter((r) => r.proposal_kind === 'apply' && r.proposal_outcome === o).length
  const stored = (imp.loose ?? {}) as Record<string, unknown>
  return {
    importId,
    previewId: imp.loose_preview_id ?? null,
    previewedAt: imp.loose_preview_at ?? null,
    // an 'applying' claim past its lease reads as not applying, so Apply and Check again work again (the SQL re-claims or replaces it)
    applyState: imp.loose_apply_state === 'applied' || (imp.loose_apply_state === 'applying' && !leaseExpired(imp.loose_apply_at)) ? imp.loose_apply_state : null,
    wouldApply: countOf('apply'),
    alreadySent: countOf('already_sent'),
    uncertain: countOf('uncertain'),
    other: countOf('other'),
    weak: num(stored.weak),
    previouslyCleared: num(stored.previously_cleared),
    unavailable: num(stored.unavailable),
    rejectedNumbers: num(stored.rejected_numbers),
    rejectedTime: num(stored.rejected_time),
    applied: outcomes('applied'),
    stale: outcomes('stale'),
    sentSince: outcomes('sent_since'),
    refused: outcomes('refused'),
    looseLinks,
    sample: sampleOf(pairs),
    alreadySentList: listOf('already_sent'),
    uncertainList: listOf('uncertain'),
  }
}
