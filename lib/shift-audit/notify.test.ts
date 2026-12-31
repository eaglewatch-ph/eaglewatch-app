import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ admin: vi.fn(), notifyAdmins: vi.fn(), employeeNames: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.admin }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/employees/login-employee-names', () => ({ employeeNamesByLogin: m.employeeNames }))
import { emitSaShiftChange } from './notify'

const ARGS = { detachmentId: 'det-1', changedBy: 'sa-1', shift: 'ds' as const, start: '07:00', end: '19:00' }

function admin(rows: { detachments?: unknown; profiles?: unknown; idof_entries?: Record<string, unknown>[] }, errTable?: string) {
  return {
    from: (t: 'detachments' | 'profiles' | 'idof_entries') => {
      let ids: string[] = []
      const q: Record<string, unknown> = {}
      for (const chained of ['select', 'eq', 'lte', 'or', 'order']) q[chained] = () => q
      q.in = (_col: string, v: string[]) => { ids = v; return q }
      q.range = async () => (t === errTable
        ? { data: null, error: { code: 'XX000' } }
        : { data: (rows.idof_entries ?? []).filter((r) => ids.includes(r.detachment_id as string)), error: null })
      q.maybeSingle = async () => (t === errTable ? { data: null, error: { code: 'XX000' } } : { data: rows[t] ?? null, error: null })
      return q
    },
  }
}

/** One permanent order line with a post every day on one shift. */
function order(hours: number, shift: 'ds' | 'ns' = 'ds') {
  const counts = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [`${d}_${shift}_count`, 1]))
  return {
    id: `o-${shift}-${hours}`, detachment_id: 'det-1', post_type: 'permanent', request_type: 'increase',
    start_date: '2020-01-01', end_date: null, hours_per_day: hours, ...counts,
  }
}

/** The body sent for one save against these order lines. */
async function bodyWith(lines: ReturnType<typeof order>[], args: Partial<Parameters<typeof emitSaShiftChange>[0]> = {}) {
  m.admin.mockReturnValue(admin({ detachments: { name: 'Omega Ortigas' }, profiles: { full_name: 'Sally SA' }, idof_entries: lines }))
  await emitSaShiftChange({ ...ARGS, ...args })
  return m.notifyAdmins.mock.calls.at(-1)![0].body as string
}

beforeEach(() => {
  vi.clearAllMocks()
  m.notifyAdmins.mockResolvedValue(undefined)
  m.employeeNames.mockResolvedValue(new Map())
  m.admin.mockReturnValue(admin({ detachments: { name: 'Omega Ortigas' }, profiles: { full_name: 'Sally SA', email: 's@x.test' } }))
})

