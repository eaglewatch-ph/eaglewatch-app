// e2e/media-link-route.spec.ts
// The app's own photo and video link (/media/<bucket>/<key>) against the real server and the real local stack: who is answered,
// what is recorded, and what a signed-out request gets.
//
// Every test seeds its own synthetic objects and removes them, with their media_access_log rows. Local stacks only. The sign-in
// page offers Google only, so "signed in" is the seeded storage state, not a typed sign-in.
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { test, expect } from './fixtures/test'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { guardStateFile, guardUserId, hasGuardState } from './offline/helpers'

const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const VIDEO = Buffer.from('synthetic video bytes')
const SIGNED_OUT = { cookies: [], origins: [] }

type Seeded = { bucket: 'photos' | 'videos'; key: string }

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

const photoOf = (userId: string): Seeded => ({ bucket: 'photos', key: `uir/${userId}/e2e-media-${randomUUID()}.jpg` })
const linkOf = ({ bucket, key }: Seeded) => `/media/${bucket}/${key}`

/** Upload the objects, run the test, then remove them and every record of opening them. */
async function withObjects(objects: Seeded[], run: () => Promise<void>): Promise<void> {
  const sb = admin()
  try {
    for (const { bucket, key } of objects) {
      const video = bucket === 'videos'
      const { error } = await sb.storage.from(bucket).upload(key, video ? VIDEO : PHOTO, { contentType: video ? 'video/mp4' : 'image/jpeg' })
      if (error) throw new Error(`upload failed: ${error.message}`)
    }
    await run()
  } finally {
    for (const { bucket, key } of objects) {
      await sb.storage.from(bucket).remove([key])
      await sb.from('media_access_log').delete().eq('bucket', bucket).eq('object_name', key)
    }
  }
}

async function opensOf(key: string) {
  const { data, error } = await admin().from('media_access_log').select('user_id').eq('object_name', key)
  if (error) throw new Error(`log read failed: ${error.message}`)
  return data
}

test('staff get a redirect to the image, not cacheable, and one record of the open', async ({ request }) => {
  const photo = photoOf(ADMIN_USER_ID)
  await withObjects([photo], async () => {
    const res = await request.get(linkOf(photo), { maxRedirects: 0 })
    expect(res.status()).toBe(302)
    expect(res.headers()['cache-control']).toBe('private, no-store')
    expect(await opensOf(photo.key)).toEqual([{ user_id: ADMIN_USER_ID }])

    const image = await request.get(res.headers()['location'])
    expect(image.status()).toBe(200)
    expect(await image.body()).toEqual(PHOTO)
  })
})

test('a guard opens a photo in their own folder and is refused another person\u2019s', async ({ playwright, baseURL }) => {
  test.skip(!hasGuardState('a'), 'no signed-in offline guard A state')
  const own = photoOf(guardUserId('a'))
  const other = photoOf(ADMIN_USER_ID)
  await withObjects([own, other], async () => {
    const guard = await playwright.request.newContext({ baseURL, storageState: guardStateFile('a') })
    try {
      expect((await guard.get(linkOf(own), { maxRedirects: 0 })).status()).toBe(302)
      expect((await guard.get(linkOf(other), { maxRedirects: 0 })).status()).toBe(403)
      expect(await opensOf(other.key)).toEqual([])
    } finally {
      await guard.dispose()
    }
  })
})

test('signed out, an image request gets a 401 that sets no cookie', async ({ playwright, baseURL }) => {
  const photo = photoOf(ADMIN_USER_ID)
  await withObjects([photo], async () => {
    const anon = await playwright.request.newContext({ baseURL, storageState: SIGNED_OUT })
    try {
      const res = await anon.get(linkOf(photo), { maxRedirects: 0, headers: { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' } })
      expect(res.status()).toBe(401)
      expect(res.headers()['set-cookie']).toBeUndefined()
      expect(await opensOf(photo.key)).toEqual([])
    } finally {
      await anon.dispose()
    }
  })
})

test('signed out, opening the link goes to sign-in, and the way back ends at the image', async ({ browser, page, baseURL }) => {
  const photo = photoOf(ADMIN_USER_ID)
  await withObjects([photo], async () => {
    const back = `/dashboard/photo?src=${encodeURIComponent(linkOf(photo))}`
    const anon = await browser.newContext({ baseURL, storageState: SIGNED_OUT })
    try {
      const signedOut = await anon.newPage()
      await signedOut.goto(linkOf(photo))
      const landed = new URL(signedOut.url())
      expect(landed.pathname).toBe('/login')
      expect(landed.searchParams.get('next')).toBe(back)
    } finally {
      await anon.close()
    }

    const res = await page.goto(back)
    expect(new URL(page.url()).pathname).toContain(`/storage/v1/object/sign/photos/${photo.key}`)
    expect(res?.status()).toBe(200)
  })
})

test('a link with a query and a link to a missing object are not found', async ({ request }) => {
  const photo = photoOf(ADMIN_USER_ID)
  await withObjects([photo], async () => {
    expect((await request.get(`${linkOf(photo)}?x=1`, { maxRedirects: 0 })).status()).toBe(404)
    expect((await request.get(linkOf(photoOf(ADMIN_USER_ID)), { maxRedirects: 0 })).status()).toBe(404)
    expect(await opensOf(photo.key)).toEqual([])
  })
})

test('the image optimizer hands out no bytes of a stored photo', async ({ request }) => {
  const photo = photoOf(ADMIN_USER_ID)
  await withObjects([photo], async () => {
    const res = await request.get(`/_next/image?url=${encodeURIComponent(linkOf(photo))}&w=64&q=75`)
    expect(res.ok()).toBe(false)
    expect(res.headers()['content-type'] ?? '').not.toMatch(/^image\//)
  })
})

test('a byte-range request on a stored video is answered in part after the redirect', async ({ request }) => {
  const video: Seeded = { bucket: 'videos', key: `incidents/video/${ADMIN_USER_ID}/e2e-media-${randomUUID()}.mp4` }
  await withObjects([video], async () => {
    const res = await request.get(linkOf(video), { headers: { Range: 'bytes=0-3' } })
    expect(res.status()).toBe(206)
    expect(await res.body()).toEqual(VIDEO.subarray(0, 4))
  })
})
