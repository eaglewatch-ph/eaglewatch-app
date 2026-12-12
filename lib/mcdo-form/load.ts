// Server-side readers for the McDo send engine (plan Task 8). Every read goes through the `McdoLoader` interface so the
// classifier can be unit-tested with an in-memory loader; `createLoader()` is the service-role implementation.
// Writes never happen here: every send-row change is an RPC (docs: plan "State rules").
import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createAdminClient } from '@/lib/supabase/admin'
import type { MappingRow } from './mapping'
import type { PayloadStore } from './payload'
import type { FormDefinition, McdoColour, SendRow } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type McdoClient = any

/** PostgREST answers at most 1,000 rows per request; the bounded worker reads below stay under it. */
export const MAX_BATCH = 1000

export type McdoSettingsLite = {
  mcdoClientId: string | null
  mappingVersion: number
}

export type McdoDefinitionRow = {
  definition: FormDefinition
  /** `mcdo_form_targets.definition_hash` (the hash of the stored definition). */
  hash: string | null
}

/** What the classifier needs to know about one UIR (guard_uirs + guard name + resolved McDo store). */
export type UirFacts = {
  uirId: string
  clientId: string | null
  riskCategory: McdoColour | null
  incidentType: string | null
  incidentDateIso: string
  whenText: string | null
  /** The guard's real Submit time: coalesce(guard_uirs.filed_at, guard_uirs.created_at). DATE REPORTED is its PHT day. */
  filedAtIso: string
  texts: { who: string | null; what: string | null; where: string | null; why: string | null; how: string | null }
  guardFullName: string
  /**
   * null = no store to send to: a non-roving post whose detachment (or its store's) has no `mcdo_stores` row, or a roving post
   * whose report has no pick that is on the post's list.
   */
  store: PayloadStore | null
  /** The UIR's effective post (detachment, or its store's) is classified `franchise` in `mcdo_detachment_recon`: never sent to McDo. */
  franchise: boolean
  /**
   * null = the effective post is not classified `roving`. Otherwise the report's store is its pick, and only while the pair
   * (post, pick) is on `mcdo_roving_stores`: `pickedStoreId` is that effective pick, null when none (the SQL `mcdo_effective_pick`).
   */
  roving: { pickedStoreId: string | null } | null
}

/** One member of a repeat chain, as read for `decideChains`. */
export type ChainMemberRow = {
  uirId: string
  state: SendRow['state']
  inputRev: number
  incidentDay: string
  filedAt: string
  forceSend: boolean
  chainGeneration: number | null
  chainFirstUirId: string | null
  repeatOfUirId: string | null
  isUpdate: boolean
  /** `mcdo_receipts.source` when the UIR has a receipt (hand-filed duplicates, manual and import-resolved). */
  receiptSource: 'sent' | 'manual' | 'duplicate' | 'import_resolved' | null
}

export type DirtyGroup = { group: string; generation: number }

export interface McdoLoader {
  settings(): Promise<McdoSettingsLite | null>
  /** The McDo target's stored form definition; null when none has been read yet. */
  definition(): Promise<McdoDefinitionRow | null>
  mappings(): Promise<MappingRow[]>
  /**
   * `received` rows past `ready_at`, oldest `ready_at` first; restricted to `uirIds` when given. `ignoreReadyAt` (honoured
   * ONLY together with `uirIds`) drops the `ready_at` condition: the approving request's own kick, after the SA's choice is written.
   */
  receivedSends(args: { limit: number; uirIds?: string[]; nowIso: string; ignoreReadyAt?: boolean }): Promise<SendRow[]>
  /** `held` rows, oldest `held_checked_at` first (never-checked first). */
  heldSends(args: { limit: number }): Promise<SendRow[]>
  /** `held` rows with a `held_type` hold that no suggestion was ever asked for (budget-skipped), oldest first. */
  deferredTypeSends(args: { limit: number }): Promise<SendRow[]>
  uirFacts(uirIds: string[]): Promise<Map<string, UirFacts>>
  /**
   * `received` / `held` rows whose post is classified franchise, by `uir_id` (first `limit`). Independent of the corporate queue's
   * order and cap, and of `ready_at`: a franchise decision needs no settle delay. The caller confirms each row with `uirFacts`.
   */
  franchiseCandidates(args: { limit: number }): Promise<SendRow[]>
  dirtyGroups(args: { limit: number }): Promise<DirtyGroup[]>
  /** Current marker generation per group (groups with no marker are absent). */
  dirtyMarkers(groups: string[]): Promise<Map<string, number>>
  chainMembers(group: string): Promise<ChainMemberRow[]>
}

