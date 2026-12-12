import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const inMock = vi.fn()
const hasAdmin = vi.fn(() => true)
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => hasAdmin(),
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: inMock }) }) }),
}))

import { readSharingSettingRows } from './sharing-settings-core'

const KEYS = ['uir.public_sharing_enabled', 'uir.public_sharing_min_role'] as const

describe('readSharingSettingRows', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    inMock.mockReset(); hasAdmin.mockReturnValue(true)
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { errSpy.mockRestore() })

  it('SA caller sees the admin-set values (service-role read, not user RLS)', async () => {
    inMock.mockResolvedValue({ data: [
      { key: KEYS[0], value: 'false' }, { key: KEYS[1], value: 'admin' },
    ], error: null })
    expect(await readSharingSettingRows(KEYS)).toEqual({ [KEYS[0]]: 'false', [KEYS[1]]: 'admin' })
    expect(errSpy).not.toHaveBeenCalled()
  })
  it('absent rows are an empty map (defaults apply), not a failure', async () => {
    inMock.mockResolvedValue({ data: [], error: null })
    expect(await readSharingSettingRows(KEYS)).toEqual({})
    expect(errSpy).not.toHaveBeenCalled()
  })
  it('fails closed on error', async () => {
    inMock.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await readSharingSettingRows(KEYS)).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[sharing-settings] read failed', 'boom')
  })
  it('fails closed on non-array data with no error', async () => {
    inMock.mockResolvedValue({ data: null, error: null })
    expect(await readSharingSettingRows(KEYS)).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[sharing-settings] read failed', 'non-array data')
  })
  it('fails closed when the query throws', async () => {
    inMock.mockRejectedValue(new Error('network'))
    expect(await readSharingSettingRows(KEYS)).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[sharing-settings] read failed', 'Error: network')
  })
  it('fails closed when admin client is unavailable', async () => {
    hasAdmin.mockReturnValue(false)
    expect(await readSharingSettingRows(KEYS)).toBeNull()
    expect(inMock).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith('[sharing-settings] read failed', 'no service-role client')
  })
})

// A SEPARATE describe that loads the module fresh (vi.resetModules + dynamic
// import), so the per-process throttle state never leaks from the static import
// above into these cases or vice versa.
describe('public-page throttle', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    inMock.mockReset(); hasAdmin.mockReturnValue(true)
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.resetModules()
  })
  afterEach(() => { errSpy.mockRestore() })

  it('publicPage: two back-to-back failures log once', async () => {
    inMock.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const { readSharingSettingRows: read } = await import('./sharing-settings-core')
    expect(await read(KEYS, { publicPage: true })).toBeNull()
    expect(await read(KEYS, { publicPage: true })).toBeNull()
    expect(errSpy).toHaveBeenCalledTimes(1)
    expect(errSpy).toHaveBeenCalledWith('[sharing-settings] read failed', 'boom')
  })
  it('non-public path stays unthrottled: every failure logs', async () => {
    inMock.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const { readSharingSettingRows: read } = await import('./sharing-settings-core')
    await read(KEYS); await read(KEYS)
    expect(errSpy).toHaveBeenCalledTimes(2)
  })
})
