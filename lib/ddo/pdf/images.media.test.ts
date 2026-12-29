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
