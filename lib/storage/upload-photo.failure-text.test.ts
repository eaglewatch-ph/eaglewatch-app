import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// #2270: a transport drop that THROWS out of the upload shows a fixed sentence, never the caught text.
const upload = vi.hoisted(() => vi.fn())
vi.mock('@/lib/storage/make-thumbnail', () => ({ uploadThumbBestEffort: vi.fn() }))
vi.mock('@/lib/supabase/auth-lock-health', () => ({ getSessionTimeBoxed: vi.fn(), GET_SESSION_TIMEOUT_MS: 4000 }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ storage: { from: () => ({ upload, getPublicUrl: () => ({ data: { publicUrl: 'http://x/p' } }) }) } }),
}))

import { uploadPhotoDirect } from './upload-photo'

const RAW = 'TypeError: Failed to fetch (secret-host.internal)'
const file = (name: string, type: string) => new File([new Uint8Array(10)], name, { type })

beforeEach(() => { upload.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

describe('uploadPhotoDirect when the upload throws', () => {
  it('photos: the fixed sentence, never the caught text, and no rejection code', async () => {
    upload.mockRejectedValue(new Error(RAW))
    const res = await uploadPhotoDirect(file('p.jpg', 'image/jpeg'), 'u1', 'guard-soundoffs')
    expect(res).toEqual({ ok: false, error: 'Uploading the photo failed — check your connection and try again.' })
  })

  it('videos: the fixed sentence names the video', async () => {
    upload.mockRejectedValue(new Error(RAW))
    const res = await uploadPhotoDirect(file('v.mp4', 'video/mp4'), 'u1', 'incidents/video', 'videos')
    expect(res).toEqual({ ok: false, error: 'Uploading the video failed — check your connection and try again.' })
  })

  it('a non-Error throw gets the same sentence', async () => {
    upload.mockRejectedValue('boom')
    const res = await uploadPhotoDirect(file('p.jpg', 'image/jpeg'), 'u1', 'guard-soundoffs')
    expect(res).toEqual({ ok: false, error: 'Uploading the photo failed — check your connection and try again.' })
  })
})
