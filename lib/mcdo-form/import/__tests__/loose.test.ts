import { beforeEach, describe, expect, it } from 'vitest'
import { FORMAT_VERSION, fingerprint } from '../desc-sig'
import { applyLoose, previewLoose, readLoosePreview, undoLooseLinks } from '../loose'

// Server half of the looser duplicate matcher: the wide comparison population, the preview, the apply that writes ONLY the reviewed pairs, the
// bulk undo. A small in-memory Supabase plus fakes of the migration's RPCs (which mirror the SQL's checks; the SQL itself is proved in
// supabase/tests/mcdo_loose_duplicates.test.sql). Synthetic data only.

type Row = Record<string, any>
const db = {
  tables: {} as Record<string, Row[]>,
  rpcs: [] as Array<{ fn: string; args: any }>,
  /** Runs before the apply RPC evaluates: lets a test change the world "between preview and apply". */
  beforeApply: null as null | ((uir: string) => void),
  failApplyFor: null as null | string,
}

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let op: 'select' | 'update' = 'select'
  let values: any
  let orderCols: string[] = []
  let from = 0
  let to = Infinity
  let head = false
  const rows = () => (db.tables[table] ??= []).filter((r) => filters.every((f) => f(r)))
  const run = () => {
    if (op === 'update') {
      const match = rows()
      for (const r of match) Object.assign(r, values)
      return { data: match, error: null }
    }
    if (head) return { data: null, count: rows().length, error: null }
    const sorted = [...rows()].sort((a, b) => {
      for (const c of orderCols) {
        if (a[c] < b[c]) return -1
        if (a[c] > b[c]) return 1
      }
      return 0
    })
    return { data: sorted.slice(from, to + 1).map((r) => ({ ...r })), error: null }
  }
  const q: any = {
    select: (_c?: string, o?: { head?: boolean }) => ((head = !!o?.head), q),
    update: (v: any) => ((op = 'update'), (values = v), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
    is: (c: string, v: null) => (filters.push((r) => (r[c] ?? null) === v), q),
    not: (c: string, _o: string, v: unknown) => (filters.push((r) => (r[c] ?? null) !== v), q),
    gte: (c: string, v: string) => (filters.push((r) => r[c] >= v), q),
    lte: (c: string, v: string) => (filters.push((r) => r[c] <= v), q),
    order: (c: string) => (orderCols.push(c), q),
    range: (a: number, b: number) => ((from = a), (to = b), q),
    maybeSingle: () => Promise.resolve({ data: rows()[0] ? { ...rows()[0] } : null, error: null }),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  }
  return q
}

const IMPORT = 'aaaaaaaa-0000-4000-8000-000000000001'
const ACTOR = 'admin-1'
const imp = () => db.tables.mcdo_form_imports.find((r) => r.id === IMPORT)!
const sendOf = (uir: string) => db.tables.uir_mcdo_sends.find((r) => r.uir_id === uir)!
const rowOf = (resp: string) => db.tables.mcdo_form_import_rows.find((r) => r.response_id === resp)!

