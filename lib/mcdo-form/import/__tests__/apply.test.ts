import { beforeEach, describe, expect, it } from 'vitest'
import { applyImport } from '../apply'

// applyImport (plan Task 14): matchHandFiled over every chunk row once, each match through the atomic mcdo_import_apply_match RPC with
// the state read at load time. A tiny in-memory Supabase + a fake RPC that mirrors the SQL stand in for the database. Synthetic data only.

type Row = Record<string, any>
const db = {
  tables: {} as Record<string, Row[]>,
  rpcs: [] as Array<{ fn: string; args: any }>,
  /** Runs just before the RPC is evaluated: lets a test change a row "between load and write". */
  beforeTransition: null as null | ((uir: string) => void),
  /** Direct (non-RPC) writes the code under test made: none may touch receipts or the import-row link any more. */
  directWrites: [] as Array<{ table: string; op: string }>,
  /** Chain groups the fake RPC dirtied. */
  dirtied: [] as string[],
}
const ACTOR = 'admin-1'
const IMPORT_A = 'aaaaaaaa-0000-4000-8000-000000000001'
const IMPORT_B = 'aaaaaaaa-0000-4000-8000-000000000002'

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let op: 'select' | 'insert' | 'update' | 'upsert' = 'select'
  let values: any
  let orderCols: string[] = []
  let from = 0
  let to = Infinity
  const rows = () => (db.tables[table] ??= []).filter((r) => filters.every((f) => f(r)))
  const run = () => {
    if (op !== 'select') db.directWrites.push({ table, op })
    if (op === 'insert' || op === 'upsert') {
      const list = Array.isArray(values) ? values : [values]
      const tbl = (db.tables[table] ??= [])
      if (table === 'mcdo_receipts') {
        for (const v of list) {
          if (tbl.some((r) => r.response_id === v.response_id || r.uir_id === v.uir_id)) {
            return { data: null, error: { code: '23505' } }
          }
        }
      }
      tbl.push(...list.map((v: Row) => ({ ...v })))
      return { data: list, error: null }
    }
    if (op === 'update') {
      const match = rows()
      for (const r of match) Object.assign(r, values)
      return { data: match, error: null }
    }
    const sorted = [...rows()].sort((a, b) => {
      for (const c of orderCols) {
        if (a[c] < b[c]) return -1
        if (a[c] > b[c]) return 1
      }
      return 0
    })
    return { data: sorted.slice(from, to + 1), error: null }
  }
  const q: any = {
    select: () => q,
    insert: (v: any) => ((op = 'insert'), (values = v), q),
    upsert: (v: any) => ((op = 'upsert'), (values = v), q),
    update: (v: any) => ((op = 'update'), (values = v), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
    in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
    not: (c: string, _o: string, v: unknown) => (filters.push((r) => (r[c] ?? null) !== v), q),
    order: (c: string) => (orderCols.push(c), q),
    range: (a: number, b: number) => ((from = a), (to = b), q),
    limit: () => q,
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  }
  return q
}

const client = {
  from: (t: string) => builder(t),
  rpc: async (fn: string, args: any) => {
    db.rpcs.push({ fn, args })
    if (fn !== 'mcdo_import_apply_match') return { data: null, error: { code: 'XX' } }
    db.beforeTransition?.(args.p_uir)
    // Mirrors the SQL: stale first, then the refusals, then every write together.
    const row = db.tables.uir_mcdo_sends.find((r) => r.uir_id === args.p_uir)
    if (!row || row.state !== args.p_expected_state) return { data: 'stale', error: null }
    if (args.p_expected_input_rev != null && row.input_rev !== args.p_expected_input_rev) return { data: 'stale', error: null }
    if (db.tables.mcdo_receipts.some((r) => r.uir_id === args.p_uir)) return { data: 'receipt_exists', error: null }
    if (
      db.tables.mcdo_receipts.some((r) => r.response_id === args.p_response_id) ||
      db.tables.uir_mcdo_sends.some((r) => r.uir_id !== args.p_uir && (r.response_id === args.p_response_id || r.duplicate_response_id === args.p_response_id)) ||
      db.tables.mcdo_form_import_rows.some((r) => r.response_id === args.p_response_id && r.linked_uir_id)
    ) {
      return { data: 'response_in_use', error: null }
    }
    const link = db.tables.mcdo_form_import_rows.find((r) => r.import_id === args.p_import_id && r.response_id === args.p_response_id)
    if (!link) return { data: 'unknown_import_row', error: null }
    const resolving = row.state === 'uncertain'
    const kind = resolving ? 'import_resolved' : 'duplicate'
    if (resolving) Object.assign(row, { state: 'sent', response_id: args.p_response_id, sent_at: 'now' })
    else Object.assign(row, { state: 'skipped_duplicate', duplicate_response_id: args.p_response_id })
    db.tables.mcdo_receipts.push({ response_id: args.p_response_id, uir_id: args.p_uir, source: kind })
    Object.assign(link, { linked_uir_id: args.p_uir, link_kind: kind })
    if (row.chain_group) db.dirtied.push(row.chain_group)
    return { data: 'ok', error: null }
  },
}

