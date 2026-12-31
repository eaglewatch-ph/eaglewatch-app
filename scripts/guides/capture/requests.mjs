// scripts/guides/capture/requests.mjs — figures for section "requests" (phone format, signed in
// as the guide supervisor, Harborview Exchange). Seeded by ../world/requests.mjs; exports capture(h).
//
//   mr-overview.png   the page from the top: buttons, summary strip, start of Guard Movements
//   mr-tiles.png      the New Guard Request modal opened from a roster row: guard fixed, type Vacation Leave
//   mr-form.png       the same modal with the VL form filled (never submitted)
//   mr-statuses.png   the Guard Requests list (Cards) with its status and type pills
//
// The modal is opened from the guard's roster row ("File request"), not from the page toolbar: the
// toolbar flow starts with the guard search, which a supervisor-only account cannot use (the search
// action requires SA/admin and the picker falls back to its offline cache).

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { DETACHMENTS, GUIDE_SUPERVISOR, addDays, todayPHT } from '../guide-world.mjs'

const DET = DETACHMENTS.harborview.id
const MR = `/dashboard/supervisors-portal/movements-requests?det=${DET}`
const ROSTER = `/dashboard/supervisors-portal/roster?det=${DET}`
const GUARD_NAME = 'Alcaraz, Timoteo B.' // an ordinary Harborview guard, early in the roster

// A plain sheet with grey rules standing in for the photographed request letter (a 1x1 pixel
// scaled up in the upload preview reads as a coloured block).
function letterPng(w = 150, h = 200) {
  const rows = []
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3, 0xf7) // filter byte 0 + near-white pixels
    row[0] = 0
    const ruled = y > 24 && y < h - 20 && y % 12 < 2
    if (ruled) for (let x = 14; x < w - 14; x++) row.fill(y < 40 ? 0x66 : 0xb8, 1 + x * 3, 4 + x * 3)
    rows.push(row)
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(zlib.crc32(body) >>> 0, 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ])
}
const LETTER_PNG = letterPng()

export async function capture(h) {
  const { browser, newPage, go, shot, scrollUnderHeader, blur, PHONE, OUT } = h
  const today = todayPHT()

  // ── Overview ─────────────────────────────────────────────────────────────
  {
    const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
    await go(page, MR)
    await page.getByText('pending requests', { exact: true }).waitFor()
    await page.getByText('Guard Movements').first().waitFor()
    await scrollUnderHeader(page, page.getByRole('heading', { name: 'Movements & Requests' }), 80)
    await blur(page)
    await shot(page, OUT.portal, 'mr-overview')
    await page.context().close()
  }

  // ── Statuses ─────────────────────────────────────────────────────────────
  {
    const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
    await go(page, MR)
    const heading = page.getByRole('heading', { name: 'Guard Requests' })
    await heading.waitFor()
    const toggle = heading.locator('xpath=ancestor::section[1]').getByRole('button', { name: 'Cards' })
    await toggle.waitFor()
    await scrollUnderHeader(page, toggle, 100)
    await blur(page)
    await shot(page, OUT.portal, 'mr-statuses')
    await page.context().close()
  }

  // ── New Guard Request modal: tiles, then the filled VL form ──────────────
  {
    const page = await newPage(browser, GUIDE_SUPERVISOR.email, PHONE)
    await go(page, ROSTER)
    const row = page.getByText(GUARD_NAME).first().locator('xpath=ancestor::*[.//button[normalize-space()="File request"]][1]')
    await row.getByRole('button', { name: 'File request' }).click()
    await page.getByText('Request type', { exact: false }).first().waitFor()
    await page.getByText('Date submitted', { exact: false }).first().waitFor()
    await page.waitForTimeout(800)
    await blur(page)
    await shot(page, OUT.portal, 'mr-tiles')

    const dateInputs = page.locator('input[type="date"]')
    await dateInputs.nth(1).fill(addDays(today, 9))
    await dateInputs.nth(2).fill(addDays(today, 15))
    await page.locator('textarea').first().fill('Family vacation in the province — letter attached.')
    await page.getByPlaceholder(/Iloilo/).fill('Batangas')
    const tmp = path.join(h.OUT.portal, '..', '..', '..', 'node_modules', '.cache')
    fs.mkdirSync(tmp, { recursive: true })
    const letter = path.join(tmp, 'vl-request-letter.png')
    fs.writeFileSync(letter, LETTER_PNG)
    await page.locator('input[type="file"]').first().setInputFiles(letter)
    await page.waitForTimeout(1500)
    // Scroll inside the modal so the filled dates, reason and letter share the frame with the
    // start of the site-impact panel (the recommendation sits a full screen further down).
    const start = page.getByText('Start date', { exact: false }).first()
    await start.waitFor()
    await start.evaluate((e) => e.scrollIntoView({ block: 'start' }))
    await page.waitForTimeout(600)
    await blur(page)
    await shot(page, OUT.portal, 'mr-form')
    await page.context().close() // nothing submitted
  }
}
