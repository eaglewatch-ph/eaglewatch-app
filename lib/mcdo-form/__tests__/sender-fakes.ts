// In-memory stand-ins for the sender tests (synthetic data only): a Postgres-like fake that implements the SEMANTICS of
// the McDo RPCs (supabase/migrations/20261119100000_uir_mcdo_sends.sql) over plain objects, a query-builder fake for
// the few table reads the sender does, a manual clock and a Microsoft Forms fake. No network, no real timers.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { vi } from 'vitest'
import { storeHash } from '../classify'
import { definitionFingerprint } from '../definition'
import { fetchFormDefinition } from '../forms-client'
import type { ChainMemberRow, McdoLoader, UirFacts } from '../load'
import type { MappingRow } from '../mapping'
import type { SenderDeps } from '../sender'
import type { FormDefinition, FormTargetConfig } from '../types'

export type Row = Record<string, any>

// ---------------------------------------------------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------------------------------------------------

export class FakeClock {
  slept: number[] = []
  constructor(public ms: number) {}
  now = () => this.ms
  iso = () => new Date(this.ms).toISOString()
  advance(ms: number) {
    this.ms += ms
  }
  sleep = async (ms: number) => {
    this.slept.push(ms)
    this.ms += ms
  }
}

/** 12:00 PHT on 2026-11-12 (inside the 07:00-21:00 window; a minute divisible by 10 would be a sweep run, so use :07). */
export const NOON_PHT_MS = Date.parse('2026-11-12T04:07:00.000Z')

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------

// The full 22-question synthetic definition (McDo titles), rewritten into the ResponsePageStartup wire shape.
const defFixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/form-def.synthetic.json'), 'utf8')) as FormDefinition
const startup = {
  data: {
    form: {
      id: defFixture.formId,
      title: defFixture.title,
      ownerTenantId: defFixture.ownerTenantId,
      ownerId: defFixture.ownerId,
      status: 'Active',
      settings: JSON.stringify({ IsAnonymous: true, RequiresUniqueResponse: false }),
      startDate: null,
      endDate: null,
      captcha: null,
      questions: defFixture.questions.map((q) => ({
        id: q.id,
        title: q.title,
        type: q.type,
        required: q.required,
        order: q.order,
        questionInfo: JSON.stringify({ Choices: q.choices.map((c, i) => ({ Description: c, BranchInfo: q.branchInfo[i] ? { TargetQuestionId: q.branchInfo[i] } : null })) }),
      })),
    },
  },
}
export const FORM_ID = defFixture.formId
export const CFG: FormTargetConfig = { target: 'mcdo', formId: FORM_ID, formUrl: `https://forms.office.com/x?id=${FORM_ID}` }

export const STORE = { region: 'NORTH', pc: 'ALPHA', storeCode: '123', storeName: 'Synthetic Store', rgmName: 'Pat Sample', closedAtIso: null }
export const MAPPINGS: MappingRow[] = [
  { ourColour: 'red', ourType: 'CCTV down', mcdoType: 'Defective CCTV System', ongoing: false, caseClosed: false, active: true },
]

export async function liveDefinition(): Promise<FormDefinition> {
  const r = await fetchFormDefinition({ ...CFG, target: 'test' }, async () => new Response(JSON.stringify(startup), { status: 200 }))
  if (!r.ok) throw new Error('fixture should parse')
  return r.def
}

export function facts(uirId: string, over: Partial<UirFacts> = {}): UirFacts {
  return {
    uirId,
    clientId: 'client-mcdo',
    riskCategory: 'red',
    incidentType: 'CCTV down',
    incidentDateIso: '2026-11-03T12:15:00Z',
    whenText: null,
    filedAtIso: '2026-11-03T15:30:00Z',
    texts: { who: 'Two men', what: 'CCTV was down', where: 'Back door', why: 'Unknown', how: 'Power loss' },
    guardFullName: 'Juan Dela Cruz',
    store: { ...STORE },
    franchise: false,
    roving: null,
    ...over,
  }
}