const client = {
  from: (t: string) => builder(t),
  rpc: async (fn: string, args: any) => {
    db.rpcs.push({ fn, args })
    if (fn === 'mcdo_loose_preview_store') {
      if (imp().loose_apply_state === 'applying') return { data: 'applying', error: null }
      for (const r of db.tables.mcdo_form_import_rows) {
        if (r.import_id === IMPORT && r.proposal_kind && r.proposal_outcome !== 'applied') Object.assign(r, { proposed_uir_id: null, proposed_input_rev: null, proposed_score: null, proposed_margin: null, proposal_kind: null, preview_id: null, proposal_outcome: null })
      }
      for (const p of args.p_pairs) {
        Object.assign(rowOf(p.response_id), { proposed_uir_id: p.uir_id, proposed_input_rev: p.input_rev, proposed_score: p.score, proposed_margin: p.margin, proposal_kind: p.kind, preview_id: args.p_preview_id, proposal_outcome: null })
      }
      Object.assign(imp(), { loose_preview_id: args.p_preview_id, loose_preview_at: 'now', loose_apply_state: null, loose: args.p_loose })
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_loose_apply_claim') {
      if (imp().loose_preview_id !== args.p_preview_id) return { data: 'preview_replaced', error: null }
      if (imp().loose_apply_state === 'applied') return { data: 'already_applied', error: null }
      if (imp().loose_apply_state === 'applying') return { data: 'in_progress', error: null }
      imp().loose_apply_state = 'applying'
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_loose_apply_finish') {
      imp().loose_apply_state = args.p_done ? 'applied' : null
      imp().loose = { ...imp().loose, ...args.p_result }
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_import_apply_match') {
      db.beforeApply?.(args.p_uir)
      if (db.failApplyFor === args.p_uir) return { data: null, error: { code: 'XX' } }
      const s = sendOf(args.p_uir)
      if (!s || s.state !== args.p_expected_state || s.input_rev !== args.p_expected_input_rev) return { data: 'stale', error: null }
      if (s.state === 'uncertain') return { data: 'uncertain_refused', error: null }
      const row = rowOf(args.p_response_id)
      if (row.proposal_kind !== 'apply' || row.proposed_uir_id !== args.p_uir || imp().loose_apply_state !== 'applying') return { data: 'preview_stale', error: null }
      Object.assign(s, { state: 'skipped_duplicate', duplicate_response_id: args.p_response_id })
      db.tables.mcdo_receipts.push({ response_id: args.p_response_id, uir_id: args.p_uir, source: 'duplicate' })
      Object.assign(row, { linked_uir_id: args.p_uir, link_kind: args.p_link_kind, proposal_outcome: 'applied' })
      return { data: 'ok', error: null }
    }
    if (fn === 'mcdo_loose_undo_link') {
      const row = rowOf(args.p_response_id)
      const s = sendOf(args.p_uir)
      if (s.state !== 'skipped_duplicate' || row.linked_uir_id !== args.p_uir || row.link_kind !== 'duplicate_loose') return { data: 'changed', error: null }
      if (args.p_preview_id == null || row.preview_id !== args.p_preview_id) return { data: 'changed', error: null }
      s.state = 'received'
      db.tables.mcdo_receipts = db.tables.mcdo_receipts.filter((r) => r.uir_id !== args.p_uir)
      Object.assign(row, { linked_uir_id: null, link_kind: null, proposal_outcome: 'undone' })
      return { data: 'ok', error: null }
    }
    return { data: null, error: { code: 'XX' } }
  },
}

// ---- facts ------------------------------------------------------------------------------------------------------------------
const TEXT_A = 'Customer shouted at the cashier near counter and threatened staff then left the store before security arrived'
const TEXT_A_SAME = 'A customer shouted at the cashier near the counter and threatened staff, then left the store before the security arrived.'
const TEXT_LOOKALIKE = 'Customer shouted at cashier near counter then left the store'
const TEXT_B = 'Delivery rider parked motorcycle blocking the fire exit and refused to move despite repeated requests from the crew'

type Facts = { storeCode: string; text: string }
let facts: Map<string, Facts>
const DAY_ISO = '2026-11-03T02:00:00.000Z' // 10:00 PHT on 2026-11-03
const loader = {
  settings: async () => ({ mcdoClientId: 'c1', mappingVersion: 1 }),
  uirFacts: async (ids: string[]) =>
    new Map(
      ids
        .filter((i) => facts.has(i))
        .map((i) => {
          const f = facts.get(i)!
          return [i, { uirId: i, clientId: 'c1', riskCategory: 'blue', incidentType: 'Theft', incidentDateIso: DAY_ISO, whenText: null, filedAtIso: DAY_ISO, texts: { who: null, what: f.text, where: null, why: null, how: null }, guardFullName: '', store: { storeCode: f.storeCode } }]
        }),
    ),
  mappings: async () => [{ ourColour: 'blue', ourType: 'Theft', mcdoType: 'Theft Incident', ongoing: false, caseClosed: false, active: true }],
}
const deps = () => ({ client: client as any, loader: loader as any })

