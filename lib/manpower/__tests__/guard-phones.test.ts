import { describe, expect, it, vi } from 'vitest'
import {
  loadSlotPhones, loadTempOutPhones, loadSlotHistoryPhones, loadManpowerPhones, withSlotPhones, withTempOutPhones, slotPhoneKey,
} from '../guard-phones'
import { guardNameLabel, historySideLabel, NO_NAME_LABEL } from '../guard-name'

type Row = Record<string, unknown>

/** A fake supabase client whose rpc() builder honours .order() and .range() the way PostgREST does. */
function fakeClient(tables: Record<string, Row[] | { error: string }>, calls: Array<{ fn: string; args: unknown; order: string[]; range: [number, number] }> = []) {
  return {
    calls,
    rpc(fn: string, args?: Record<string, unknown>) {
      const t = tables[fn]
      const call = { fn, args, order: [] as string[], range: [0, 0] as [number, number] }
      calls.push(call)
      const builder = {
        order(col: string) { call.order.push(col); return builder },
        range(from: number, to: number) { call.range = [from, to]; return builder },
        then(resolve: (v: { data: Row[] | null; error: unknown }) => unknown) {
          if (t && !Array.isArray(t)) return resolve({ data: null, error: { message: 'boom' } })
          const rows = (t ?? []) as Row[]
          return resolve({ data: rows.slice(call.range[0], call.range[1] + 1), error: null })
        },
      }
      return builder
    },
  }
}

describe('loadSlotPhones', () => {
  it('calls the RPC with the detachment ids, orders by detachment_id then slot_number, keys by detachment:slot', async () => {
    const c = fakeClient({ branch_guard_slot_phones: [{ detachment_id: 'd1', slot_number: 2, guard_phone: '0917' }] })
    const r = await loadSlotPhones(c, ['d1', 'd2'])
    expect(r.failed).toBe(false)
    expect(r.phones.get('d1:2')).toBe('0917')
    expect(c.calls[0]).toMatchObject({ fn: 'branch_guard_slot_phones', args: { p_detachment_ids: ['d1', 'd2'] }, order: ['detachment_id', 'slot_number'] })
  })

  it('passes null for "every slot" and pages across more than 1,000 rows until a short page', async () => {
    const rows = Array.from({ length: 2300 }, (_, i) => ({ detachment_id: `d${Math.floor(i / 5)}`, slot_number: (i % 5) + 1, guard_phone: `p${i}` }))
    const c = fakeClient({ branch_guard_slot_phones: rows })
    const r = await loadSlotPhones(c)
    expect(r.phones.size).toBe(2300)
    expect(c.calls.map((x) => x.range)).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    expect(c.calls[0].args).toEqual({ p_detachment_ids: null })
  })

  it('an empty answer (caller outside the gate) is no phones, not a failure', async () => {
    const r = await loadSlotPhones(fakeClient({ branch_guard_slot_phones: [] }), ['d1'])
    expect(r).toEqual({ phones: new Map(), failed: false })
  })

  it('an RPC error is failed:true with an empty map and a constant log line', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadSlotPhones(fakeClient({ branch_guard_slot_phones: { error: 'x' } }))
    expect(r.failed).toBe(true)
    expect(r.phones.size).toBe(0)
    expect(spy).toHaveBeenCalledWith('[guard-phones] phone read failed')
    spy.mockRestore()
  })

  it('a rejected call is failed:true too', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadSlotPhones({ rpc: () => { throw new Error('network') } })
    expect(r.failed).toBe(true)
    spy.mockRestore()
  })
})

describe('loadTempOutPhones', () => {
  it('orders by id and keys by row id', async () => {
    const c = fakeClient({ temp_out_guard_phones: [{ id: 't1', guard_phone: '0918' }] })
    const r = await loadTempOutPhones(c)
    expect(r.phones.get('t1')).toBe('0918')
    expect(c.calls[0]).toMatchObject({ fn: 'temp_out_guard_phones', order: ['id'] })
  })
})

