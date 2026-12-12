import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ admin: vi.fn(), notifyAdmins: vi.fn(), employeeNames: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.admin }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/employees/login-employee-names', () => ({ employeeNamesByLogin: m.employeeNames }))
import { emitSaShiftChange } from './notify'

const ARGS = { detachmentId: 'det-1', changedBy: 'sa-1', shift: 'ds' as const, start: '07:00', end: '19:00' }

function admin(rows: { detachments?: unknown; profiles?: unknown }, errTable?: string) {
  return {
    from: (t: 'detachments' | 'profiles') => {
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.maybeSingle = async () => (t === errTable ? { data: null, error: { code: 'XX000' } } : { data: rows[t] ?? null, error: null })
      return q
    },
  }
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