const U = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const uir = (n: number): Row => ({ id: U(n), incident_date: DAY_ISO, client_id: 'c1', deleted_at: null })
const send = (n: number, state: string, over: Row = {}): Row => ({
  uir_id: U(n), state, input_rev: 1, incident_day: '2026-11-03', override_mcdo_type: null, chain_group: null, chain_first_uir_id: null, repeat_of_uir_id: null, ...over,
})
const wb = (resp: string, store: string, text: string, over: Row = {}): Row => {
  const f = fingerprint(text)
  return {
    import_id: IMPORT, response_id: resp, store_number: store, date_reported: '2026-11-03', when_date: '2026-11-03', mcdo_type: 'Other Type', agency: 'EAGLEWATCH',
    when_time: null, desc_sig: f.sig, desc_nums: f.nums, nums_overflow: f.numsOverflow, desc_format: FORMAT_VERSION, linked_uir_id: null, link_kind: null,
    proposed_uir_id: null, proposal_kind: null, proposal_outcome: null, preview_id: null, ...over,
  }
}

beforeEach(() => {
  db.rpcs = []
  db.beforeApply = null
  db.failApplyFor = null
  facts = new Map([
    [U(1), { storeCode: '101', text: TEXT_A }], // plain twin of r1
    [U(2), { storeCode: '102', text: TEXT_A }], // already sent twin of r2
    [U(3), { storeCode: '103', text: TEXT_A }], // uncertain twin of r3
    [U(4), { storeCode: '104', text: TEXT_A }], // PENDING-APPROVAL true twin of r4 (no send row)
    [U(44), { storeCode: '104', text: TEXT_LOOKALIKE }], // queued lookalike on the same store + day
    [U(5), { storeCode: '105', text: TEXT_A }], // queued, but its repeat chain holds a skipped_repeat row
    [U(55), { storeCode: '105', text: TEXT_B }],
    [U(6), { storeCode: '106', text: TEXT_B }], // r6 describes something else entirely
  ])
  db.tables = {
    mcdo_form_imports: [{ id: IMPORT, status: 'finished', summary: {}, loose_preview_id: null, loose_preview_at: null, loose_apply_state: null, loose: null }],
    guard_uirs: [uir(1), uir(2), uir(3), uir(4), uir(44), uir(5), uir(55), uir(6)],
    uir_mcdo_sends: [
      send(1, 'queued'),
      send(2, 'sent'),
      send(3, 'uncertain'),
      // uir 4: no send row (pending approval)
      send(44, 'queued'),
      send(5, 'queued', { chain_group: 'g5' }),
      send(55, 'skipped_repeat', { chain_group: 'g5' }),
      send(6, 'queued'),
    ],
    mcdo_receipts: [{ response_id: 'old-2', uir_id: U(2), source: 'sent' }],
    mcdo_form_import_rows: [
      wb('r1', '101', TEXT_A_SAME),
      wb('r2', '102', TEXT_A_SAME),
      wb('r3', '103', TEXT_A_SAME),
      wb('r4', '104', TEXT_A_SAME),
      wb('r5', '105', TEXT_A_SAME),
      wb('r6', '106', TEXT_A_SAME),
      wb('rx', '101', TEXT_A_SAME, { agency: 'OTHER GUARDS INC', desc_sig: null, desc_nums: null, desc_format: null }),
    ],
  }
})

