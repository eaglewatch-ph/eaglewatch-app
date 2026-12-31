import { test, expect } from './fixtures/test'
import type { Locator, Page } from './fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { gotoResilient, settleStream } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// The applicants line, end to end: the applicant's phone, HR's page and the room screen together. It catches what the
// unit tests cannot: cookies, grants and reply shapes meeting a real database.
//
// The database is shared, so other people may be in today's line: every assertion is on this run's own number, and only
// this run's own person is deleted at the end.

const HR = '/dashboard/admin/human-resources/applicants'
const NO_ONE = { cookies: [], origins: [] }

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) throw new Error(`Refusing to write to ${url} (local only).`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** The line is closed from 23:55 Manila and the new day starts at midnight: a run across either would fail for that. */
function lineClosedSoon(): boolean {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())
  return clock >= '23:50' || clock < '00:05'
}

const todayInManila = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())

/** Unique per run, letters only, and plainly made up. */
const madeUpName = () => `Walk${Array.from({ length: 8 }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('')}`
const madeUpCell = () => `0900${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`

/** What the value beside a Line settings heading says. */
const setting = (dialog: Locator, heading: string) => dialog.locator('dt', { hasText: heading }).locator('xpath=..').locator('span').first()

/** A click or a typed value before React has taken the page over is lost, so wait until the page has gone quiet. */
async function open(page: Page, path: string, settle?: (p: Page) => Locator) {
  await gotoResilient(page, path, { settle })
  await page.waitForLoadState('networkidle')
}

async function lineSettings(hr: Page): Promise<{ screenKey: string; code: string }> {
  await hr.getByRole('button', { name: 'Line settings' }).click()
  const dialog = hr.getByRole('dialog', { name: 'Line settings' })
  await expect(setting(dialog, 'Room code today')).toHaveText(/^\d{4}$/)
  const screenKey = (await setting(dialog, 'Screen key').textContent()) ?? ''
  const code = (await setting(dialog, 'Room code today').textContent()) ?? ''
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()
  return { screenKey, code }
}

test.describe('Applicants line', () => {
  test.skip(lineClosedSoon(), 'The line is closed from 23:55 to midnight Manila; skipped from 23:50 to 00:05.')

  const lastName = madeUpName()
  /** The two settings this walk needs, as they were before it; null when they needed no change. */
  let settingsBefore: { table_count: number; paused: boolean } | null = null

  test.beforeAll(async () => {
    const sb = admin()
    const { data, error } = await sb.from('applicant_line_settings').select('table_count, paused').single()
    if (error) throw new Error(`Could not read the line settings: ${error.message}`)
    if (data.paused || data.table_count < 3) {
      settingsBefore = data
      const changed = await sb.from('applicant_line_settings').update({ paused: false, table_count: Math.max(data.table_count, 3) }).eq('id', true)
      if (changed.error) throw new Error(`Could not open the line: ${changed.error.message}`)
    }
  })

  test.afterAll(async () => {
    const sb = admin()
    // Found by day and picked out here, so no name goes into a request address; the visit, events and phone go with it.
    const mine = await sb.from('applicants').select('id, last_name').eq('last_visit_date', todayInManila()).order('created_at', { ascending: false })
    if (mine.error) throw new Error(`Could not find the walk's applicant: ${mine.error.message}`)
    for (const row of mine.data.filter((r) => r.last_name === lastName)) {
      const gone = await sb.from('applicants').delete().eq('id', row.id)
      if (gone.error) throw new Error(`Could not delete the walk's applicant: ${gone.error.message}`)
    }
    if (settingsBefore) await sb.from('applicant_line_settings').update(settingsBefore).eq('id', true)
  })

  test('a phone signs up, is called to Table 3, and finishes without seeing a status', async ({ browser, page: hr }) => {
    await open(hr, HR)
    const { screenKey, code } = await lineSettings(hr)

    // the default context is a signed-in admin, which would hide a sign-in redirect
    const phoneContext = await browser.newContext({ storageState: NO_ONE, viewport: { width: 375, height: 812 } })
    const screenContext = await browser.newContext({ storageState: NO_ONE, viewport: { width: 1280, height: 720 } })
    try {
      const phone = await phoneContext.newPage()
      await open(phone, '/apply')
      await phone.getByLabel('First name', { exact: true }).fill('Testa')
      await phone.getByLabel('Last name', { exact: true }).fill(lastName)
      await phone.getByLabel('Cell number', { exact: true }).fill(madeUpCell())
      await phone.getByLabel('Position you are applying for').selectOption('security_guard')
      await phone.getByRole('radio', { name: 'Yes' }).check()
      await phone.getByRole('checkbox').check()
      await phone.getByLabel('Room code', { exact: true }).fill(code)
      await phone.getByRole('button', { name: 'Get my number' }).click()
      await expect(phone.getByText('Your number')).toBeVisible()
      const number = (await phone.getByText(/^\d{3}$/).textContent())!

      const screen = await screenContext.newPage()
      await open(screen, '/apply/screen', (p) => p.getByRole('button', { name: 'Open the screen' }))
      await screen.getByLabel('Screen key (HR: Applicants, Line settings)').fill(screenKey)
      await screen.getByRole('button', { name: 'Open the screen' }).click()
      await expect(screen.getByRole('heading', { name: 'Now calling' })).toBeVisible()

      await hr.reload({ waitUntil: 'networkidle' })
      await settleStream(hr)
      await hr.getByLabel('My table').selectOption('3')
      // "Call next" takes the lowest number waiting: press it only when that is ours, or it would call someone else's
      const lower = await admin()
        .from('applicant_visits')
        .select('id', { count: 'exact', head: true })
        .eq('visit_date', todayInManila())
        .eq('line_state', 'waiting')
        .lt('number', Number(number))
      if (lower.count === 0) await hr.getByRole('button', { name: 'Call next' }).click()
      else await hr.getByRole('button', { name: `Call number ${number}`, exact: true }).click()

      await expect(phone.getByText('Go to Table 3')).toBeVisible({ timeout: 30_000 })
      const calling = screen.getByRole('listitem').filter({ hasText: number })
      await expect(calling).toContainText('Table 3', { timeout: 30_000 })

      await hr.getByRole('button', { name: `Open number ${number}`, exact: true }).click()
      const file = hr.getByRole('dialog', { name: `Testa ${lastName}` })
      await file.getByRole('button', { name: 'Requirement Completion', exact: true }).click()
      const status = hr.getByRole('dialog', { name: 'Requirement Completion' })
      await status.getByLabel('NBI clearance').check()
      await status.getByRole('button', { name: 'Save status' }).click()
      await expect(status).toBeHidden()
      await expect(file.getByText('Missing: NBI clearance', { exact: true })).toBeVisible()

      await expect(phone.getByText('You are finished in the line for today.', { exact: false })).toBeVisible({ timeout: 30_000 })
      await expect(phone.getByText(/Requirement|NBI|Missing/)).toHaveCount(0)
      const reply = await (await phone.request.get('/api/public/apply/state')).text()
      expect(reply).not.toMatch(/requirement|nbi|lacking|stage/i)
    } finally {
      await phoneContext.close()
      await screenContext.close()
    }
  })
})