describe('emitSaShiftChange', () => {
  it('notifies admins with this call\'s own times and the deep-link payload', async () => {
    await emitSaShiftChange(ARGS)
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const [input, ctx] = m.notifyAdmins.mock.calls[0]
    expect(input).toMatchObject({
      type: 'detachment.shift_time_changed', priority: 'low', detachmentId: 'det-1', resourceType: 'detachment', resourceId: 'det-1',
      title: 'Shift time changed',
      body: 'Sally SA saved the day shift at Omega Ortigas as 07:00–19:00.',
      payload: { detachment_id: 'det-1', shift: 'ds', start: '07:00', end: '19:00' },
    })
    expect(ctx).toEqual({ detachmentId: 'det-1' })
  })

  it('prefers the linked employee name, trims seconds, and words the night shift', async () => {
    m.employeeNames.mockResolvedValue(new Map([['sa-1', 'Santos, Sally']]))
    await emitSaShiftChange({ ...ARGS, shift: 'ns', start: '19:00:00', end: '07:00:00' })
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe('Santos, Sally saved the night shift at Omega Ortigas as 19:00–07:00.')
  })

  it('renders a null time as "not set" and a fully cleared shift as cleared', async () => {
    await emitSaShiftChange({ ...ARGS, start: null })
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe('Sally SA saved the day shift at Omega Ortigas as not set–19:00.')
    await emitSaShiftChange({ ...ARGS, start: null, end: null })
    expect(m.notifyAdmins.mock.calls[1][0].body).toBe('Sally SA cleared the day shift at Omega Ortigas.')
    expect(m.notifyAdmins.mock.calls[1][0].payload).toMatchObject({ start: null, end: null })
  })

  it('two overlapping calls produce two notices, each with its own times', async () => {
    await Promise.all([
      emitSaShiftChange({ ...ARGS, start: '07:00', end: '19:00' }),
      emitSaShiftChange({ ...ARGS, start: '08:00', end: '20:00' }),
    ])
    expect(m.notifyAdmins).toHaveBeenCalledTimes(2)
    const bodies = m.notifyAdmins.mock.calls.map((c) => c[0].body as string).sort()
    expect(bodies[0]).toContain('as 07:00–19:00')
    expect(bodies[1]).toContain('as 08:00–20:00')
  })

  it('a failed name read still sends one notice with fallback wording and logs a constant message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.admin.mockReturnValue(admin({}, 'profiles'))
    await emitSaShiftChange(ARGS)
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe('An SA saved the day shift at a detachment as 07:00–19:00.')
    expect(spy).toHaveBeenCalledWith('[shift-notify] changer lookup failed', expect.objectContaining({ userId: 'sa-1' }))
    expect(spy).not.toHaveBeenCalledWith('[shift-notify] detachment lookup failed', expect.anything())
    spy.mockRestore()
  })

  it('never prints the changer\'s email: with no names it says "An SA"', async () => {
    m.admin.mockReturnValue(admin({ detachments: { name: 'Omega Ortigas' }, profiles: { full_name: '  ', email: 'sally@x.test' } }))
    await emitSaShiftChange(ARGS)
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe('An SA saved the day shift at Omega Ortigas as 07:00–19:00.')
  })

  it('a failed detachment read falls back to "a detachment" and logs', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.admin.mockReturnValue(admin({ profiles: { full_name: 'Sally SA' } }, 'detachments'))
    await emitSaShiftChange(ARGS)
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe('Sally SA saved the day shift at a detachment as 07:00–19:00.')
    expect(spy).toHaveBeenCalledWith('[shift-notify] detachment lookup failed', expect.objectContaining({ detachmentId: 'det-1' }))
    spy.mockRestore()
  })

  it('a failed employee-name lookup falls back to the profile name and logs', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.employeeNames.mockRejectedValue(new Error('chunk failed'))
    await emitSaShiftChange(ARGS)
    expect(m.notifyAdmins.mock.calls[0][0].body).toContain('Sally SA saved')
    expect(spy).toHaveBeenCalledWith('[shift-notify] employee-name lookup failed', expect.objectContaining({ userId: 'sa-1' }))
    spy.mockRestore()
  })

  it('swallows a fan-out failure (the save already committed)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.notifyAdmins.mockRejectedValue(new Error('smtp down'))
    await expect(emitSaShiftChange(ARGS)).resolves.toBeUndefined()
    expect(spy).toHaveBeenCalledWith('[shift-notify] fan-out failed', expect.objectContaining({ detachmentId: 'det-1' }))
    spy.mockRestore()
  })
})

describe('emitSaShiftChange: the window against the guard order', () => {
  const SAVED = 'Sally SA saved the day shift at Omega Ortigas as'

  it('a window shorter than the order says so; one that matches adds nothing', async () => {
    expect(await bodyWith([order(12)], { start: '07:00', end: '17:00' })).toBe(`${SAVED} 07:00–17:00. The order says 12 h, this is 10 h.`)
    expect(await bodyWith([order(12)])).toBe(`${SAVED} 07:00–19:00.`)
  })

  it('a night window is measured across midnight, against the night order only', async () => {
    const lines = [order(8), order(12, 'ns')]
    const night = 'Sally SA saved the night shift at Omega Ortigas as'
    expect(await bodyWith(lines, { shift: 'ns', start: '19:00', end: '07:00' })).toBe(`${night} 19:00–07:00.`)
    expect(await bodyWith(lines, { shift: 'ns', start: '22:00', end: '06:30' })).toBe(`${night} 22:00–06:30. The order says 12 h, this is 8.5 h.`)
  })

  it('order lines at two rates name both', async () => {
    expect(await bodyWith([order(8), order(12)])).toBe(`${SAVED} 07:00–19:00. The order says 8 h and 12 h, this is 12 h.`)
  })

  it('no order adds nothing; a cleared window states only the order', async () => {
    expect(await bodyWith([])).toBe(`${SAVED} 07:00–19:00.`)
    expect(await bodyWith([order(12)], { start: null, end: null })).toBe('Sally SA cleared the day shift at Omega Ortigas. The order says 12 h.')
  })

  it('a failed order read still sends the notice, without the sentence, and logs', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.admin.mockReturnValue(admin({ detachments: { name: 'Omega Ortigas' }, profiles: { full_name: 'Sally SA' } }, 'idof_entries'))
    await emitSaShiftChange({ ...ARGS, end: '17:00' })
    expect(m.notifyAdmins.mock.calls[0][0].body).toBe(`${SAVED} 07:00–17:00.`)
    expect(spy).toHaveBeenCalledWith('[order-hours] order read failed', expect.anything())
    spy.mockRestore()
  })
})