describe('previewLoose', () => {
  it('lists only what would be skipped, and parks sent, uncertain, chain and pending-approval twins as listed-only (a wrong skip is a report McDo never gets)', async () => {
    const r = await previewLoose(IMPORT, ACTOR, deps())
    expect(r).toMatchObject({ ok: true })
    if (!('ok' in r)) return
    const v = r.data
    // r1 -> plain queued twin (apply); r2 -> already-sent twin; r3 -> uncertain; r4 -> its pending-approval twin beats the queued lookalike; r5 -> chain excluded
    expect(v).toMatchObject({ wouldApply: 1, alreadySent: 1, uncertain: 1, other: 2 })
    expect(v.sample.map((p) => p.responseId)).toEqual(['r1'])
    expect(v.alreadySentList.map((p) => [p.responseId, p.uirId])).toEqual([['r2', U(2)]])
    expect(v.uncertainList.map((p) => p.responseId)).toEqual(['r3'])
    // nothing was written to a UIR or a receipt by a preview
    expect(db.rpcs.map((x) => x.fn)).toEqual(['mcdo_loose_preview_store'])
    expect(sendOf(U(1)).state).toBe('queued')
    expect(db.tables.mcdo_receipts).toHaveLength(1)
    expect(rowOf('r4')).toMatchObject({ proposed_uir_id: U(4), proposal_kind: 'other' })
    expect(rowOf('r6')).toMatchObject({ proposal_kind: null })
  })

  it('pins the previewed UIR text revision and stores only numbers as provenance (no narrative reaches the RPC)', async () => {
    await previewLoose(IMPORT, ACTOR, deps())
    const call = db.rpcs.find((x) => x.fn === 'mcdo_loose_preview_store')!
    expect(call.args.p_pairs.find((p: any) => p.response_id === 'r1')).toMatchObject({ uir_id: U(1), input_rev: 1, kind: 'apply' })
    expect(Object.values(call.args.p_loose).every((v) => typeof v === 'number')).toBe(true)
    expect(JSON.stringify(call.args)).not.toContain('customer')
    expect(JSON.stringify(call.args)).not.toContain('Customer')
  })

  it('refuses an import that has not finished matching', async () => {
    imp().summary = null
    expect(await previewLoose(IMPORT, ACTOR, deps())).toEqual({ error: 'not_finished' })
    expect(await previewLoose('00000000-0000-4000-8000-0000000000ff', ACTOR, deps())).toEqual({ error: 'unknown_import' })
  })

  it('never proposes a pair the admin cleared by hand again, but still proposes another pair on the same store and day (#2399)', async () => {
    // r1 / uir 1 was cleared by hand on an earlier import; r7 / uir 7 share the store and day and have not been
    facts.set(U(7), { storeCode: '101', text: TEXT_B })
    db.tables.guard_uirs!.push(uir(7))
    db.tables.uir_mcdo_sends!.push(send(7, 'queued'))
    db.tables.mcdo_form_import_rows!.push(wb('r7', '101', TEXT_B))
    db.tables.mcdo_duplicate_rejections = [{ response_id: 'r1', uir_id: U(1), cleared_by: null, cleared_at: '2026-11-04T00:00:00.000Z' }]
    const r = await previewLoose(IMPORT, ACTOR, deps())
    expect(r).toMatchObject({ ok: true })
    if (!('ok' in r)) return
    expect(r.data.sample.map((p) => [p.responseId, p.uirId])).toEqual([['r7', U(7)]])
    expect(r.data.wouldApply).toBe(1)
    expect(r.data.previouslyCleared).toBe(1)
    expect(rowOf('r1')).toMatchObject({ proposal_kind: null })
  })

  it('a cleared pair that is the only response and report of its store and day counts as previously cleared only, not also as too different (R1-B8)', async () => {
    const before = await previewLoose(IMPORT, ACTOR, deps())
    if (!('ok' in before)) throw new Error('preview failed')
    db.tables.mcdo_duplicate_rejections = [{ response_id: 'r1', uir_id: U(1), cleared_by: null, cleared_at: '2026-11-04T00:00:00.000Z' }]
    const r = await previewLoose(IMPORT, ACTOR, deps())
    expect(r).toMatchObject({ ok: true })
    if (!('ok' in r)) return
    expect(r.data.previouslyCleared).toBe(1)
    expect(r.data.weak).toBe(before.data.weak)   // r1 was a proposal before, so it is not "too different" now either
  })

  it('leaves a response that tier 1 would match to tier 1 (the loose tier never overrides it)', async () => {
    // r1 and uir 1 agree on store, day and TYPE: tier 1 owns the pair, so it is not a loose proposal
    db.tables.mcdo_form_import_rows.find((r) => r.response_id === 'r1')!.mcdo_type = 'Theft Incident'
    const r = await previewLoose(IMPORT, ACTOR, deps())
    expect('ok' in r && r.data.wouldApply).toBe(0)
  })
})