type Facts = { storeCode: string; colour: string; type: string }
let facts: Map<string, Facts>
const loader = {
  uirFacts: async (ids: string[]) =>
    new Map(
      ids
        .filter((i) => facts.has(i))
        .map((i) => {
          const f = facts.get(i)!
          return [i, { uirId: i, riskCategory: f.colour, incidentType: f.type, store: f.storeCode ? { storeCode: f.storeCode } : null }]
        }),
    ),
  mappings: async () => [
    { ourColour: 'red', ourType: 'Defective Equipment', mcdoType: 'Defective CCTV System', ongoing: true, caseClosed: false, active: true },
    { ourColour: 'yellow', ourType: 'Theft', mcdoType: 'Theft Incident', ongoing: false, caseClosed: false, active: true },
  ],
}
const deps = () => ({ client: client as any, loader: loader as any })

const U1 = '10000000-0000-4000-8000-000000000001'
const U2 = '10000000-0000-4000-8000-000000000002'
const U3 = '10000000-0000-4000-8000-000000000003'
const U4 = '10000000-0000-4000-8000-000000000004'

const send = (uir: string, state: string, over: Row = {}): Row => ({
  uir_id: uir, state, input_rev: 1, incident_day: '2026-10-05', chain_group: null, override_mcdo_type: null, ...over,
})
const wbRow = (importId: string, id: string, store: string, day: string, type: string | null, agency = 'EAGLEWATCH'): Row => ({
  import_id: importId, response_id: id, store_number: store, date_reported: day, when_date: null, mcdo_type: type, agency, linked_uir_id: null, link_kind: null,
})

beforeEach(() => {
  db.rpcs = []
  db.directWrites = []
  db.dirtied = []
  db.beforeTransition = null
  facts = new Map([
    [U1, { storeCode: '101', colour: 'red', type: 'Defective Equipment' }],
    [U2, { storeCode: '102', colour: 'yellow', type: 'Theft' }],
    [U3, { storeCode: '103', colour: 'yellow', type: 'Theft' }],
    [U4, { storeCode: '104', colour: 'yellow', type: 'Theft' }],
  ])
  db.tables = {
    uir_mcdo_sends: [
      send(U1, 'queued', { chain_group: 'g-101' }),
      send(U2, 'uncertain'),
      send(U3, 'sent'),
      send(U4, 'not_eligible'),
    ],
    mcdo_receipts: [],
    mcdo_form_import_rows: [
      wbRow(IMPORT_A, '9001', '101', '2026-10-05', 'Defective CCTV System'),
      wbRow(IMPORT_A, '9002', '102', '2026-10-05', 'Theft Incident'),
      wbRow(IMPORT_A, '9003', '777', '2026-10-05', 'Theft Incident'),
      wbRow(IMPORT_A, '9100', '101', '2026-10-05', 'Defective CCTV System', 'OTHER GUARDS INC'),
    ],
  }
})

