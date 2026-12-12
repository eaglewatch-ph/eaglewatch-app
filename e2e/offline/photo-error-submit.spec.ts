import { expect } from '../fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from '../fixtures/local-url.mjs'
import { MAIN_FORM, UIR_PATH, goOffline, goOnline, guardUserId, offlineTest as test, openShell, readQueue, readQueuedPhotos, useGuard, waitForOfflineDb } from './helpers'

// #2080, the real-browser half. A photo picked with NO signal cannot upload: its tile errors. The UIR form used to grey Submit
// out on that error, so the offline branch of submitWithOfflineFallback (which queues the report with the photo's Blob) never
// ran and the guard could not file at all. Now Submit stays enabled and the report is saved on the phone.
//
// #2081, the other half of the same story. A photo picked with no signal errors with "it will try again by itself"; once the phone
// has signal again the tile must upload on its own (use-eager-uploads: online/visible trigger after a settle delay), no tap on Retry.
// Needs the local stack's storage: the `photos` bucket and its authenticated INSERT policy come from the migrations.
//
// Production build (E2E_SERVER=start, as e2e.yml does) and the seeded offline guard A; skips itself without it.

useGuard(test, 'a')

// A valid 1x1 PNG (synthetic): the picker must accept it, so the ERROR comes from the missing signal, not the file.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test('offline, a photo that errored keeps Submit enabled and the report is queued with it', async ({ page, context, net }) => {
  await page.goto(net.url(UIR_PATH))
  await expect(openShell(page, guardUserId('a'))).toBeVisible()
  await expect(page.locator(MAIN_FORM).first()).toBeVisible()
  await waitForOfflineDb(page)

  await goOffline(context, net)

  // The text fields the browser's own validation requires (real constraint validation runs here, unlike in jsdom).
  await page.locator('#incident_date_day').fill('2026-01-15')
  await page.locator('input[type="time"]').first().fill('08:00')
  for (const w of ['who', 'what', 'when', 'where', 'why', 'how']) await page.locator(`#${w}_text`).fill(`Synthetic e2e ${w}`)
  // Classification: pick a risk code (its button grid drives a required select), then the incident type that code reveals.
  await page.getByRole('button', { name: /Code Green/ }).click()
  await page.locator('select[name="incident_type"]').selectOption({ index: 1 })

  // Pick a photo with no signal: the upload cannot finish, so the tile ends in an error with a Retry.
  await page.locator('input[type="file"]').first().setInputFiles({ name: 'offline.png', mimeType: 'image/png', buffer: PNG_1X1 })
  // The error must be a TRANSIENT one (network / stalled / session: every such tile says it will try again by itself), the only kind
  // the offline queue may carry. A size or type refusal would instead read "File is too large" / the bad-type message.
  await expect(page.getByText(/try again by itself/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('button', { name: /retry/i }).first()).toBeVisible()

  const submit = page.getByRole('button', { name: /^Submit/ })
  await expect(submit).toBeEnabled()
  await submit.click()

  await expect(page.getByText('Saved on this phone.')).toBeVisible()
  const queue = await readQueue(page)
  expect(queue).toHaveLength(1)
  expect(queue[0]).toMatchObject({ userId: guardUserId('a'), status: 'pending' })

  // The photo itself rode the queue: read pendingPhotos back out of IndexedDB in the browser (the unit tests mock the uploader and
  // enqueue, so this is the only check that the real uploader -> queue item -> IndexedDB path kept the Blob).
  const photos = await readQueuedPhotos(page)
  expect(photos).toHaveLength(1)
  expect(photos[0]).toHaveLength(1)
  expect(photos[0][0]).toMatchObject({ field: 'photo_urls', blobIsBlob: true })
  expect(photos[0][0].blobType).toMatch(/^image\//)
  expect(photos[0][0].blobSize).toBeGreaterThan(0)
})