describe('applyLoose', () => {
  async function previewed(): Promise<string> {
    const r = await previewLoose(IMPORT, ACTOR, deps())
    if (!('ok' in r)) throw new Error('preview failed')
    return r.data.previewId!
  }

  it('applies exactly the reviewed apply pair and nothing else', async () => {
    const id = await previewed()
    const r = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(r).toEqual({ ok: true, data: { applied: 1, stale: 0, sentSince: 0, refused: 0, failed: 0 } })
    expect(sendOf(U(1))).toMatchObject({ state: 'skipped_duplicate', duplicate_response_id: 'r1' })
    expect(rowOf('r1')).toMatchObject({ link_kind: 'duplicate_loose', proposal_outcome: 'applied' })
    // the sent, uncertain, chain and pending-approval twins were never touched
    expect(sendOf(U(2)).state).toBe('sent')
    expect(sendOf(U(3)).state).toBe('uncertain')
    expect(sendOf(U(5)).state).toBe('queued')
    expect(sendOf(U(44)).state).toBe('queued')
    expect(db.rpcs.filter((x) => x.fn === 'mcdo_import_apply_match')).toHaveLength(1)
    expect(db.rpcs.find((x) => x.fn === 'mcdo_import_apply_match')!.args).toMatchObject({ p_link_kind: 'duplicate_loose', p_expected_input_rev: 1, p_expected_state: 'queued' })
    expect(imp().loose_apply_state).toBe('applied')
  })

  it('refuses an old preview generation: tab A previews, tab B re-checks, tab A applies and nothing is written', async () => {
    const a = await previewed()
    await previewed() // tab B replaces the generation
    expect(await applyLoose(IMPORT, a, ACTOR, deps())).toEqual({ error: 'preview_replaced' })
    expect(sendOf(U(1)).state).toBe('queued')
    expect(db.rpcs.filter((x) => x.fn === 'mcdo_import_apply_match')).toHaveLength(0)
  })

  it('never applies a pair found after the preview (a new lookalike appearing between review and apply)', async () => {
    const id = await previewed()
    // a second UIR on r1's store + day appears after the owner reviewed r1 -> u1: r1 is no longer unambiguous
    facts.set(U(11), { storeCode: '101', text: TEXT_A })
    db.tables.guard_uirs.push(uir(11))
    db.tables.uir_mcdo_sends.push(send(11, 'queued'))
    const r = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(r).toEqual({ ok: true, data: { applied: 0, stale: 1, sentSince: 0, refused: 0, failed: 0 } })
    expect(sendOf(U(1)).state).toBe('queued')
    expect(sendOf(U(11)).state).toBe('queued')
    expect(rowOf('r1').proposal_outcome).toBe('stale')
  })

  it('reports a UIR that was sent since the preview separately and leaves it alone', async () => {
    const id = await previewed()
    sendOf(U(1)).state = 'sent'
    const r = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(r).toEqual({ ok: true, data: { applied: 0, stale: 0, sentSince: 1, refused: 0, failed: 0 } })
    expect(sendOf(U(1)).state).toBe('sent')
    expect(rowOf('r1').proposal_outcome).toBe('sent_since')
  })

  it('is stale, not applied, when the UIR text revision moved since the preview (the reviewed text is no longer the text)', async () => {
    const id = await previewed()
    sendOf(U(1)).input_rev = 2
    const r = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(r).toMatchObject({ ok: true, data: { applied: 0, stale: 1 } })
    expect(sendOf(U(1)).state).toBe('queued')
  })

  it('a failed write leaves the generation re-appliable and the retry skips decided rows', async () => {
    const id = await previewed()
    db.failApplyFor = U(1)
    const first = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(first).toMatchObject({ ok: true, data: { applied: 0, failed: 1 } })
    expect(imp().loose_apply_state).toBeNull()
    db.failApplyFor = null
    const retry = await applyLoose(IMPORT, id, ACTOR, deps())
    expect(retry).toMatchObject({ ok: true, data: { applied: 1, failed: 0 } })
    expect(await applyLoose(IMPORT, id, ACTOR, deps())).toEqual({ error: 'already_applied' })
  })

  it('opt-out: a preview that is never applied changes nothing', async () => {
    await previewed()
    expect(db.tables.mcdo_receipts).toHaveLength(1)
    expect(db.tables.uir_mcdo_sends.filter((s) => s.state === 'skipped_duplicate')).toHaveLength(0)
  })
})