describe('applyImport', () => {
  it('skips an unlocked duplicate, resolves an uncertain one, dirties the chain and reports the match rate', async () => {
    const s = await applyImport(IMPORT_A, ACTOR, deps())

    expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U1)).toMatchObject({ state: 'skipped_duplicate', duplicate_response_id: '9001' })
    expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U2)).toMatchObject({ state: 'sent', response_id: '9002' })
    expect(db.tables.mcdo_receipts).toEqual([
      expect.objectContaining({ response_id: '9001', uir_id: U1, source: 'duplicate' }),
      expect.objectContaining({ response_id: '9002', uir_id: U2, source: 'import_resolved' }),
    ])
    expect(db.dirtied).toEqual(['g-101'])
    const t1 = db.rpcs.find((r) => r.args.p_uir === U1)!
    expect(t1.fn).toBe('mcdo_import_apply_match')
    expect(t1.args).toMatchObject({ p_expected_state: 'queued', p_expected_input_rev: 1, p_response_id: '9001', p_import_id: IMPORT_A, p_actor: ACTOR, p_source: 'import' })
    // the receipt, the link, the chain mark and the state change all live in the RPC: no direct writes remain
    expect(db.directWrites).toEqual([])
    expect(db.rpcs.map((r) => r.fn)).toEqual(['mcdo_import_apply_match', 'mcdo_import_apply_match'])
    expect(db.tables.mcdo_form_import_rows.filter((r) => r.linked_uir_id).map((r) => [r.response_id, r.link_kind])).toEqual([
      ['9001', 'duplicate'],
      ['9002', 'import_resolved'],
    ])
    // 3 EAGLEWATCH rows (the other agency's row is out of scope), 2 matched, 1 with no candidate
    expect(s).toMatchObject({ eaglewatchRows: 3, matchedRows: 2, skippedAsDuplicate: 1, resolvedUncertain: 1, unmatched: 1, ours: 0, stale: 0, failed: 0, totalRows: 4, matchRatePct: 66.7 })
  })

  it('leaves a row that became sent between load and write untouched', async () => {
    db.beforeTransition = (uir) => {
      if (uir === U1) {
        const r = db.tables.uir_mcdo_sends.find((x) => x.uir_id === U1)!
        r.state = 'sent'
        r.response_id = 'live-1'
      }
    }
    const s = await applyImport(IMPORT_A, ACTOR, deps())
    expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U1)).toMatchObject({ state: 'sent', response_id: 'live-1' })
    expect(db.tables.mcdo_receipts.some((r) => r.uir_id === U1)).toBe(false)
    expect(db.dirtied).toHaveLength(0)
    expect(db.tables.mcdo_form_import_rows.find((r) => r.response_id === '9001')!.linked_uir_id).toBeNull()
    expect(s.stale).toBe(1)
    expect(s.skippedAsDuplicate).toBe(0)
  })

  it('applies the same file twice with no new RPC calls', async () => {
    await applyImport(IMPORT_A, ACTOR, deps())
    db.tables.mcdo_form_import_rows.push(...db.tables.mcdo_form_import_rows.filter((r) => r.import_id === IMPORT_A).map((r) => ({ ...r, import_id: IMPORT_B, linked_uir_id: null, link_kind: null })))
    db.rpcs = []
    const s = await applyImport(IMPORT_B, ACTOR, deps())
    expect(db.rpcs).toHaveLength(0)
    expect(db.tables.mcdo_receipts).toHaveLength(2)
    expect(s).toMatchObject({ skippedAsDuplicate: 0, resolvedUncertain: 0, ours: 2, matchedRows: 2, unmatched: 1 })
  })

  it('a taken-over import (the dead worker already linked some rows of THIS import) still counts them as matched', async () => {
    // The dead worker applied U1's match (state, receipt and link all landed in its RPC transaction) and died before U2.
    await applyImport(IMPORT_A, ACTOR, deps())
    const u2 = db.tables.uir_mcdo_sends.find((r) => r.uir_id === U2)!
    Object.assign(u2, { state: 'uncertain', response_id: null, sent_at: null })
    db.tables.mcdo_receipts = db.tables.mcdo_receipts.filter((r) => r.uir_id !== U2)
    Object.assign(db.tables.mcdo_form_import_rows.find((r) => r.response_id === '9002')!, { linked_uir_id: null, link_kind: null })
    db.rpcs = []

    const s = await applyImport(IMPORT_A, ACTOR, deps())
    expect(db.rpcs.map((r) => r.args.p_uir)).toEqual([U2]) // only the unfinished match is applied again
    expect(s.resolvedUncertain).toBe(1)
    // 3 EAGLEWATCH rows: 9001 done by the dead worker (counted), 9002 applied now, 9003 unmatched: 2 of 3, same as one clean run
    expect(s).toMatchObject({ eaglewatchRows: 3, matchedRows: 2, unmatched: 1, matchRatePct: 66.7 })
  })

  it('counts responses that appeared in mcdo_receipts between two imports as ours', async () => {
    await applyImport(IMPORT_A, ACTOR, deps())
    // our sender posted U3 after the first import; the next workbook now holds that response
    db.tables.mcdo_receipts.push({ response_id: '9300', uir_id: U3, source: 'sent' })
    db.tables.mcdo_form_import_rows.push(
      wbRow(IMPORT_B, '9300', '103', '2026-10-05', 'Theft Incident'),
      wbRow(IMPORT_B, '9001', '101', '2026-10-05', 'Defective CCTV System'),
    )
    db.rpcs = []
    const s = await applyImport(IMPORT_B, ACTOR, deps())
    expect(db.rpcs).toHaveLength(0)
    expect(s.ours).toBe(2) // 9300 (sent) + 9001 (receipt written by import A)
    expect(s.matchedRows).toBe(2)
    expect(s.eaglewatchRows).toBe(2)
    expect(s.matchRatePct).toBe(100)
  })

  it('skips a candidate with no resolvable type or store, and never touches locked or ineligible rows', async () => {
    facts.delete(U1)
    const s = await applyImport(IMPORT_A, ACTOR, deps())
    expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U1)!.state).toBe('queued')
    expect(s.skippedAsDuplicate).toBe(0)
    expect(s.resolvedUncertain).toBe(1)
  })

  it('uses the admin override type over the mapping when matching', async () => {
    db.tables.uir_mcdo_sends.find((r) => r.uir_id === U2)!.override_mcdo_type = 'Other Type'
    db.tables.mcdo_form_import_rows.find((r) => r.response_id === '9002')!.mcdo_type = 'Other Type'
    const s = await applyImport(IMPORT_A, ACTOR, deps())
    expect(s.resolvedUncertain).toBe(1)
  })

  it('counts a refusal that changed nothing (receipt appeared since the read) as stale, not failed', async () => {
    db.beforeTransition = (uir) => {
      if (uir === U1) db.tables.mcdo_receipts.push({ response_id: 'live-9', uir_id: U1, source: 'sent' })
    }
    const s = await applyImport(IMPORT_A, ACTOR, deps())
    expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U1)!.state).toBe('queued')
    expect(s).toMatchObject({ stale: 1, failed: 0, skippedAsDuplicate: 0, resolvedUncertain: 1 })
  })

  it('counts a pair an admin cleared (pair_rejected) as stale, not failed (failure caught: every later cumulative import reports the cleared pair as a failure)', async () => {
    const orig = client.rpc
    client.rpc = async (fn: string, args: any) => (args.p_uir === U1 ? { data: 'pair_rejected', error: null } : orig(fn, args))
    try {
      const s = await applyImport(IMPORT_A, ACTOR, deps())
      expect(s).toMatchObject({ failed: 0, stale: 1 })
      expect(db.tables.uir_mcdo_sends.find((r) => r.uir_id === U1)!.state).toBe('queued')
    } finally {
      client.rpc = orig
    }
  })

  it('counts an RPC error or an unknown refusal as failed and applies nothing else for that match', async () => {
    const orig = client.rpc
    client.rpc = async (fn: string, args: any) =>
      args.p_uir === U1 ? { data: null, error: { code: '40P01' } } : args.p_uir === U2 ? { data: 'unknown_import_row', error: null } : orig(fn, args)
    try {
      const s = await applyImport(IMPORT_A, ACTOR, deps())
      expect(s).toMatchObject({ failed: 2, stale: 0, skippedAsDuplicate: 0, resolvedUncertain: 0 })
      expect(db.tables.mcdo_receipts).toEqual([])
    } finally {
      client.rpc = orig
    }
  })
})
