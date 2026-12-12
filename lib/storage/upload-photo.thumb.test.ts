import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const thumb = vi.hoisted(() => ({ uploadThumbBestEffort: vi.fn() }))
vi.mock('@/lib/storage/make-thumbnail', () => thumb)
const upload = vi.hoisted(() => vi.fn())
const session = vi.hoisted(() => ({ getSessionTimeBoxed: vi.fn(), GET_SESSION_TIMEOUT_MS: 4000 }))
vi.mock('@/lib/supabase/auth-lock-health', () => session)
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ storage: { from: () => ({ upload, getPublicUrl: (p: string) => ({ data: { publicUrl: `http://x/storage/v1/object/public/photos/${p}` } }) }) } }),
}))

import { uploadPhotoDirect } from './upload-photo'
import { PHOTO_TOO_LARGE_MESSAGE } from './photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE, VIDEO_TOO_LARGE_MESSAGE } from './video-bucket-limits'

const file = () => new File([new Uint8Array(10)], 'p.jpg', { type: 'image/jpeg' })

beforeEach(() => {
  thumb.uploadThumbBestEffort.mockReset().mockResolvedValue(false)
  upload.mockReset()
  session.getSessionTimeBoxed.mockReset()
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('uploadPhotoDirect + thumbnail', () => {
  it('asks for the thumbnail of the stored object after a successful upload, and the result does not wait for it', async () => {
    upload.mockResolvedValue({ error: null })
    thumb.uploadThumbBestEffort.mockReturnValue(new Promise(() => {}))   // never settles: the result must still come back
    const res = await uploadPhotoDirect(file(), 'u1', 'guard-soundoffs')
    expect(res.ok).toBe(true)
    expect(thumb.uploadThumbBestEffort).toHaveBeenCalledTimes(1)
    const [, bucket, path] = thumb.uploadThumbBestEffort.mock.calls[0]
    expect(bucket).toBe('photos')
    expect(path).toMatch(/^guard-soundoffs\/u1\/\d+-[a-z0-9]+\.jpg$/)
    expect(res.ok && res.url.endsWith(path)).toBe(true)
    expect(thumb.uploadThumbBestEffort.mock.calls[0][3]).toEqual({})   // tokenless caller: the supabase-js default stays
  })
  it('hands the verified token of the NO_SESSION fallback on to the thumbnail upload (#1971)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://supabase.test')
    session.getSessionTimeBoxed.mockResolvedValue({ session: { access_token: 'verified-tok', user: { id: 'u1' } } })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    const res = await uploadPhotoDirect(file(), 'u1', 'guard-soundoffs', 'photos', 'u1')
    expect(res.ok).toBe(true)
    expect(upload).not.toHaveBeenCalled()   // the original went over fetch with the token
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ authorization: 'Bearer verified-tok' })
    expect(thumb.uploadThumbBestEffort.mock.calls[0][3]).toEqual({ token: 'verified-tok' })
  })
  it('does not ask for a thumbnail when the original failed to upload', async () => {
    upload.mockResolvedValue({ error: { message: 'boom' } })
    const res = await uploadPhotoDirect(file(), 'u1', 'guard-soundoffs')
    expect(res.ok).toBe(false)
    expect(thumb.uploadThumbBestEffort).not.toHaveBeenCalled()
  })
})

describe('uploadPhotoDirect on the videos bucket (#1972, #1973)', () => {
  it('refuses a type-less, unrecognised video with the video message, before any session lookup or request', async () => {
    const res = await uploadPhotoDirect(new File([new Uint8Array(10)], 'VID_0001', { type: '' }), 'u1', 'incidents/video', 'videos', 'u1')
    expect(res).toEqual({ ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
    expect(upload).not.toHaveBeenCalled()
    expect(session.getSessionTimeBoxed).not.toHaveBeenCalled()
  })
  it('still uploads a type-less .mov (type derived from the extension) and a typed video', async () => {
    upload.mockResolvedValue({ error: null })
    expect((await uploadPhotoDirect(new File([new Uint8Array(10)], 'a.MOV', { type: '' }), 'u1', 'f', 'videos')).ok).toBe(true)
    expect(upload.mock.calls[0][2]).toEqual({ contentType: 'video/quicktime' })
    expect((await uploadPhotoDirect(new File([new Uint8Array(10)], 'VID_2', { type: 'video/mp4' }), 'u1', 'f', 'videos')).ok).toBe(true)
    expect(thumb.uploadThumbBestEffort).not.toHaveBeenCalled()   // videos get no thumbnail
  })
  it('a storage size refusal on the videos bucket shows the video wording, not the photo one', async () => {
    upload.mockResolvedValue({ error: { message: 'The object exceeded the maximum allowed size', status: 400, statusCode: '413' } })
    const res = await uploadPhotoDirect(new File([new Uint8Array(10)], 'a.mp4', { type: 'video/mp4' }), 'u1', 'f', 'videos')
    expect(res).toEqual({ ok: false, error: VIDEO_TOO_LARGE_MESSAGE, rejected: 'too-large' })
  })
  it('a photos-bucket size refusal keeps the photo wording', async () => {
    upload.mockResolvedValue({ error: { message: 'x', status: 400, statusCode: '413' } })
    expect(await uploadPhotoDirect(file(), 'u1', 'f')).toEqual({ ok: false, error: PHOTO_TOO_LARGE_MESSAGE, rejected: 'too-large' })
  })
})