describe('loadSlotHistoryPhones', () => {
  it('sends the ids, orders by id, and maps old/new phones; a line with no phones is simply absent', async () => {
    const c = fakeClient({ guard_slot_history_phones: [{ id: 'h1', old_guard_phone: '09', new_guard_phone: null }] })
    const r = await loadSlotHistoryPhones(c, ['h1', 'h2'])
    expect(r.phones.get('h1')).toEqual({ old: '09', new: null })
    expect(r.phones.has('h2')).toBe(false)
    expect(c.calls[0]).toMatchObject({ fn: 'guard_slot_history_phones', args: { p_ids: ['h1', 'h2'] }, order: ['id'] })
  })

  it('splits into windows of 1,000 ids (the function refuses more)', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `h${i}`)
    const c = fakeClient({ guard_slot_history_phones: [] })
    await loadSlotHistoryPhones(c, ids)
    expect(c.calls.map((x) => (x.args as { p_ids: string[] }).p_ids.length)).toEqual([1000, 1000, 500])
  })

  it('failed on an RPC error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadSlotHistoryPhones(fakeClient({ guard_slot_history_phones: { error: 'x' } }), ['h1'])
    expect(r.failed).toBe(true)
    spy.mockRestore()
  })
})

describe('merge helpers', () => {
  it('withSlotPhones keys on (detachment_id, slot_number); a slot with a name but no phone stays visible with null', () => {
    const rows = [
      { detachment_id: 'd1', slot_number: 1, guard_name: 'Juan' },
      { detachment_id: 'd1', slot_number: 2, guard_name: 'Pedro' },
    ]
    const out = withSlotPhones(rows, new Map([[slotPhoneKey('d1', 1), '0917']]))
    expect(out).toEqual([
      { detachment_id: 'd1', slot_number: 1, guard_name: 'Juan', guard_phone: '0917' },
      { detachment_id: 'd1', slot_number: 2, guard_name: 'Pedro', guard_phone: null },
    ])
  })

  it('withTempOutPhones keys on id', () => {
    expect(withTempOutPhones([{ id: 't1' }, { id: 't2' }], new Map([['t2', '09']]))).toEqual([
      { id: 't1', guard_phone: null }, { id: 't2', guard_phone: '09' },
    ])
  })
})

describe('guardNameLabel', () => {
  it('shows (no name) for NULL / blank and the trimmed name otherwise', () => {
    expect(guardNameLabel(null)).toBe(NO_NAME_LABEL)
    expect(guardNameLabel(undefined)).toBe('(no name)')
    expect(guardNameLabel('   ')).toBe('(no name)')
    expect(guardNameLabel(' Juan ')).toBe('Juan')
  })
})

describe('historySideLabel', () => {
  it('stored name, else (no name) for a phone-only side, else the em dash for an empty side', () => {
    expect(historySideLabel(' Ana ', null)).toBe('Ana')
    expect(historySideLabel(null, '0917')).toBe('(no name)')
    expect(historySideLabel(null, null)).toBe('—')
  })

  it('phones unavailable: a blank name on a side that holds someone is (no name), not "nobody there"', () => {
    // assign: the OLD side is empty; remove: the NEW side is empty; reassign / swap: both sides hold someone.
    expect(historySideLabel(null, null, { phonesUnavailable: true, sideEmpty: false })).toBe('(no name)')
    expect(historySideLabel(null, null, { phonesUnavailable: true, sideEmpty: true })).toBe('—')
    expect(historySideLabel('Ana', null, { phonesUnavailable: true, sideEmpty: false })).toBe('Ana')
    expect(historySideLabel(null, null, { phonesUnavailable: false, sideEmpty: false })).toBe('—')
  })
})

describe('loadManpowerPhones (the stores / SA manpower page loader)', () => {
  it('returns both maps keyed for the merge helpers, with one failure flag', async () => {
    const c = fakeClient({
      branch_guard_slot_phones: [{ detachment_id: 'd1', slot_number: 3, guard_phone: '0917' }],
      temp_out_guard_phones: [{ id: 't1', guard_phone: '0918' }],
    })
    const r = await loadManpowerPhones(c)
    expect(r.failed).toBe(false)
    expect(r.slotPhones.get(slotPhoneKey('d1', 3))).toBe('0917')
    expect(r.tempOutPhones.get('t1')).toBe('0918')
  })

  it.each(['branch_guard_slot_phones', 'temp_out_guard_phones'])('either read failing (%s) flags failed so the page shows "unknown", not "no phone"', async (fn) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadManpowerPhones(fakeClient({ branch_guard_slot_phones: [], temp_out_guard_phones: [], [fn]: { error: 'x' } }))
    expect(r.failed).toBe(true)
    spy.mockRestore()
  })
})
