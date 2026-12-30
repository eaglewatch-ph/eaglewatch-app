import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

let profiles: { id: string; roles: string[] }[] = []
/** The read of uploader roles never answers. */
let profilesHang = false

vi.mock('next/cache', () => ({ unstable_cache: (fn: () => Promise<unknown>) => fn }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: (bucket: string) => ({ createSignedUrl: async (key: string) => (
      { data: { signedUrl: `https://signed.example.test/${bucket}/${key}` }, error: null }
    ) }) },
    from: () => ({ select: () => ({ in: async (_column: string, ids: string[]) => {
      if (profilesHang) return new Promise<never>(() => {})
      return { data: profiles.filter((p) => ids.includes(p.id)), error: null, status: 200 }
    } }) }),
  }),
}))

import { buildIncidentEmailHtml } from './incident-email-template'
import {
  incidentEmailMediaForPreview, incidentEmailMediaForSend, CI_EMAIL_ATTACHMENT_MAX_BYTES, CI_EMAIL_MEDIA_TIMEOUT_MS,
} from './incident-email-media'

const SA = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const BASE = 'https://demo.supabase.co/storage/v1/object/public'

/** Object key -> bytes, or 'hang' for a read that never answers. */
let store: Record<string, Buffer | 'hang'> = {}
let fetched: string[] = []
let mostAtOnce = 0

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } }).png().toBuffer()

const row = (over: Partial<Parameters<typeof incidentEmailMediaForSend>[0]> = {}) =>
  ({ photo_urls: [], video_urls: [], cctv_form_url: null, submitted_by: SA, ...over })