describe('undoLooseLinks', () => {
  it('undoes this import\'s loose links and reports one that changed since instead of forcing it', async () => {
    const id = (await previewLoose(IMPORT, ACTOR, deps())) as any
    await applyLoose(IMPORT, id.data.previewId, ACTOR, deps())
    const r = await undoLooseLinks(IMPORT, ACTOR, deps())
    expect(r).toEqual({ ok: true, data: { undone: 1, changed: 0, failed: 0 } })
    // #2784 R1-B1: each undo carries the preview generation of the link it read (a re-applied link of a later preview must not be cleared by a stale call)
    expect(db.rpcs.find((c) => c.fn === 'mcdo_loose_undo_link')!.args.p_preview_id).toBe(id.data.previewId)
    expect(sendOf(U(1)).state).toBe('received')
    expect(rowOf('r1').linked_uir_id).toBeNull()
    // nothing left to undo
    expect(await undoLooseLinks(IMPORT, ACTOR, deps())).toEqual({ ok: true, data: { undone: 0, changed: 0, failed: 0 } })
  })

  it('counts a link another import took over as not undone', async () => {
    const id = (await previewLoose(IMPORT, ACTOR, deps())) as any
    await applyLoose(IMPORT, id.data.previewId, ACTOR, deps())
    sendOf(U(1)).state = 'sent' // moved on since: the RPC refuses
    expect(await undoLooseLinks(IMPORT, ACTOR, deps())).toEqual({ ok: true, data: { undone: 0, changed: 1, failed: 0 } })
    expect(rowOf('r1').link_kind).toBe('duplicate_loose')
  })

  it('a throw in a later batch returns the counts so far, so the caller can say some links were already undone', async () => {
    // 10 links = two batches of 8 + 2; the second batch's RPC throws (network drop) after the first batch undid 8
    for (let n = 0; n < 10; n++) db.tables.mcdo_form_import_rows.push(wb(`L${n}`, '101', TEXT_A_SAME, { linked_uir_id: U(1), link_kind: 'duplicate_loose', preview_id: 'p1' }))
    let calls = 0
    const flaky = { ...client, rpc: async () => { if (++calls > 8) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return { data: 'ok', error: null } } }
    const r = await undoLooseLinks(IMPORT, ACTOR, { client: flaky as any, loader: loader as any })
    expect(r).toEqual({ error: 'failed', partial: { undone: 8, changed: 0, failed: 0 } })
  })

  it('waits for the siblings of the batch that threw, so a late undo is in the partial counts and no later batch starts', async () => {
    // 10 links: batch 1 = 8 RPCs, batch 2 = 2. In batch 1 the first rejects at once while the second only answers 'ok' a tick later.
    for (let n = 0; n < 10; n++) db.tables.mcdo_form_import_rows.push(wb(`L${n}`, '101', TEXT_A_SAME, { linked_uir_id: U(1), link_kind: 'duplicate_loose', preview_id: 'p1' }))
    let calls = 0
    const racing = {
      ...client,
      rpc: async () => {
        const n = ++calls
        if (n === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
        if (n === 2) await new Promise((res) => setTimeout(res, 10))
        return { data: 'ok', error: null }
      },
    }
    const r = await undoLooseLinks(IMPORT, ACTOR, { client: racing as any, loader: loader as any })
    expect(r).toEqual({ error: 'failed', partial: { undone: 7, changed: 0, failed: 0 } })
    expect(calls).toBe(8)
  })

  it('a read that fails before any undo RPC is a plain failure with no partial counts (nothing was written)', async () => {
    let calls = 0
    const rpc = async () => (calls++, { data: 'ok', error: null })
    const readThrows = { from: (t: string) => { if (t === 'mcdo_form_import_rows') throw Object.assign(new Error('boom'), { code: 'XX' }); return builder(t) }, rpc }
    expect(await undoLooseLinks(IMPORT, ACTOR, { client: readThrows as any, loader: loader as any })).toEqual({ error: 'failed' })
    const statusThrows = { from: () => { throw Object.assign(new Error('boom'), { code: 'XX' }) }, rpc }
    expect(await undoLooseLinks(IMPORT, ACTOR, { client: statusThrows as any, loader: loader as any })).toEqual({ error: 'failed' })
    expect(calls).toBe(0)
  })
})

describe('readLoosePreview', () => {
  it('reads back the stored generation, its decisions and the loose-link count for the page', async () => {
    const id = (await previewLoose(IMPORT, ACTOR, deps())) as any
    await applyLoose(IMPORT, id.data.previewId, ACTOR, deps())
    const v = await readLoosePreview(IMPORT, { client: client as any })
    expect(v).toMatchObject({ importId: IMPORT, previewId: id.data.previewId, applyState: 'applied', wouldApply: 1, applied: 1, looseLinks: 1 })
    expect(await readLoosePreview('00000000-0000-4000-8000-0000000000ff', { client: client as any })).toBeNull()
  })

  // Failure caught: after an apply, "Check again" counted and sampled the already-applied pairs of the older generation (their rows are kept
  // on purpose), so the admin consented to a sample and a total that were not the pairs about to be written.
  it('after an apply, a re-check counts and samples only the new generation; the applied total stays its own number', async () => {
    const first = (await previewLoose(IMPORT, ACTOR, deps())) as any
    await applyLoose(IMPORT, first.data.previewId, ACTOR, deps())
    facts.set(U(7), { storeCode: '107', text: TEXT_A })
    db.tables.guard_uirs.push(uir(7))
    db.tables.uir_mcdo_sends.push(send(7, 'queued'))
    db.tables.mcdo_form_import_rows.push(wb('r7', '107', TEXT_A_SAME))
    const again = (await previewLoose(IMPORT, ACTOR, deps())) as any
    expect(again.data).toMatchObject({ wouldApply: 1, applied: 1, applyState: null })
    expect(again.data.sample.map((p: any) => p.responseId)).toEqual(['r7'])
    // nothing new at all: nothing to consent to, though the earlier link is still counted
    rowOf('r7').linked_uir_id = U(7)
    const empty = (await previewLoose(IMPORT, ACTOR, deps())) as any
    expect(empty.data).toMatchObject({ wouldApply: 0, applied: 1 })
    expect(empty.data.sample).toEqual([])
  })
})
