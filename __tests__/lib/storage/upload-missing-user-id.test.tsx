// Issue #1940: a user id that is PASSED but empty must fail CLOSED across the upload stack (no request, retryable
// failure, one `missing_user_id` tag), never silently switch the account check off or write to `<folder>//...`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

const getSession = vi.fn(async () => ({ data: { session: { access_token: 'tok', user: { id: 'u1' } } } }))
const storageUpload = vi.fn()
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession },
    storage: { from: () => ({ upload: storageUpload, getPublicUrl: (p: string) => ({ data: { publicUrl: `https://x/${p}` } }) }) },
  }),
}))
const { captureExceptionLazy, addBreadcrumbLazy } = vi.hoisted(() => ({ captureExceptionLazy: vi.fn(async () => {}), addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy, addBreadcrumbLazy }))
vi.mock('@/lib/compress-image', () => ({ compressImage: async (f: File) => f }))

import { uploadPhotoDirect } from '@/lib/storage/upload-photo'
import { uploadWithProgress, MISSING_USER_ID_MESSAGE } from '@/lib/storage/upload-photo-xhr'
import { fetchServerToken, resetUploadTokenState } from '@/lib/storage/upload-token-client'
import { useEagerUploads } from '@/lib/storage/use-eager-uploads'
import { _resetUploadRecoveryReportForTests } from '@/lib/monitoring/report-upload-recovery'
import { _resetAuthLockHangForTests } from '@/lib/supabase/auth-lock-health'

const fetchSpy = vi.fn()
const xhrCtor = vi.fn()
class FakeXHR { constructor() { xhrCtor() } open() {} setRequestHeader() {} send() {} abort() {} upload = {} }
const jpg = () => new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' })
const tags = () => captureExceptionLazy.mock.calls.map((c) => ((c as unknown as [Error, { tags: { upload_recovery: string } }])[1]).tags.upload_recovery)

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://proj.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon'
  vi.clearAllMocks()
  _resetUploadRecoveryReportForTests(); _resetAuthLockHangForTests(); resetUploadTokenState()
  vi.stubGlobal('fetch', fetchSpy)
  vi.stubGlobal('XMLHttpRequest', FakeXHR as unknown as typeof XMLHttpRequest)
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:x', revokeObjectURL: () => {} })
})
afterEach(() => { vi.unstubAllGlobals() })

const noNetwork = () => {
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(xhrCtor).not.toHaveBeenCalled()
  expect(storageUpload).not.toHaveBeenCalled()
  expect(getSession).not.toHaveBeenCalled()
}

describe('uploadPhotoDirect with a blank id', () => {
  it.each([['empty', ''], ['whitespace', '   ']])('userId %s: no request, retryable failure, tag reported', async (_n, id) => {
    const res = await uploadPhotoDirect(jpg(), id, 'uir')
    expect(res).toEqual({ ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true })
    noNetwork()
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'fallback:missing-user-id')
  })
  it('userId undefined (type hole / cast): refused like an empty one, no request', async () => {
    const res = await uploadPhotoDirect(jpg(), undefined as unknown as string, 'uir')
    expect(res).toEqual({ ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true })
    noNetwork()
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'fallback:missing-user-id')
  })
  it('expectedUserId passed but empty: no request, even with a real folder user', async () => {
    const res = await uploadPhotoDirect(jpg(), 'u1', 'uir', 'photos', '')
    expect(res).toMatchObject({ ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true })
    noNetwork()
  })
  it('expectedUserId omitted on purpose still uploads', async () => {
    storageUpload.mockResolvedValueOnce({ error: null })
    const res = await uploadPhotoDirect(jpg(), 'u1', 'uir')
    expect(res).toMatchObject({ ok: true })
    expect(tags()).toEqual([])
  })
  it('reports the tag only once per page load', async () => {
    await uploadPhotoDirect(jpg(), '', 'uir')
    await uploadPhotoDirect(jpg(), '', 'uir')
    expect(tags()).toEqual(['missing_user_id'])
  })
})

describe('uploadWithProgress with expectedUserId passed but empty', () => {
  it.each([['empty', ''], ['whitespace', ' ']])('%s: no token lookup, no XHR, retryable failure, tag reported', async (_n, id) => {
    const res = await uploadWithProgress(jpg(), { bucket: 'photos', path: 'uir/x.jpg', expectedUserId: id })
    expect(res).toEqual({ ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true })
    noNetwork()
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'getsession:missing-user-id')
  })
  it('expectedUserId omitted on purpose keeps working', async () => {
    const p = uploadWithProgress(jpg(), { bucket: 'photos', path: 'uir/x.jpg' })
    await new Promise((r) => setTimeout(r, 0))
    expect(xhrCtor).toHaveBeenCalledTimes(1)
    void p
  })
})

describe('fetchServerToken with an empty expected id', () => {
  it('makes no request and reports the tag', async () => {
    expect(await fetchServerToken(undefined, '')).toBe('failed')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'server:missing-user-id')
  })
})

describe('useEagerUploads with an empty userId', () => {
  it('userId undefined (type hole / cast): no upload, no "undefined" path, retryable error tile', async () => {
    const { result } = renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'uir', userId: undefined as unknown as string }))
    await act(async () => { result.current.addFiles([jpg()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0]).toMatchObject({ error: MISSING_USER_ID_MESSAGE, errorCode: 'signin' })
    noNetwork()
    expect(JSON.stringify(xhrCtor.mock.calls) + JSON.stringify(fetchSpy.mock.calls) + JSON.stringify(storageUpload.mock.calls)).not.toContain('undefined')
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'hook:missing-user-id')
  })
  it('uploads nothing and leaves a retryable error tile', async () => {
    const { result } = renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'uir', userId: '' }))
    await act(async () => { result.current.addFiles([jpg()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0]).toMatchObject({ error: MISSING_USER_ID_MESSAGE, errorCode: 'signin' })
    expect(result.current.hasError).toBe(true)
    noNetwork()
    expect(tags()).toEqual(['missing_user_id'])
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'hook:missing-user-id')
  })
})
