import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const signed: string[] = []
let profiles: { id: string; roles: string[]; status: string }[] = []

vi.mock('next/cache', () => ({ unstable_cache: (fn: () => Promise<unknown>) => fn }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: (bucket: string) => ({ createSignedUrl: async (key: string) => {
      signed.push(`${bucket}/${key}`)
      return { data: { signedUrl: `https://signed.example.test/${bucket}/${key}` }, error: null }
    } }) },
    from: () => ({ select: () => ({ in: async (_column: string, ids: string[]) => ({ data: profiles.filter((p) => ids.includes(p.id)), error: null, status: 200 }) }) }),
  }),
}))

import { signSharedMedia } from './media-signed'

const GUARD = '11111111-1111-4111-8111-111111111111'
const OTHER_GUARD = '22222222-2222-4222-8222-222222222222'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const GONE_ADMIN = '44444444-4444-4444-8444-444444444444'
const PUBLIC = `https://demo.supabase.co/storage/v1/object/public/photos/uir/${GUARD}/a.jpg`

beforeEach(() => {
  signed.length = 0
  profiles = [
    { id: OTHER_GUARD, roles: ['guard'], status: 'active' },
    { id: ADMIN, roles: ['admin'], status: 'active' },
    { id: GONE_ADMIN, roles: ['admin'], status: 'inactive' },
  ]
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('signSharedMedia', () => {
  // Failure caught: a report's author puts another person's photo, a staff photo or a CCTV form in the report and the public share
  // page signs it for anyone holding the link.
  it("signs only the submitter's own file in an allowed folder of a guard report", async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://demo.supabase.co')
    const out = await signSharedMedia({
      values: [
        `/media/photos/uir/${GUARD}/own.jpg`,
        `/media/photos/uir/${OTHER_GUARD}/foreign.jpg`,
        `/media/photos/uir/${ADMIN}/staff-folder.jpg`,
        `/media/photos/incidents/${GUARD}/other-folder.jpg`,
        `/media/videos/uir/${GUARD}/other-bucket.jpg`,
        `/media/photos/uir/${GUARD}/own.jpg?x=1`,
        PUBLIC,
        'https://example.test/x.png',
        `uir/${GUARD}/bare.jpg`,
      ],
      bucket: 'photos', allowedFolders: ['uir'], ownerId: GUARD, staffUploaderAllowed: false,
    })
    expect(out).toEqual([
      `https://signed.example.test/photos/uir/${GUARD}/own.jpg`, null, null, null, null, null,
      `https://signed.example.test/photos/uir/${GUARD}/a.jpg`, 'https://example.test/x.png', `https://signed.example.test/photos/uir/${GUARD}/bare.jpg`,
    ])
    expect(signed).toEqual([`photos/uir/${GUARD}/own.jpg`, `photos/uir/${GUARD}/a.jpg`, `photos/uir/${GUARD}/bare.jpg`])
    expect(console.warn).toHaveBeenCalledWith('[media] left stored files out of a shared report', { kind: 'photos', count: 5 })
  })

  // Failure caught: a staff-replaced photo vanishes from a shared report (also once that person has left), or the CCTV form / a
  // guard's file is shown because the report kind lets staff edit it.
  it('also accepts a staff uploader, departed or not, where staff may edit, and never the CCTV folder', async () => {
    const out = await signSharedMedia({
      values: [
        `/media/photos/incidents/${ADMIN}/replaced.jpg`,
        `/media/photos/incidents/cctv/${GUARD}/form.jpg`,
        `/media/photos/incidents/${OTHER_GUARD}/foreign.jpg`,
        `/media/photos/incidents/${GONE_ADMIN}/departed.jpg`,
      ],
      bucket: 'photos', allowedFolders: ['incidents'], ownerId: GUARD, staffUploaderAllowed: true,
    })
    expect(out).toEqual([
      `https://signed.example.test/photos/incidents/${ADMIN}/replaced.jpg`, null, null,
      `https://signed.example.test/photos/incidents/${GONE_ADMIN}/departed.jpg`,
    ])
    expect(signed).toEqual([`photos/incidents/${ADMIN}/replaced.jpg`, `photos/incidents/${GONE_ADMIN}/departed.jpg`])
  })

  // Failure caught: the rule applies to the app's own link only, so another person's file stored as a public link or a bare name is
  // still shown on the public share page.
  it('leaves out a public link and a bare name outside the rule, as it does the app link', async () => {
    const out = await signSharedMedia({
      values: [
        `https://demo.supabase.co/storage/v1/object/public/photos/uir/${OTHER_GUARD}/foreign.jpg`,
        `uir/${OTHER_GUARD}/foreign-bare.jpg`,
        `https://demo.supabase.co/storage/v1/object/public/photos/incidents/cctv/${GUARD}/form.jpg`,
        `https://demo.supabase.co/storage/v1/object/public/videos/uir/${GUARD}/other-bucket.jpg`,
        'uir/x/no-uploader.jpg',
      ],
      bucket: 'photos', allowedFolders: ['uir'], ownerId: GUARD, staffUploaderAllowed: false,
    })
    expect(out).toEqual([null, null, null, null, null])
    expect(signed).toEqual([])
    expect(console.warn).toHaveBeenCalledWith('[media] left stored files out of a shared report', { kind: 'photos', count: 5 })
  })
})
