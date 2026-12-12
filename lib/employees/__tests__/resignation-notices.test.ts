import { describe, expect, it, vi } from 'vitest'
import { resignationOverdueMovementHealth, runResignationNotices, runResignationOverdueMovements } from '@/lib/employees/resignation-notices'

describe('runResignationNotices', () => {
  it('#2607: passes the PHT day it was given (never a UTC slice) and maps the answer; an error answer throws so the cron marks the stage degraded', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { sent: 3, skipped: 1, failed: 0, no_hr: 2, disabled: 0 }, error: null })
    expect(await runResignationNotices({ rpc }, '2026-12-01')).toEqual({ sent: 3, skipped: 1, failed: 0, noHr: 2, disabled: 0 })
    expect(rpc).toHaveBeenCalledWith('resignation_notice_run', { p_today: '2026-12-01' })
    await expect(runResignationNotices({ rpc: vi.fn().mockResolvedValue({ data: null, error: { code: 'X' } }) }, '2026-12-01')).rejects.toThrow()
    await expect(runResignationNotices({ rpc: vi.fn().mockResolvedValue({ data: {}, error: null }) }, '2026-12-01')).rejects.toThrow()
  })
})

describe('runResignationOverdueMovements', () => {
  const answer = { filed: 2, withdrawn: 1, cancelled: 0, skipped: 3, failed: 0, no_site: 1, open_exit: 2, notices_skipped: 0, notice_failed: 0 }
  it('#2607: passes the PHT day it was given and maps the answer', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: answer, error: null })
    expect(await runResignationOverdueMovements({ rpc, from: vi.fn() }, '2026-12-01')).toEqual({
      filed: 2, withdrawn: 1, cancelled: 0, skipped: 3, failed: 0, noSite: 1, openExit: 2, noticesSkipped: 0, noticeFailed: 0,
    })
    expect(rpc).toHaveBeenCalledWith('resignation_overdue_movement_run', { p_today: '2026-12-01' })
  })
  // Between the deploy and the activation migration the public function does not exist: that must read as "not switched on", not as a failure.
  const typeRead = (data: { is_active?: boolean } | null, error: unknown = null) => {
    const eq = vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data, error }) })
    return { from: vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ eq }) }), eq }
  }
  it('a missing function (PGRST202 / 42883) is { installed: false } carrying whether the resignation_letter type is active; any other error and a malformed answer throw', async () => {
    for (const code of ['PGRST202', '42883']) {
      const rpc = vi.fn().mockResolvedValue({ data: null, error: { code } })
      const off = typeRead({ is_active: false })
      expect(await runResignationOverdueMovements({ rpc, from: off.from }, '2026-12-01')).toEqual({ installed: false, letterActive: false })
      expect(off.eq).toHaveBeenCalledWith('key', 'resignation_letter')
      expect(await runResignationOverdueMovements({ rpc, from: typeRead({ is_active: true }).from }, '2026-12-01')).toEqual({ installed: false, letterActive: true })
      expect(await runResignationOverdueMovements({ rpc, from: typeRead(null).from }, '2026-12-01')).toEqual({ installed: false, letterActive: false })
    }
    // an unreadable flag must not read as "before activation": the stage throws and the cron marks it degraded
    await expect(runResignationOverdueMovements({ rpc: vi.fn().mockResolvedValue({ data: null, error: { code: 'PGRST202' } }), from: typeRead(null, { code: 'X' }).from }, '2026-12-01')).rejects.toThrow()
    const never = typeRead({ is_active: true })
    await expect(runResignationOverdueMovements({ rpc: vi.fn().mockResolvedValue({ data: null, error: { code: '57014' } }), from: never.from }, '2026-12-01')).rejects.toThrow()
    await expect(runResignationOverdueMovements({ rpc: vi.fn().mockResolvedValue({ data: {}, error: null }), from: never.from }, '2026-12-01')).rejects.toThrow()
    expect(never.from).not.toHaveBeenCalled()
  })
  const ok = { filed: 0, withdrawn: 0, cancelled: 0, skipped: 0, failed: 0, noSite: 0, openExit: 0, noticesSkipped: 0, noticeFailed: 0 }
  it('health: a throw, a failed guard or a failed notice degrade; no-site, open-exit and not-installed are detail only (a retry fixes none of them)', () => {
    expect(resignationOverdueMovementHealth(ok, null)).toEqual({})
    expect(resignationOverdueMovementHealth(null, new Error('x'))).toEqual({ degraded: true, degraded_detail: 'resignation_movements_failed' })
    expect(resignationOverdueMovementHealth({ ...ok, failed: 1 }, null).degraded_detail).toBe('resignation_movement_errors')
    expect(resignationOverdueMovementHealth({ ...ok, noticeFailed: 1 }, null).degraded_detail).toBe('resignation_movement_notice_errors')
    expect(resignationOverdueMovementHealth({ ...ok, noSite: 2, openExit: 1 }, null)).toEqual({ detail: 'resignation_movement_no_site; resignation_movement_open_exit' })
    expect(resignationOverdueMovementHealth({ installed: false, letterActive: false }, null)).toEqual({ detail: 'resignation_movements_not_installed' })
  })
  // #2859: the filing function missing AFTER activation files nothing for anyone; a green cron would hide it
  it('health: not installed while the resignation_letter type is active is degraded', () => {
    expect(resignationOverdueMovementHealth({ installed: false, letterActive: true }, null)).toEqual({ degraded: true, degraded_detail: 'resignation_movements_not_installed' })
  })
})