const clampLimit = (n: number): number => Math.max(1, Math.min(MAX_BATCH, Math.floor(n)))

function failed(what: string, error: unknown): never {
  // Constant message only; the code (if any) travels as a structured field by the caller's logger.
  const code = (error as { code?: string } | null)?.code
  throw Object.assign(new Error(`mcdo-form read failed: ${what}`), { code })
}

type GuardUirRow = {
  id: string
  guard_id: string | null
  client_id: string | null
  store_id: string | null
  detachment_id: string | null
  /** The roving pick (20261228100200); only effective on a roving post while listed. */
  mcdo_store_id: string | null
  risk_category: McdoColour | null
  incident_type: string | null
  incident_date: string
  when_text: string | null
  created_at: string
  /** Null on rows filed before the column existed (20261122110100). */
  filed_at: string | null
  who_text: string | null
  what_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
}

type McdoStoreRow = {
  id?: string
  detachment_id: string
  store_code: string | null
  store_name: string | null
  region: string | null
  pc: string | null
  rgm_name: string | null
  closed_at: string | null
}

export function createLoader(client: McdoClient = createAdminClient()): McdoLoader {
  return {
    async settings() {
      const { data, error } = await client.from('mcdo_form_settings').select('mcdo_client_id').maybeSingle()
      if (error) failed('settings', error)
      if (!data) return null
      // the mapping version lives in its own row (the old mcdo_form_settings.mapping_version column was dropped, #2248)
      const mv = await client.from('mcdo_mapping_state').select('mapping_version').eq('id', true).maybeSingle()
      if (mv.error) failed('mapping state', mv.error)
      if (!mv.data) return null
      return { mcdoClientId: data.mcdo_client_id ?? null, mappingVersion: mv.data.mapping_version }
    },

    async definition() {
      const { data, error } = await client.from('mcdo_form_targets').select('definition, definition_hash').eq('target', 'mcdo').maybeSingle()
      if (error) failed('definition', error)
      if (!data?.definition) return null
      return { definition: data.definition as FormDefinition, hash: (data.definition_hash as string | null) ?? null }
    },

    async mappings() {
      const rows = await fetchAllRows<{
        our_colour: McdoColour
        our_type: string
        mcdo_type: string | null
        ongoing: boolean
        send_case_closed: boolean
        active: boolean
      }>(
        () => client.from('mcdo_type_mappings').select('our_colour, our_type, mcdo_type, ongoing, send_case_closed, active'),
        1000,
        { tiebreak: ['our_colour', 'our_type'] },
      )
      return rows.map((r) => ({
        ourColour: r.our_colour,
        ourType: r.our_type,
        mcdoType: r.mcdo_type,
        ongoing: r.ongoing,
        caseClosed: r.send_case_closed,
        active: r.active,
      }))
    },

    async receivedSends({ limit, uirIds, nowIso, ignoreReadyAt }) {
      const cap = clampLimit(limit)
      if (uirIds) {
        const rows = await selectAllInChunks<SendRow>(
          uirIds,
          (chunk) => {
            const q = client.from('uir_mcdo_sends').select('*').eq('state', 'received')
            return (ignoreReadyAt ? q : q.lte('ready_at', nowIso)).in('uir_id', chunk)
          },
          { tiebreak: 'uir_id' },
        )
        rows.sort((a, b) => (a.ready_at ?? '').localeCompare(b.ready_at ?? '') || a.uir_id.localeCompare(b.uir_id))
        return rows.slice(0, cap)
      }
      const { data, error } = await client
        .from('uir_mcdo_sends')
        .select('*')
        .eq('state', 'received')
        .lte('ready_at', nowIso)
        .order('ready_at', { ascending: true })
        .order('uir_id', { ascending: true })
        .limit(cap)
      if (error) failed('received sends', error)
      return (data ?? []) as SendRow[]
    },

    async heldSends({ limit }) {
      const { data, error } = await client
        .from('uir_mcdo_sends')
        .select('*')
        .eq('state', 'held')
        .order('held_checked_at', { ascending: true, nullsFirst: true })
        .order('uir_id', { ascending: true })
        .limit(clampLimit(limit))
      if (error) failed('held sends', error)
      return (data ?? []) as SendRow[]
    },

    async deferredTypeSends({ limit }) {
      const { data, error } = await client
        .from('uir_mcdo_sends')
        .select('*')
        .eq('state', 'held')
        .contains('hold_reasons', ['held_type'])
        .is('ai_type_asked_at', null)
        .is('ai_suggested_type', null)
        .is('override_mcdo_type', null)
        .order('created_at', { ascending: true })
        .order('uir_id', { ascending: true })
        .limit(clampLimit(limit))
      if (error) failed('deferred type sends', error)
      return (data ?? []) as SendRow[]
    },

    async franchiseCandidates({ limit }) {
      // Bounded by pending work, not history: received / held sends of franchise posts (the effective post resolved in SQL), ascending uir_id, capped in the database.
      const { data, error } = await client.rpc('mcdo_franchise_pending_sends', { p_limit: clampLimit(limit) })
      if (error) failed('franchise candidates', error)
      return (data ?? []) as SendRow[]
    },

    async uirFacts(uirIds) {
      const out = new Map<string, UirFacts>()
      if (uirIds.length === 0) return out

      const uirs = await selectAllInChunks<GuardUirRow>(
        uirIds,
        (chunk) =>
          client
            .from('guard_uirs')
            .select(
              'id, guard_id, client_id, store_id, detachment_id, mcdo_store_id, risk_category, incident_type, incident_date, when_text, created_at, filed_at, who_text, what_text, where_text, why_text, how_text',
            )
            .in('id', chunk),
      )

      // detachment = coalesce(uir.detachment_id, stores.detachment_id)
      const needStore = [...new Set(uirs.filter((u) => !u.detachment_id && u.store_id).map((u) => u.store_id as string))]
      const storeDet = new Map<string, string | null>()
      if (needStore.length > 0) {
        const stores = await selectAllInChunks<{ id: string; detachment_id: string | null }>(needStore, (chunk) =>
          client.from('stores').select('id, detachment_id').in('id', chunk),
        )
        for (const s of stores) storeDet.set(s.id, s.detachment_id)
      }
      const detOf = (u: GuardUirRow): string | null => u.detachment_id ?? (u.store_id ? (storeDet.get(u.store_id) ?? null) : null)

      const detIds = [...new Set(uirs.map(detOf).filter((d): d is string => !!d))]
      const byDet = new Map<string, McdoStoreRow>()
      if (detIds.length > 0) {
        const rows = await selectAllInChunks<McdoStoreRow>(detIds, (chunk) =>
          client
            .from('mcdo_stores')
            .select('detachment_id, store_code, store_name, region, pc, rgm_name, closed_at')
            .in('detachment_id', chunk),
          { tiebreak: 'detachment_id' },
        )
        for (const r of rows) byDet.set(r.detachment_id, r)
      }

      const franchiseDets = new Set<string>()
      const rovingDets = new Set<string>()
      if (detIds.length > 0) {
        const recon = await selectAllInChunks<{ detachment_id: string; classification: string }>(
          detIds,
          (chunk) => client.from('mcdo_detachment_recon').select('detachment_id, classification').in('detachment_id', chunk),
          { tiebreak: 'detachment_id' },
        )
        for (const r of recon) {
          if (r.classification === 'franchise') franchiseDets.add(r.detachment_id)
          else if (r.classification === 'roving') rovingDets.add(r.detachment_id)
        }
      }

      // A roving post's store is the report's pick, effective only while the pair is on the post's list (SQL `mcdo_effective_pick`).
      const pickedByUir = new Map<string, string>()
      const pickedStores = new Map<string, McdoStoreRow>()
      const pickDets = [...new Set(uirs.filter((u) => u.mcdo_store_id && rovingDets.has(detOf(u) ?? '')).map((u) => detOf(u) as string))]
      if (pickDets.length > 0) {
        const listed = await selectAllInChunks<{ detachment_id: string; mcdo_store_id: string }>(
          pickDets,
          (chunk) => client.from('mcdo_roving_stores').select('detachment_id, mcdo_store_id').in('detachment_id', chunk),
          { tiebreak: ['detachment_id', 'mcdo_store_id'] },
        )
        const onList = new Set(listed.map((l) => `${l.detachment_id}|${l.mcdo_store_id}`))
        for (const u of uirs) {
          const det = detOf(u)
          if (u.mcdo_store_id && det && onList.has(`${det}|${u.mcdo_store_id}`)) pickedByUir.set(u.id, u.mcdo_store_id)
        }
        const pickIds = [...new Set(pickedByUir.values())]
        if (pickIds.length > 0) {
          const rows = await selectAllInChunks<McdoStoreRow>(
            pickIds,
            (chunk) =>
              client.from('mcdo_stores').select('id, detachment_id, store_code, store_name, region, pc, rgm_name, closed_at').in('id', chunk),
            { tiebreak: 'id' },
          )
          for (const r of rows) if (r.id) pickedStores.set(r.id, r)
        }
      }

      const guardIds = [...new Set(uirs.map((u) => u.guard_id).filter((g): g is string => !!g))]
      const names = new Map<string, string>()
      if (guardIds.length > 0) {
        const emps = await selectAllInChunks<{ id: string; full_name: string | null }>(guardIds, (chunk) =>
          client.from('employees').select('id, full_name').in('id', chunk),
        )
        for (const e of emps) names.set(e.id, e.full_name ?? '')
      }

      for (const u of uirs) {
        const det = detOf(u)
        const roving = det && rovingDets.has(det)
        const pickedId = pickedByUir.get(u.id) ?? null
        // roving: only the picked store (by id: it may be linked to another post); anything else: the post's own link, as before
        const m = roving ? (pickedId ? pickedStores.get(pickedId) : undefined) : det ? byDet.get(det) : undefined
        out.set(u.id, {
          uirId: u.id,
          clientId: u.client_id,
          riskCategory: u.risk_category,
          incidentType: u.incident_type,
          incidentDateIso: u.incident_date,
          whenText: u.when_text,
          // The guard's Submit time: DATE REPORTED and the incident-after-filing check (`incidentPht`, the `incident_time_suspect` hold) use it. Not the send row's filed_at, which is the receipt time (ChainMember.filedAt; #2065).
          filedAtIso: u.filed_at ?? u.created_at,
          texts: { who: u.who_text, what: u.what_text, where: u.where_text, why: u.why_text, how: u.how_text },
          guardFullName: u.guard_id ? (names.get(u.guard_id) ?? '') : '',
          store: m
            ? {
                region: m.region,
                pc: m.pc,
                storeCode: m.store_code,
                storeName: m.store_name,
                rgmName: m.rgm_name,
                closedAtIso: m.closed_at,
              }
            : null,
          franchise: det ? franchiseDets.has(det) : false,
          roving: roving ? { pickedStoreId: pickedId && m ? pickedId : null } : null,
        })
      }
      return out
    },

    async dirtyGroups({ limit }) {
      const { data, error } = await client
        .from('mcdo_chain_dirty')
        .select('chain_group, generation')
        .order('dirtied_at', { ascending: true })
        .order('chain_group', { ascending: true })
        .limit(clampLimit(limit))
      if (error) failed('dirty groups', error)
      return ((data ?? []) as Array<{ chain_group: string; generation: number | string }>).map((r) => ({
        group: r.chain_group,
        generation: Number(r.generation),
      }))
    },

    async dirtyMarkers(groups) {
      const out = new Map<string, number>()
      if (groups.length === 0) return out
      // chunk by 50 like every `.in` here; group keys are `<uuid>|<colour>|<type>` and long, so keep chunks small
      const rows = await selectAllInChunks<{ chain_group: string; generation: number | string }>(
        groups,
        (chunk) => client.from('mcdo_chain_dirty').select('chain_group, generation').in('chain_group', chunk),
        { chunkSize: 20, tiebreak: 'chain_group' },
      )
      for (const r of rows) out.set(r.chain_group, Number(r.generation))
      return out
    },

    async chainMembers(group) {
      const rows = await fetchAllRows<SendRow>(
        () => client.from('uir_mcdo_sends').select('*').eq('chain_group', group),
        1000,
        { tiebreak: 'uir_id' },
      )
      // Receipts only matter for rows whose state does not already say "in McDo's form".
      const needReceipt = rows
        .filter((r) => r.state !== 'sent' && r.state !== 'skipped_duplicate' && r.state !== 'uncertain')
        .map((r) => r.uir_id)
      const receipts = new Map<string, ChainMemberRow['receiptSource']>()
      if (needReceipt.length > 0) {
        const rec = await selectAllInChunks<{ uir_id: string; source: ChainMemberRow['receiptSource'] }>(
          needReceipt,
          (chunk) => client.from('mcdo_receipts').select('uir_id, source').in('uir_id', chunk),
          { tiebreak: 'uir_id' },
        )
        for (const r of rec) receipts.set(r.uir_id, r.source)
      }
      return rows.map((r) => ({
        uirId: r.uir_id,
        state: r.state,
        inputRev: r.input_rev,
        incidentDay: r.incident_day ?? '',
        // Receipt time on purpose (repeat-chain order), not the Submit time DATE REPORTED uses: see ChainMember.filedAt.
        filedAt: r.filed_at ?? '',
        forceSend: r.force_send,
        chainGeneration: r.chain_generation === null ? null : Number(r.chain_generation),
        chainFirstUirId: r.chain_first_uir_id,
        repeatOfUirId: r.repeat_of_uir_id,
        isUpdate: r.is_update,
        receiptSource: receipts.get(r.uir_id) ?? null,
      }))
    },
  }
}
