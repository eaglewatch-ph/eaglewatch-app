import { beforeEach, describe, expect, it, vi } from 'vitest'

// The guard picker's numbers come from the guard_picker_phones RPC on the CALLER's own session client (#2448, owner decision E): the
// database decides, in the statement that reads the number, which guards the caller may see a number for. The loader hands it no client
// list and never uses the service role, so a number the database withheld (an assignment revoked, a guard transferred) cannot reappear.

const m = vi.hoisted(() => ({ rows: [] as unknown[], rpcCalls: [] as Array<{ fn: string; args: unknown }>, rpcResult: { data: [] as unknown[], error: null as unknown } }))

import { loadGuardOptions } from '../guard-options-loader'

function fakeSupabase() {
  let served = false
  const q: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'not', 'order']) q[k] = () => q
  q.range = async () => {
    if (served) return { data: [], error: null }
    served = true
    return { data: m.rows, error: null }
  }
  const rpc = (fn: string, args: unknown) => {
    m.rpcCalls.push({ fn, args })
    const b: Record<string, unknown> = {
      order: () => b,
      range: () => b,
      then: (res: (v: unknown) => unknown) => Promise.resolve(m.rpcResult).then(res),
    }
    return b
  }
  return { from: () => q, rpc } as never
}

const guard = (id: string, det: { name: string } | null) => ({ id, full_name: `Guard ${id}`, guard_code: null, detachments: det })

beforeEach(() => {
  m.rpcCalls = []
  m.rows = [guard('gx', { name: 'Store X' }), guard('gy', { name: 'Store Y' }), guard('gn', null)]
  m.rpcResult = { data: [{ employee_id: 'gx', contact_number: '09000000001' }], error: null }
})

describe('loadGuardOptions phones', () => {
  it('a guard carries a number only when the database returned one for the caller; the rest show none', async () => {
    const { options, pickerPhonesFailed } = await loadGuardOptions(fakeSupabase())
    expect(options.map((o) => [o.id, o.phone])).toEqual([['gx', '09000000001'], ['gy', null], ['gn', null]])
    expect(pickerPhonesFailed).toBe(false)
    expect(m.rpcCalls).toEqual([{ fn: 'guard_picker_phones', args: { p_employee_id: null } }])
  })

  it('a failed number read still shows the picker, with no numbers', async () => {
    m.rpcResult = { data: null as never, error: { message: 'boom' } }
    const { options, pickerPhonesFailed } = await loadGuardOptions(fakeSupabase())
    expect(options.map((o) => o.id)).toEqual(['gx', 'gy', 'gn'])
    expect(options.every((o) => o.phone === null)).toBe(true)
    // The encoder must be told the number hint is down, not left to read null phones as "no owner"
    expect(pickerPhonesFailed).toBe(true)
  })
})

describe('loadGuardOptions guard list', () => {
  // A lost list used to look like "no such guard" in the picker.
  it('a failed guard read sets rosterFailed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const supabase = fakeSupabase() as unknown as { from: () => { range: () => Promise<unknown> } }
    supabase.from().range = async () => ({ data: null, error: { message: 'boom', code: '57014' } })
    const { options, rosterFailed } = await loadGuardOptions(supabase as never)
    expect(options).toEqual([])
    expect(rosterFailed).toBe(true)
  })

  it('a normal read does not', async () => {
    expect((await loadGuardOptions(fakeSupabase())).rosterFailed).toBe(false)
  })
})
