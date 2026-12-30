import { afterEach, describe, expect, it, vi } from 'vitest'

const sign = vi.hoisted(() => vi.fn(async () => ({ url: 'https://signed.example.test/a.jpg' })))
vi.mock('@/lib/storage/media-signed', () => ({ getHourlySignedUrl: sign }))

import { ddoImageDataUrl } from './images'

const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

afterEach(() => { vi.unstubAllGlobals() })

describe("ddoImageDataUrl on the app's own photo link", () => {
  // Failure caught: a report row naming another person's file gets it signed with the service role and printed.
  it("skips a photo outside the submitter's folder without signing it", async () => {
    await expect(ddoImageDataUrl(`/media/photos/daily-reports/${OTHER}/a.jpg`, OWNER)).resolves.toBeNull()
    await expect(ddoImageDataUrl(`/media/photos/daily-reports/${OTHER}/a.jpg`)).resolves.toBeNull()
    expect(sign).not.toHaveBeenCalled()
  })

  // Failure caught: the PDF reads the app link as a bundled file and prints no photo.
  it("downloads the submitter's own photo through a signed link", async () => {
    const sharp = (await import('sharp')).default
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).png().toBuffer()
    const fetched = vi.fn(async () => new Response(new Uint8Array(png)))
    vi.stubGlobal('fetch', fetched)
    await expect(ddoImageDataUrl(`/media/photos/daily-reports/${OWNER}/a.jpg`, OWNER)).resolves.toMatch(/^data:image\/jpeg;base64,/)
    expect(sign).toHaveBeenCalledWith('photos', `daily-reports/${OWNER}/a.jpg`)
    expect(fetched).toHaveBeenCalledWith('https://signed.example.test/a.jpg', expect.anything())
  })
})

describe('ddoImageDataUrl on a stored public link', () => {
  // Failure caught: a row still holding the public link prints another person's file, or keeps a printed photo in memory.
  it("takes the signed path with the owner check, and reads the photo again on the next export", async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://demo.supabase.co')
    sign.mockClear()
    const link = (id: string) => `https://demo.supabase.co/storage/v1/object/public/photos/daily-reports/${id}/b.jpg`
    const sharp = (await import('sharp')).default
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).png().toBuffer()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(png))))
    await expect(ddoImageDataUrl(link(OTHER), OWNER)).resolves.toBeNull()
    expect(sign).not.toHaveBeenCalled()
    await ddoImageDataUrl(link(OWNER), OWNER)
    await expect(ddoImageDataUrl(link(OWNER), OWNER)).resolves.toMatch(/^data:image\/jpeg;base64,/)
    expect(sign).toHaveBeenCalledTimes(2)
    vi.unstubAllEnvs()
  })
})

describe('ddoImageDataUrl on a link with a character the clean-up does not strip', () => {
  // Failure caught: the PDF tidies the link and shows a file the clean-up does not count as in use, or downloads it with no owner check.
  it('prints nothing, without signing or downloading', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://demo.supabase.co')
    sign.mockClear()
    const fetched = vi.fn()
    vi.stubGlobal('fetch', fetched)
    await expect(ddoImageDataUrl(`/media/photos/daily-reports/${OWNER}/a.jpg\u00a0`, OWNER)).resolves.toBeNull()
    await expect(ddoImageDataUrl(`https://demo.supabase.co/storage/v1/object/public/photos/daily-reports/${OTHER}/b.jpg\u00a0`, OWNER)).resolves.toBeNull()
    expect(sign).not.toHaveBeenCalled()
    expect(fetched).not.toHaveBeenCalled()
    vi.unstubAllEnvs()
  })
})