export function sendRow(uirId: string, over: Row = {}): Row {
  return {
    uir_id: uirId,
    lane: 'new',
    state: 'queued',
    input_rev: 1,
    prepared_input_rev: 1,
    hold_reasons: [],
    incident_day: '2026-11-03',
    filed_at: '2026-11-03T15:30:00.000Z',
    chain_group: null,
    chain_generation: null,
    ready_at: '2026-11-12T03:00:00.000Z',
    mcdo_status: null,
    status_source: null,
    override_mcdo_type: null,
    is_update: false,
    force_send: false,
    mapping_version: 1,
    store_hash: storeHash(STORE),
    definition_hash: null,
    response_id: null,
    sent_at: null,
    claim_id: null,
    claimed_at: null,
    last_error_code: null,
    next_attempt_at: null,
    updated_at: '2026-11-12T03:00:00.000Z',
    ...over,
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The database fake
// ---------------------------------------------------------------------------------------------------------------------

export class FakeDb {
  settings: Row
  /** mcdo_mapping_state.mapping_version (the version lives in its own row; mcdo_form_settings no longer has the column). */
  mappingVersion = 1
  targets: Row[]
  sends = new Map<string, Row>()
  guards = new Map<string, Row>()
  facts = new Map<string, UirFacts>()
  attempts: Row[] = []
  receipts = new Map<string, string>()
  appSettings = new Map<string, string>()
  events: Row[] = []
  chainDirty = new Map<string, number>()
  rpcLog: Array<{ fn: string; args: Row }> = []
  /** Fail the next N calls of an RPC (the error shape PostgREST returns). */
  failRpc = new Map<string, number>()
  /** Runs after the sender claimed a row and before it calls begin_attempt (a concurrent edit). */
  beforeBegin: ((args: Row) => void) | null = null
  /** The Nth renew call (1-based) and later ones answer false. */
  loseLeaseAtRenew: number | null = null
  private renews = 0
  private seq = 0

  constructor(public clock: FakeClock, approvedHash: string) {
    this.settings = {
      id: true,
      mcdo_client_id: 'client-mcdo',
      new_enabled: true,
      new_cap_run: 20,
      new_cap_day: 400,
      backlog_enabled: false,
      backlog_continue_at: null,
      backlog_paused: false,
      ramp_day1: 50,
      ramp_days2to4: 200,
      ramp_after: 600,
      window_start: '07:00:00',
      window_end: '21:00:00',
      ai_paused_at: null,
      send_paused_at: null,
      send_paused_reason: null,
      consecutive_failures: 0,
      consecutive_uncertain: 0,
      consecutive_presend: 0,
      backoff_until: null,
      lease_owner: null,
      lease_expires_at: null,
    }
    this.targets = [{ target: 'mcdo', approved_hash: approvedHash, definition_hash: approvedHash }]
  }

  addUir(uirId: string, over: Row = {}, factsOver: Partial<UirFacts> = {}) {
    this.sends.set(uirId, sendRow(uirId, over))
    this.guards.set(uirId, { id: uirId, client_id: 'client-mcdo', review_status: 'approved', deleted_at: null })
    this.facts.set(uirId, facts(uirId, factsOver))
  }

  row(uirId: string): Row {
    const r = this.sends.get(uirId)
    if (!r) throw new Error('no such send row')
    return r
  }

  rpcCount(fn: string) {
    return this.rpcLog.filter((c) => c.fn === fn).length
  }

  private nowIso() {
    return this.clock.iso()
  }
  private id(prefix: string) {
    return `${prefix}-${++this.seq}`
  }
  private dispatching(uir: string) {
    return this.attempts.find((a) => a.uir_id === uir && a.target === 'mcdo' && a.phase === 'dispatching')
  }
  private event(uir: string, from: string | null, to: string, detail: Row = {}) {
    this.events.push({ uir_id: uir, from_state: from, to_state: to, detail })
  }
  private leaseValid(owner: string) {
    const s = this.settings
    return s.lease_owner === owner && s.lease_expires_at !== null && s.lease_expires_at > this.nowIso()
  }

  // ---- RPCs (the SQL semantics, simplified to what the sender depends on) ----------------------------------------------

  async rpc(fn: string, args: Row): Promise<{ data: any; error: any }> {
    this.rpcLog.push({ fn, args })
    const left = this.failRpc.get(fn) ?? 0
    if (left > 0) {
      this.failRpc.set(fn, left - 1)
      return { data: null, error: { code: 'XX000', message: 'injected failure' } }
    }
    const impl = (this as any)[`rpc_${fn}`]
    if (!impl) throw new Error(`fake db: rpc ${fn} not implemented`)
    return { data: impl.call(this, args), error: null }
  }

  rpc_mcdo_send_lease_acquire(a: Row) {
    const s = this.settings
    if (s.lease_owner && s.lease_expires_at && s.lease_expires_at > this.nowIso() && s.lease_owner !== a.p_owner) return false
    s.lease_owner = a.p_owner
    s.lease_expires_at = new Date(this.clock.ms + a.p_seconds * 1000).toISOString()
    return true
  }
  rpc_mcdo_send_lease_renew(a: Row) {
    this.renews++
    if (this.loseLeaseAtRenew !== null && this.renews >= this.loseLeaseAtRenew) return false
    if (!this.leaseValid(a.p_owner)) return false
    this.settings.lease_expires_at = new Date(this.clock.ms + a.p_seconds * 1000).toISOString()
    return true
  }
  rpc_mcdo_send_lease_release(a: Row) {
    if (this.settings.lease_owner === a.p_owner) {
      this.settings.lease_owner = null
      this.settings.lease_expires_at = null
    }
    return null
  }

  rpc_mcdo_send_stash_response(a: Row) {
    const at = this.attempts.find((x) => x.id === a.p_attempt && x.target === 'mcdo')
    if (!at || at.phase !== 'dispatching' || at.response_id) return false
    Object.assign(at, { response_id: a.p_response_id, http_status: a.p_http_status })
    return true
  }

  rpc_mcdo_send_recover(a: Row) {
    const cut = new Date(this.clock.ms - a.p_stale_seconds * 1000).toISOString()
    let n = 0
    for (const at of this.attempts.filter((x) => x.phase === 'dispatching' && x.started_at < cut)) {
      if (at.target === 'mcdo' && at.response_id) {
        // a stashed 200: resolve as sent, like finish_attempt
        Object.assign(at, { phase: 'replied', outcome: 'sent', finished_at: this.nowIso() })
        this.receipts.set(at.response_id, at.uir_id)
        Object.assign(this.settings, { consecutive_failures: 0, consecutive_uncertain: 0 })
        const r = this.sends.get(at.uir_id)
        if (r && (r.state === 'sending' || r.state === 'uncertain')) {
          Object.assign(r, { state: 'sent', response_id: at.response_id, sent_at: this.nowIso(), claim_id: null, claimed_at: null, last_error_code: null, next_attempt_at: null })
          this.event(at.uir_id, 'sending', 'sent', { attempt: at.id, stashed_response: true })
        }
        n++
        continue
      }
      at.phase = 'abandoned'
      at.finished_at = this.nowIso()
      if (at.target === 'mcdo') {
        const r = this.sends.get(at.uir_id)
        if (r && r.state === 'sending') {
          Object.assign(r, { state: 'uncertain', claim_id: null, claimed_at: null, last_error_code: 'abandoned' })
          this.event(at.uir_id, 'sending', 'uncertain', { attempt: at.id })
        }
      }
      n++
    }
    for (const r of this.sends.values()) {
      if (r.state === 'sending' && r.claimed_at && r.claimed_at < cut && !this.dispatching(r.uir_id)) {
        Object.assign(r, { state: 'queued', claim_id: null, claimed_at: null })
        this.event(r.uir_id, 'sending', 'queued')
        n++
      }
    }
    return n
  }

  rpc_mcdo_send_claim(a: Row) {
    if (!this.leaseValid(a.p_owner)) return []
    const now = this.nowIso()
    const pick = [...this.sends.values()]
      .filter((r) => r.state === 'queued' && r.lane === a.p_lane && (!r.ready_at || r.ready_at <= now) && (!r.next_attempt_at || r.next_attempt_at <= now))
      .sort((x, y) => (x.incident_day + x.filed_at + x.uir_id < y.incident_day + y.filed_at + y.uir_id ? -1 : 1))[0]
    if (!pick) return []
    Object.assign(pick, { state: 'sending', claim_id: a.p_claim, claimed_at: now, updated_at: now })
    this.event(pick.uir_id, 'queued', 'sending')
    return [{ ...pick }]
  }

  rpc_mcdo_send_begin_attempt(a: Row) {
    this.beforeBegin?.(a)
    const r = this.sends.get(a.p_uir)
    const g = this.guards.get(a.p_uir)
    const st = this.settings
    if (!r || !g) return null
    if (!this.leaseValid(a.p_owner)) return null
    if (r.state !== 'sending' || r.claim_id !== a.p_claim || r.input_rev !== a.p_input_rev) return null
    if (!(st.mcdo_client_id && g.client_id === st.mcdo_client_id && g.review_status === 'approved' && g.deleted_at === null)) return null
    if (r.lane === 'new' ? !st.new_enabled : !st.backlog_enabled || st.backlog_paused) return null
    if (st.send_paused_at || st.ai_paused_at) return null
    if (st.backoff_until && st.backoff_until > this.nowIso()) return null
    if (a.p_mapping_version !== this.mappingVersion) return null
    if (r.mapping_version !== this.mappingVersion) return null
    if (r.store_hash !== a.p_store_hash) return null
    if (a.p_definition_hash !== this.targets[0]!.approved_hash) return null
    if (r.chain_group && (this.chainDirty.get(r.chain_group) ?? -1) > (r.chain_generation ?? -1)) return null
    if ([...this.receipts.values()].includes(a.p_uir)) return null
    if (this.dispatching(a.p_uir)) return null
    const at = {
      id: this.id('attempt'),
      uir_id: a.p_uir,
      target: 'mcdo',
      claim_id: a.p_claim,
      lease_owner: a.p_owner,
      input_rev: a.p_input_rev,
      payload: a.p_payload,
      payload_hash: a.p_payload_hash,
      phase: 'dispatching',
      outcome: null,
      http_status: null,
      response_id: null,
      started_at: this.nowIso(),
    }
    this.attempts.push(at)
    return at.id
  }

  rpc_mcdo_send_finish_attempt(a: Row) {
    const at = this.attempts.find((x) => x.id === a.p_attempt && x.target === 'mcdo')
    if (!at) return false
    const r = this.sends.get(at.uir_id)
    if (at.phase === 'replied') return false
    if (at.phase === 'abandoned') {
      if (a.p_outcome !== 'sent') return false
      Object.assign(at, { phase: 'replied', outcome: 'sent', http_status: a.p_http_status, response_id: a.p_response_id, finished_at: this.nowIso() })
      this.receipts.set(a.p_response_id, at.uir_id)
      if (r && r.state === 'uncertain') {
        Object.assign(r, { state: 'sent', response_id: a.p_response_id, sent_at: this.nowIso(), claim_id: null, claimed_at: null, last_error_code: null })
        this.event(at.uir_id, 'uncertain', 'sent', { late_receipt: true })
      }
      return true
    }
    Object.assign(at, { phase: 'replied', outcome: a.p_outcome, http_status: a.p_http_status, response_id: a.p_response_id, finished_at: this.nowIso() })
    if (a.p_outcome === 'sent') {
      this.receipts.set(a.p_response_id, at.uir_id)
      Object.assign(this.settings, { consecutive_failures: 0, consecutive_uncertain: 0, consecutive_presend: 0 })
    } else if (a.p_outcome === 'uncertain') {
      this.settings.consecutive_uncertain++
      this.settings.consecutive_presend = 0
      // the real function pauses in the same transaction as the counter (migration 20261202100000, #2090)
      if (this.settings.consecutive_uncertain >= 2 && !this.settings.send_paused_at) {
        Object.assign(this.settings, { send_paused_at: this.nowIso(), send_paused_reason: 'uncertain_streak' })
      }
    } else if (a.p_outcome === 'network_presend') this.settings.consecutive_presend++
    else if (a.p_outcome === 'form_closed') {
      // nothing reached the form: no counter moves
    } else {
      this.settings.consecutive_failures++
      this.settings.consecutive_presend = 0
    }
    if (r) {
      if (a.p_outcome === 'sent') Object.assign(r, { state: 'sent', response_id: a.p_response_id, sent_at: this.nowIso(), claim_id: null, claimed_at: null, last_error_code: null, next_attempt_at: null })
      else if (a.p_outcome === 'uncertain') Object.assign(r, { state: 'uncertain', claim_id: null, claimed_at: null, last_error_code: 'uncertain' })
      else Object.assign(r, { state: 'queued', claim_id: null, claimed_at: null, last_error_code: `${a.p_outcome}:${a.p_http_status ?? ''}`, next_attempt_at: a.p_next_attempt_at ?? new Date(this.clock.ms + 60_000).toISOString() })
    }
    return true
  }

  rpc_mcdo_transition(a: Row) {
    const r = this.sends.get(a.p_uir)
    if (!r) return false
    if (a.p_expected_state && !a.p_expected_state.includes(r.state)) return false
    if (a.p_expected_input_rev != null && r.input_rev !== a.p_expected_input_rev) return false
    if (this.dispatching(a.p_uir)) return false
    if (['sent', 'skipped_duplicate', 'uncertain'].includes(r.state) && !(a.p_expected_state ?? []).includes(r.state)) return false
    const from = r.state
    Object.assign(r, a.p_patch ?? {}, { state: a.p_to, updated_at: this.nowIso() })
    this.event(a.p_uir, from, a.p_to, { reason: a.p_reason })
    return true
  }

  rpc_mcdo_bump_chain_dirty(a: Row) {
    this.chainDirty.set(a.p_group, (this.chainDirty.get(a.p_group) ?? 0) + 1)
    return null
  }

  rpc_invalidate_mcdo_sends(a: Row) {
    let n = 0
    for (const id of a.p_uir_ids ?? [...this.sends.keys()]) {
      const r = this.sends.get(id)
      if (!r || ['sent', 'skipped_duplicate', 'uncertain', 'not_eligible'].includes(r.state) || this.dispatching(id)) continue
      Object.assign(r, { state: 'received', input_rev: r.input_rev + 1, claim_id: null, claimed_at: null })
      n++
    }
    return n
  }

  // ---- query builder ------------------------------------------------------------------------------------------------------

  private table(name: string): Row[] {
    switch (name) {
      case 'mcdo_form_settings':
        return [this.settings]
      case 'mcdo_form_targets':
        return this.targets
      case 'uir_mcdo_sends':
        return [...this.sends.values()]
      case 'app_settings':
        return [...this.appSettings.entries()].map(([key, value]) => ({ key, value }))
      default:
        throw new Error(`fake db: table ${name} not implemented`)
    }
  }

  from(name: string) {
    const db = this
    const filters: Array<(r: Row) => boolean> = []
    let op: 'select' | 'update' | 'upsert' = 'select'
    let patch: Row = {}
    let orderBy: { col: string; asc: boolean } | null = null
    let max: number | null = null
    let wantCount = false
    let head = false
    let one = false
    let returning = false
    const api: any = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        if (op !== 'select') returning = true
        if (opts?.count) wantCount = true
        if (opts?.head) head = true
        return api
      },
      update(p: Row) {
        op = 'update'
        patch = p
        return api
      },
      upsert(p: Row) {
        op = 'upsert'
        patch = p
        return api
      },
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), api),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), api),
      not: (c: string, op: string, v: unknown) => {
        if (op !== 'is') throw new Error('fake db: not() supports is only')
        filters.push((r) => (r[c] ?? null) !== v)
        return api
      },
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), api),
      gt: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] > v), api),
      gte: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] >= v), api),
      lt: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] < v), api),
      lte: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] <= v), api),
      order: (c: string, o?: { ascending?: boolean }) => ((orderBy = { col: c, asc: o?.ascending !== false }), api),
      limit: (n: number) => ((max = n), api),
      maybeSingle: () => ((one = true), api),
      then(resolve: (v: any) => any, reject: (e: any) => any) {
        return Promise.resolve(exec()).then(resolve, reject)
      },
    }
    const exec = () => {
      if (op === 'upsert') {
        if (name !== 'app_settings') throw new Error('fake db: upsert only for app_settings')
        db.appSettings.set(patch.key, patch.value)
        return { data: null, error: null }
      }
      let rows = db.table(name).filter((r) => filters.every((f) => f(r)))
      if (op === 'update') {
        for (const r of rows) Object.assign(r, patch)
        return { data: returning ? rows.map((r) => ({ ...r })) : null, error: null }
      }
      if (orderBy) {
        const { col, asc } = orderBy
        rows = [...rows].sort((x, y) => (x[col] === y[col] ? 0 : (x[col] < y[col] ? -1 : 1) * (asc ? 1 : -1)))
      }
      const count = rows.length
      if (max !== null) rows = rows.slice(0, max)
      if (head) return { data: null, count, error: null }
      const data = rows.map((r) => ({ ...r }))
      return { data: one ? (data[0] ?? null) : data, ...(wantCount ? { count } : {}), error: null }
    }
    return api
  }

  get client() {
    return { rpc: (fn: string, args: Row) => this.rpc(fn, args), from: (t: string) => this.from(t) }
  }

  loader(): McdoLoader {
    const unused = async () => {
      throw new Error('fake loader: not used by the sender')
    }
    return {
      settings: unused as any,
      definition: unused as any,
      mappings: async () => MAPPINGS,
      receivedSends: unused as any,
      heldSends: unused as any,
      deferredTypeSends: unused as any,
      franchiseCandidates: unused as any,
      dirtyGroups: unused as any,
      dirtyMarkers: unused as any,
      uirFacts: async (ids: string[]) => new Map(ids.filter((i) => this.facts.has(i)).map((i) => [i, this.facts.get(i)!])),
      chainMembers: async (group: string): Promise<ChainMemberRow[]> =>
        [...this.sends.values()]
          .filter((r) => r.chain_group === group)
          .map((r) => ({
            uirId: r.uir_id,
            state: r.state,
            inputRev: r.input_rev,
            incidentDay: r.incident_day,
            filedAt: r.filed_at,
            forceSend: r.force_send,
            chainGeneration: r.chain_generation,
            chainFirstUirId: null,
            repeatOfUirId: null,
            isUpdate: r.is_update,
            receiptSource: null,
          })),
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The form fake
// ---------------------------------------------------------------------------------------------------------------------

export type Reply = Response | Error | (() => Response | Promise<Response>)
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
export const created = (id: number) => json({ id }, 201)

export class FakeForm {
  gets = 0
  posts: Array<{ url: string; body: Row; at: number }> = []
  /** Queue of replies; the last one repeats. Default: 201 with a rising id. */
  replies: Reply[] = []
  definition: any = startup
  /** Time a POST takes. */
  postMs = 400
  private nextId = 1
  constructor(private clock: FakeClock) {}

  reply(...r: Reply[]) {
    this.replies = r
  }

  fetchImpl = vi.fn(async (input: any, init?: any) => {
    const url = String(input)
    if (!init?.method || init.method === 'GET') {
      this.gets++
      return json(this.definition)
    }
    this.posts.push({ url, body: JSON.parse(init.body), at: this.clock.ms })
    this.clock.advance(this.postMs)
    const next = this.replies.length > 1 ? this.replies.shift()! : this.replies[0]
    if (!next) return created(this.nextId++)
    if (next instanceof Error) throw next
    return typeof next === 'function' ? next() : next.clone()
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------------------------------

export async function makeEnv(opts: { startMs?: number } = {}) {
  const clock = new FakeClock(opts.startMs ?? NOON_PHT_MS)
  const def = await liveDefinition()
  const fingerprint = definitionFingerprint(def)
  const db = new FakeDb(clock, fingerprint)
  const form = new FakeForm(clock)
  const steps = {
    processDirtyChains: vi.fn(async () => ({ groups: 0, rowsChanged: 0, errors: 0 })),
    classifyReceived: vi.fn(async (_a: unknown, _d?: unknown) => ({})),
    sweepHeld: vi.fn(async (_a: unknown, _d?: unknown) => ({})),
    sweepImportNotices: vi.fn(async (_a?: unknown) => ({})),
    askDeferredSuggestions: vi.fn(async (_a: unknown, _d?: unknown) => ({})),
    runDailyReconcile: vi.fn(async () => ({})),
    runAiPresend: vi.fn(async (): Promise<{ stoppedBy: 'lease_lost' | null }> => ({ stoppedBy: null })),
    requestTypeSuggestion: vi.fn(async () => {}),
    suggestionsAvailable: vi.fn(async () => true),
  }
  const notify = vi.fn(async (_n: { kind: string }) => true)
  let ids = 0
  const deps = (over: Partial<SenderDeps> = {}): SenderDeps => ({
    client: db.client,
    loader: db.loader(),
    fetchImpl: form.fetchImpl as unknown as typeof fetch,
    now: clock.now,
    sleep: clock.sleep,
    newId: () => `id-${++ids}`,
    targetConfig: () => CFG,
    notify: notify as any,
    ...steps,
    ...over,
  })
  return { clock, db, form, steps, notify, deps, fingerprint, def }
}

export const noticeKinds = (notify: { mock: { calls: Array<[{ kind: string }]> } }) => notify.mock.calls.map((c) => c[0].kind)