beforeEach(() => {
  store = {}
  fetched = []
  mostAtOnce = 0
  profilesHang = false
  let now = 0
  profiles = [{ id: OTHER, roles: ['guard'] }, { id: ADMIN, roles: ['admin'] }]
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const key = url.replace('https://signed.example.test/', '')
    fetched.push(key)
    mostAtOnce = Math.max(mostAtOnce, ++now)
    await new Promise((r) => setTimeout(r, 5))
    const body = store[key]
    if (body === 'hang') return new Promise<Response>(() => {})
    now--
    return body ? new Response(new Uint8Array(body)) : new Response('', { status: 404 })
  }))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('incidentEmailMediaForSend', () => {
  // Failure caught: the report's author names another person's photo, a file from another folder or an outside address in the
  // report, and the email hands a copy of it to the client.
  it('attaches only files of the right folder uploaded by the submitter or by staff, in any stored form', async () => {
    const small = await image(40, 40)
    store = {
      [`photos/incidents/${SA}/public.png`]: small,
      [`photos/incidents/${SA}/bare.png`]: small,
      [`photos/incidents/${ADMIN}/staff.png`]: small,
      [`photos/incidents/${OTHER}/foreign.png`]: small,
      [`photos/uir/${SA}/other-folder.png`]: small,
    }
    const { media, attachments } = await incidentEmailMediaForSend(row({
      photo_urls: [
        `${BASE}/photos/incidents/${SA}/public.png`,
        `incidents/${SA}/bare.png`,
        `/media/photos/incidents/${ADMIN}/staff.png`,
        `${BASE}/photos/incidents/${OTHER}/foreign.png`,
        `/media/photos/uir/${SA}/other-folder.png`,
        'https://elsewhere.example.test/x.png',
      ],
      video_urls: [`${BASE}/videos/incidents/video/${SA}/clip.mp4`, `${BASE}/videos/incidents/video/${OTHER}/foreign.mp4`],
      cctv_form_url: `incidents/${SA}/public.png`,
    }))
    expect(fetched.sort()).toEqual([`photos/incidents/${SA}/bare.png`, `photos/incidents/${SA}/public.png`, `photos/incidents/${ADMIN}/staff.png`])
    expect(media).toMatchObject({ photosRefused: 3, photosMissing: 0, videoCount: 1, cctvForm: 'missing' })
    expect(media.photoUrls).toEqual(['cid:incident-photo-1', 'cid:incident-photo-2', 'cid:incident-photo-3'])
    expect(attachments.map((a) => a.content_id)).toEqual(['incident-photo-1', 'incident-photo-2', 'incident-photo-3'])
    // no storage address in the body that is sent, whichever form the value was stored in
    const html = buildIncidentEmailHtml({
      ...media, riskCategory: 'red', incidentDate: '2026-10-05T00:00:00Z', locationName: 'Store 1', saName: null,
      reportUrl: 'https://app.example.test/r/1', shareUrl: 'https://app.example.test/ci/share/t',
    })
    expect(html).not.toMatch(/\/storage\/|\/media\/|signed\.example|demo\.supabase/)
  })

  // Failure caught: full-size photos go into the email (too large to deliver), or nine of them are decoded at once.
  it('shrinks the first 8 photos to 1280 px JPEG, three at a time, and counts the rest', async () => {
    const big = await image(2000, 1000)
    const urls = Array.from({ length: 10 }, (_, i) => `incidents/${SA}/p${i}.png`)
    store = Object.fromEntries(urls.map((u) => [`photos/${u}`, big]))
    const { media, attachments } = await incidentEmailMediaForSend(row({ photo_urls: urls }))
    expect(media).toMatchObject({ photosMore: 2, photosMissing: 0 })
    expect(attachments).toHaveLength(8)
    expect(mostAtOnce).toBe(3)
    const meta = await sharp(Buffer.from(attachments[0].content, 'base64')).metadata()
    expect(meta).toMatchObject({ format: 'jpeg', width: 1280, height: 640 })
  })

  // Failure caught: the photos push the email over the size limit, or the CCTV form is what gets dropped to make room.
  it('keeps the CCTV form, original file first, and leaves out what no longer fits', async () => {
    const form = Buffer.alloc(CI_EMAIL_ATTACHMENT_MAX_BYTES - 100, 1)
    store = { [`photos/incidents/cctv/${SA}/form.pdf`]: form, [`photos/incidents/${SA}/a.png`]: await image(400, 400) }
    const { media, attachments } = await incidentEmailMediaForSend(row({
      cctv_form_url: `incidents/cctv/${SA}/form.pdf`, photo_urls: [`incidents/${SA}/a.png`],
    }))
    expect(media).toMatchObject({ photoUrls: [], photosMissing: 1, cctvForm: { src: null } })
    expect(attachments).toEqual([{ filename: 'CCTV-request-form.pdf', content: form.toString('base64'), content_type: 'application/pdf' }])
  })

  // Failure caught: a reader of the email cannot see an image form without opening the attachment.
  it('also shows an image form inline', async () => {
    store = { [`photos/incidents/cctv/${SA}/form.jpg`]: await image(100, 100) }
    const { media, attachments } = await incidentEmailMediaForSend(row({ cctv_form_url: `incidents/cctv/${SA}/form.jpg` }))
    expect(media.cctvForm).toEqual({ src: 'cid:cctv-form' })
    expect(attachments.map((a) => [a.content_type, a.content_id])).toEqual([['image/jpeg', undefined], ['image/jpeg', 'cctv-form']])
  })

  // Failure caught: a form that is neither an image nor a PDF goes to the client as an attachment of whatever type its name says.
  it('reports a form that is not an image or a PDF as missing, in the email and the preview, and reads no bytes', async () => {
    store = { [`photos/incidents/cctv/${SA}/form.html`]: Buffer.from('<p>form</p>') }
    const stored = row({ cctv_form_url: `incidents/cctv/${SA}/form.html` })
    const { media, attachments } = await incidentEmailMediaForSend(stored)
    expect(media.cctvForm).toBe('missing')
    expect(attachments).toEqual([])
    expect((await incidentEmailMediaForPreview(stored)).cctvForm).toBe('missing')
    expect(fetched).toEqual([])
  })

  // Failure caught: one missing, broken or huge image throws and the client gets no email at all.
  it('leaves out a missing, unreadable or oversized image and keeps the others', async () => {
    store = {
      [`photos/incidents/${SA}/broken.jpg`]: Buffer.from('not an image'),
      [`photos/incidents/${SA}/huge.png`]: await image(8000, 7000),
      [`photos/incidents/${SA}/ok.png`]: await image(40, 40),
    }
    const { media, attachments } = await incidentEmailMediaForSend(row({
      photo_urls: ['gone.jpg', 'broken.jpg', 'huge.png', 'ok.png'].map((n) => `incidents/${SA}/${n}`),
    }))
    expect(media).toMatchObject({ photosMissing: 3 })
    expect(attachments).toHaveLength(1)
  })

  // Failure caught: a read that never answers holds the send past its deadline.
  it('stops waiting at the send deadline and leaves the late file out', async () => {
    store = { [`photos/incidents/${SA}/slow.png`]: 'hang', [`photos/incidents/${SA}/ok.png`]: await image(40, 40) }
    const started = Date.now()
    const { media, attachments } = await incidentEmailMediaForSend(
      row({ photo_urls: [`incidents/${SA}/slow.png`, `incidents/${SA}/ok.png`] }), { notAfter: started + 1_000 })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(media.photosMissing).toBe(1)
    expect(attachments).toHaveLength(1)
  })

  // Failure caught: the read of who uploaded a file never answers, and a send that holds the incident's claim never returns.
  it('gives up on a staff lookup that never answers and still attaches the submitter\'s own photo', async () => {
    const small = await image(40, 40)
    store = { [`photos/incidents/${SA}/own.png`]: small, [`photos/incidents/${ADMIN}/staff.png`]: small }
    profilesHang = true
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const sending = incidentEmailMediaForSend(row({ photo_urls: [`incidents/${SA}/own.png`, `incidents/${ADMIN}/staff.png`] }))
    await vi.advanceTimersByTimeAsync(CI_EMAIL_MEDIA_TIMEOUT_MS / 4)
    const { media, attachments } = await sending
    expect(fetched).toEqual([`photos/incidents/${SA}/own.png`])
    expect(attachments).toHaveLength(1)
    expect(media).toMatchObject({ photoUrls: ['cid:incident-photo-1'], photosRefused: 1, photosMissing: 0 })
  })

  // Failure caught: a staging deploy, which sends nothing, still reads stored files.
  it('reads no file on staging', async () => {
    vi.stubEnv('APP_ENV', 'staging')
    const { attachments } = await incidentEmailMediaForSend(row({ photo_urls: [`incidents/${SA}/a.png`] }))
    expect(attachments).toEqual([])
    expect(fetched).toEqual([])
  })
})

describe('incidentEmailMediaForPreview', () => {
  // Failure caught: the preview downloads every file, or shows a file the sent email would not carry.
  it('links the admitted images for a short time and reads no bytes', async () => {
    const media = await incidentEmailMediaForPreview(row({
      photo_urls: [`${BASE}/photos/incidents/${SA}/a.jpg`, `${BASE}/photos/incidents/${OTHER}/foreign.jpg`],
      cctv_form_url: `incidents/cctv/${SA}/form.pdf`,
    }))
    expect(media).toEqual({
      photoUrls: [`https://signed.example.test/photos/incidents/${SA}/a.jpg`],
      photosMore: 0, photosMissing: 0, photosRefused: 1, videoCount: 0, cctvForm: { src: null },
    })
    expect(fetched).toEqual([])
  })
})
