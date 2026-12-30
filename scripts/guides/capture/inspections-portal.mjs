// scripts/guides/capture/inspections-portal.mjs
//
// The two phone figures for Post Inspections, from the guide world's Harborview
// Exchange (world/inspections.mjs), signed in as the guide supervisor:
//
//   insp-home.png  Inspections home: the "Tower 1 Supervisor — DS" card (his area
//                  today, from today's DAR) with its round countdown, x/y count,
//                  post rows with progress dots and File buttons, and an amber
//                  Draft chip on one post.
//   insp-form.png  A filing in progress on the Main Lobby Entrance: guard
//                  prefilled from today's DAR, one-tap answers chosen, a photo
//                  attached, scrolled to the end so the GPS capture card (location
//                  captured) is in view. Never submitted.
//
// Each is written to supervisors-portal/ (insp-*.png) AND post-inspections/
// (portal-home.png, portal-form.png): the portal guide and the admin guide show
// the same pictures. Nothing is saved except a draft in the throwaway browser's
// own storage and the one photo the form uploads (local bucket); the run leaves
// the seeded rows as they were. Capture while the day shift is running if the
// Draft chip should sit under an open round (the countdown follows the clock).

import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { DETACHMENTS, GUIDE_SUPERVISOR, HARBORVIEW_POSTS } from '../guide-world.mjs'
import { env } from '../lib-guide-auth.mjs'
import { PHOTO_PATH } from '../world/dmc.mjs'

const INSPECTIONS = '/dashboard/supervisors-portal/inspections'

const post = (code) => HARBORVIEW_POSTS.find((p) => p.code === code)

/** Same picture, second file name (the admin guide's copy). */
function copyTo(file, dir, name) {
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(file, path.join(dir, `${name}.png`))
  console.log(`[guides] wrote public/guides/${path.basename(dir)}/${name}.png`)
}

export async function capture(h) {
  const { browser, newPage, go, settle, shot, blur, PHONE, OUT } = h
  const det = DETACHMENTS.harborview.id

  // ── 1. Home, with a saved draft on one Tower 1 post ────────────────────
  const draftKey = `ew:draft:v1:post-inspection:${GUIDE_SUPERVISOR.userId}:${det}:${post('P8').id}:DS`
  const home = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE, {
    localStorage: { [draftKey]: JSON.stringify({ v: 1, savedAt: Date.now(), data: { 'g:guardId': '', 'g:guardName': '' } }) },
  })
  await go(home, `${INSPECTIONS}?det=${det}`)
  await home.getByRole('heading', { name: 'Post Inspections' }).waitFor()
  await home.getByText('Your area today').waitFor()
  await home.getByText('Draft', { exact: true }).first().waitFor()
  // Page title + site/shift line, then the card header, the round countdown and the first post rows (with the
  // Draft chip) just under the app header. Anchored on the title so no line is cut in half at the top.
  await h.scrollUnderHeader(home, home.getByRole('heading', { name: 'Post Inspections' }), 76)
  await blur(home)
  const homeFile = await shot(home, OUT.portal, 'insp-home')
  copyTo(homeFile, OUT.inspections, 'portal-home')
  await home.context().close()

  // ── 2. A form being filled in ───────────────────────────────────────────────
  const lobby = post('P2')
  const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
  await page.context().grantPermissions(['geolocation'])
  await page.context().setGeolocation({ latitude: DETACHMENTS.harborview.latitude + 0.00002, longitude: DETACHMENTS.harborview.longitude - 0.00002, accuracy: 9 })
  await go(page, `${INSPECTIONS}/file?det=${det}&post=${lobby.id}&shift=DS`)
  await page.getByText('Prefilled from today’s DAR').waitFor()

  const field = (label) => page.locator('div.space-y-2.p-3').filter({ has: page.locator('p.text-sm.font-medium', { hasText: label }) })
  await field('Time in').locator('input[type="time"]').fill('07:02')
  await field('Minutes late').locator('input').fill('3')
  for (const label of ['Radio status', 'Firearm', 'Stop and Go sign', 'Metal detector', 'Manual clicker', 'Podium']) {
    await field(label).getByRole('radio', { name: 'Complete', exact: true }).click()
  }
  await field('Tire clamp').getByRole('radio', { name: 'N/A' }).click()
  await field('Breaktime taken').getByRole('radio', { name: 'More than 30 mins' }).click()
  await field('With reliever?').getByRole('radio', { name: 'Yes' }).click()
  await field('Additional comments').locator('textarea').fill('Post log up to date; guard briefed on the visitor pass procedure.')

  // The seeded gate photo (a drawn lobby, no real person) as the attached picture. The URL comes from the same
  // local-only env() the seed uses (NEXT_PUBLIC_SUPABASE_URL, which e2e/fixtures/test-env.sh exports).
  const { url, service } = env()
  const signed = await createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } })
    .storage.from('photos').createSignedUrl(PHOTO_PATH, 60)
  if (signed.error) throw new Error(`[guides] inspections-portal: the guide photo is missing (${signed.error.message}) — seed the inspections section first`)
  const res = await fetch(signed.data.signedUrl)
  if (!res.ok) throw new Error(`[guides] inspections-portal: the guide photo is missing (${res.status}) — seed the inspections section first`)
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'main-lobby-check.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await res.arrayBuffer()),
  })
  await page.getByText('✓ done').waitFor({ timeout: 30000 })

  // The GPS card captures on its own once the page may use the location.
  await page.getByText('Location captured').waitFor({ timeout: 15000 })

  // Scroll to the end: the last answers, the GPS card and the Submit button.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await settle(page, 500)
  await blur(page)
  const formFile = await shot(page, OUT.portal, 'insp-form')
  copyTo(formFile, OUT.inspections, 'portal-form')
  await page.context().close()
}