test('offline, a photo that errored uploads by itself when the signal comes back (no Retry tap)', async ({ page, context, net }) => {
  await page.goto(net.url(UIR_PATH))
  await expect(openShell(page, guardUserId('a'))).toBeVisible()
  await expect(page.locator(MAIN_FORM).first()).toBeVisible()
  await waitForOfflineDb(page)

  await goOffline(context, net)
  await page.locator('input[type="file"]').first().setInputFiles({ name: 'reconnect.png', mimeType: 'image/png', buffer: PNG_1X1 })
  const errorText = page.getByText(/try again by itself/)
  const retry = page.getByRole('button', { name: /retry/i })
  await expect(errorText).toBeVisible({ timeout: 30_000 })
  await expect(retry.first()).toBeVisible()

  // Signal back, and nothing is clicked: the hook's online trigger (AUTO_RETRY_SETTLE_MS, 1.5 s) restarts the tile, and its timed
  // retry (10 s, then 30 s) backs that up. A finished tile renders the "✓ done" marker (EagerUploader), the user-visible result.
  await goOnline(context, net)
  await expect(page.getByText('✓ done')).toBeVisible({ timeout: 45_000 })
  await expect(errorText).toHaveCount(0)
  await expect(retry).toHaveCount(0)
})

// #2186, the on-duty sound-off. Its photo is mandatory, and the form used to refuse to submit with no signal unless the photo had
// already finished uploading, so a guard with no signal could not file Start of Duty at all. Now, offline, a photo that could not
// upload for a connection reason rides the queue as a Blob, and the replay uploads it and files the sound-off once there is signal.
// The seeded offline guard is not a super admin, so the form wants a GPS fix: a granted, synthetic position near the seeded detachment.
const SOUNDOFF_PATH = '/dashboard/reports/guard/soundoff/new'
const SOUNDOFF_DETACHMENT = 'E2E Province Detachment'

function soundoffAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) throw new Error(`Refusing to touch ${url} (local only).`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

test('offline, an on-duty sound-off filed with a photo that failed to upload is sent, and its photo uploaded, once the signal is back', async ({ page, context, net }) => {
  const guardEmployeeId = process.env.E2E_TEST_OFFLINE_GUARD_A_ID!
  const filed = () => soundoffAdmin().from('guard_soundoffs').select('id, type, photo_url').eq('guard_id', guardEmployeeId)
  await soundoffAdmin().from('guard_soundoffs').delete().eq('guard_id', guardEmployeeId)
  try {
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 14.2117, longitude: 121.1653 })
    await page.goto(net.url(SOUNDOFF_PATH))
    await expect(openShell(page, guardUserId('a'))).toBeVisible()
    await expect(page.locator(MAIN_FORM).first()).toBeVisible()
    await waitForOfflineDb(page)

    await goOffline(context, net)

    await page.getByLabel('Start of Duty').check({ force: true })
    await page.locator('label', { hasText: SOUNDOFF_DETACHMENT }).first().click()
    await page.getByLabel('Day Shift (DS)').check({ force: true })
    await page.locator('input[type="file"]').first().setInputFiles({ name: 'onduty.png', mimeType: 'image/png', buffer: PNG_1X1 })
    // The upload cannot finish with no signal: a transient error, the only kind the queue may carry.
    await expect(page.getByText(/try again by itself/)).toBeVisible({ timeout: 30_000 })

    const submit = page.getByRole('button', { name: /^Submit/ })
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(page.getByText('Saved on this phone.')).toBeVisible()

    const queue = await readQueue(page)
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ userId: guardUserId('a'), status: 'pending', label: 'Guard sound-off' })
    const photos = await readQueuedPhotos(page)
    expect(photos[0]).toHaveLength(1)
    expect(photos[0][0]).toMatchObject({ field: 'photo_url', blobIsBlob: true })
    expect((await filed()).data).toEqual([])   // nothing reached the server while offline

    // Signal back: the queue replay uploads the photo, then files the sound-off with its URL.
    await goOnline(context, net)
    await expect.poll(async () => (await readQueue(page)).length, { timeout: 60_000 }).toBe(0)
    await expect.poll(async () => (await filed()).data ?? [], { timeout: 30_000 }).toMatchObject([{ type: 'start', photo_url: expect.stringMatching(/guard-soundoffs\//) }])
  } finally {
    await soundoffAdmin().from('guard_soundoffs').delete().eq('guard_id', guardEmployeeId)
  }
})
