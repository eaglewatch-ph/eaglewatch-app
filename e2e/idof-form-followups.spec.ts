import { test, expect as baseExpect, type Page, type Dialog } from './fixtures/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { gotoResilient } from './fixtures/nav'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

// Browser check for the IDOF ("Authorized Manhour") form follow-ups, the way an admin meets them:
//   1. desktop: preview + paper-trail checklist in a sticky right column beside the form,
//   2. phone: one column in the planned order, no sideways page scroll,
//   3. count-grid shortcuts (Copy Monday / Weekdays only) with live totals,
//   4. unsaved-changes guard: in-app links, browser Back (one dialog, Stay / Discard), reload (beforeunload),
//   5. non-blocking date warnings,
//   6. duplicate IDOF number warning across detachments,
//   7. Viber/Text screenshot prompt in the checklist,
//   8. Save and add another (paperwork-only carry-over, no prompt) and Enter = plain Save,
//   9. ledger Accounting column one-click buttons,
//   10. ledger cell: optional "Acknowledged by" name typed next to Acknowledged today,
//   11. entry form: Acknowledged by field (saved, cleared with the date) + photo hint linked to the file input,
//   12. hub Waiting on Accounting tab: its pill equals that tab's row count.
// Fixtures: the province detachment (E2E_TEST_DETACHMENT_ID) hosts the form; the NCR one hosts the "other detachment"
// row of check 6. Every row this spec creates carries the unique post/number prefix below and is deleted by id in afterAll.

const expect = baseExpect.configure({ timeout: 20_000 })

const DET = process.env.E2E_TEST_DETACHMENT_ID ?? ''
const NCR_DET = process.env.E2E_TEST_NCR_DETACHMENT_ID ?? ''
const DET_NAME = 'E2E Province Detachment'
const NCR_NAME = 'E2E NCR Detachment'
const DET_PAGE = `/dashboard/admin/clients/detachments/${DET}`
const NEW_FORM = `${DET_PAGE}/idofs/new`
// The ledger lives on the "Authorized Manhours" tab; ?tab= deep-links to it.
const MANHOURS_PAGE = `${DET_PAGE}?tab=manhours`

// Unique per run so a crashed earlier run (or a parallel session on the shared stack) can never collide.
const RUN = Date.now().toString(36)
const POST = `e2e-idofx-${RUN}`
const SHOT_DIR = 'test-results/idof-followups'

const createdIds = new Set<string>()

// LOCAL / CI stack only: this spec writes and deletes rows with the service role.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`idof-form-followups e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}

async function seedIdof(fields: Record<string, unknown>): Promise<string> {
  const { data, error } = await db()
    .from('idof_entries')
    .insert({
      detachment_id: DET, request_type: 'increase', shift: 'day', post_type: 'permanent', start_date: '2026-01-01',
      end_date: null, hours_per_day: 12, photo_urls: [],
      mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
      mon_count: 1, tue_count: 1, wed_count: 1, thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
      ...fields,
    })
    .select('id')
    .single()
  if (error || !data) throw new Error(`seed idof_entries failed: ${error?.message}`)
  createdIds.add((data as { id: string }).id)
  return (data as { id: string }).id
}

test.describe.configure({ mode: 'serial' })

let postId: string | null = null

test.beforeAll(async () => {
  if (!DET || !NCR_DET) throw new Error('E2E_TEST_DETACHMENT_ID / E2E_TEST_NCR_DETACHMENT_ID unset: source e2e/fixtures/test-env.sh')
  // The posts-comparison preview only renders for a site with an active permanent post (preview.ts), and the fixture
  // detachment has none: seed one (shape copied from ai-grammar-filing.spec.ts), removed by id in afterAll.
  const { data, error } = await db().from('detachment_posts')
    .insert({
      detachment_id: DET, post_code: `E2E${RUN}`.slice(0, 12), post_name: `${POST}-post`, shift_filter: 'DS',
      days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
      post_type: 'permanent', is_active: true,
    })
    .select('id').single()
  if (error || !data) throw new Error(`seed detachment_posts failed: ${error?.message}`)
  postId = (data as { id: string }).id
})

test.afterAll(async () => {
  if (postId) {
    const { error: pe } = await db().from('detachment_posts').delete().eq('id', postId)
    if (pe) throw new Error(`post cleanup failed: ${pe.message}`)
  }
  // Rows the UI created (checks 8) are found by the unique post prefix, then everything is deleted BY ID.
  const { data } = await db().from('idof_entries').select('id').like('post_assignment', `${POST}%`)
  for (const r of (data ?? []) as { id: string }[]) createdIds.add(r.id)
  if (createdIds.size === 0) return
  const { error } = await db().from('idof_entries').delete().in('id', [...createdIds])
  if (error) throw new Error(`cleanup failed: ${error.message}`)
})

// After a reload React can leave a hidden streamed copy (div[hidden][id^="S:"]) of a page section outside #main-content;
// the visible one is in main, so locators that run after a reload (form, fields, ledger rows) are scoped to it.
const form = (page: Page) => page.locator('#main-content form[data-dirty]')
const dirty = (page: Page) => form(page).getAttribute('data-dirty')
const field = (page: Page, name: string) => page.locator(`#main-content [name="${name}"]`)
const discardDialog = (page: Page) => page.getByRole('alertdialog', { name: 'Discard your changes?' })
const checklist = (page: Page) => page.locator('section').filter({ has: page.getByRole('heading', { name: 'Paper trail checklist' }) })

// The form is server-rendered, so it is visible (and fillable, and its Save button clickable) long before React hydrates it.
// Until then the preview panel is empty (its state is computed in a mount effect) and a click on Save is a native form
// submit that reloads the same page instead of saving. Wait until React has attached the form's submit handler.
async function formHydrated(page: Page) {
  await expect.poll(
    () => form(page).evaluate((el) => {
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps'))
      return !!key && typeof (el as unknown as Record<string, { onSubmit?: unknown }>)[key].onSubmit === 'function'
    }),
    { timeout: 60_000, message: 'the IDOF form never hydrated (no React submit handler on the <form>)' },
  ).toBe(true)
}

async function openNewForm(page: Page) {
  await gotoResilient(page, NEW_FORM, { settle: (p) => p.getByRole('heading', { name: /^New Authorized Manhour/ }) })
  await expect(form(page)).toBeVisible()
  await formHydrated(page)
}

// A page that renders on every stack, used as the "came from" entry for the Back checks. (The detachment page itself would
// do, but it reads newer columns than a stale shared local stack may have; nothing here depends on which page it is.)
const PREVIOUS_PAGE = '/dashboard/admin/clients/companies'

// Client-side navigation through Next's own router (what a <Link> click does), so history holds router-owned entries.
async function openByRouter(page: Page) {
  // A push issued before the router has hydrated can be dropped without any error: ask again while the URL has not moved.
  await expect(async () => {
    if (!new URL(page.url()).pathname.endsWith('/idofs/new')) {
      await page.evaluate((url) => (window as unknown as { next: { router: { push: (u: string) => void } } }).next.router.push(url), NEW_FORM)
    }
    await expect(page).toHaveURL(new RegExp('/idofs/new$'), { timeout: 30_000 })
  }).toPass({ timeout: 110_000 })
  await expect(form(page)).toBeVisible()
}

// Real keystrokes (user activation for beforeunload, and the form's onInput path).
async function type(page: Page, name: string, text: string) {
  const el = field(page, name)
  await el.click()
  await el.pressSequentially(text)
}

const top = (page: Page, loc: ReturnType<Page['locator']>) => loc.evaluate((el) => el.getBoundingClientRect().top)

// ───────────────────────────────────────────────────────────── 1 + 2: layout
test.describe('layout', () => {
  test('1. desktop 1440x900: preview + checklist in a sticky right column, one preview', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await openNewForm(page)
    // A start date makes the posts-comparison preview render a real line.
    await field(page, 'start_date').fill('2026-11-02')
    await field(page, 'mon_ds_count').fill('2')

    const section = checklist(page)
    await expect(section).toBeVisible()
    const firstFieldset = form(page).locator('fieldset').first()
    const fb = (await firstFieldset.boundingBox())!
    const cb = (await section.boundingBox())!
    expect(cb.x, 'checklist sits to the right of the form column').toBeGreaterThanOrEqual(fb.x + fb.width - 1)

    const preview = page.getByText(/After saving: posts vs IDOF|Temporary lines don|Pick a start date to preview|Preview paused/)
    await expect(preview).toHaveCount(1)
    const pb = (await preview.boundingBox())!
    expect(pb.x, 'preview is in the right column too').toBeGreaterThanOrEqual(fb.x + fb.width - 1)
    expect(Math.abs(pb.x - cb.x), 'preview and checklist share the column').toBeLessThanOrEqual(24)

    const column = section.locator('xpath=..')
    const t0 = await top(page, column)
    await page.getByLabel('Remarks').scrollIntoViewIfNeeded()
    await page.evaluate(() => window.scrollBy(0, 200))
    const t1 = await top(page, column)
    await form(page).getByRole('button', { name: 'Save', exact: true }).scrollIntoViewIfNeeded()
    const t2 = await top(page, column)
    const scrolled = await page.evaluate(() => window.scrollY || document.scrollingElement?.scrollTop || 0)
    test.info().annotations.push({ type: 'sticky-tops', description: `before=${t0} mid=${t1} end=${t2} scrollY=${scrolled}` })
    expect(scrolled, 'the page really scrolled').toBeGreaterThan(100)
    expect(Math.abs(t2 - t1), 'column top constant while scrolling').toBeLessThanOrEqual(2)
    expect(t2).toBeLessThanOrEqual(t0)
    expect(t2).toBeGreaterThanOrEqual(0)
    await expect(section).toBeInViewport()

    await page.screenshot({ path: `${SHOT_DIR}/desktop-1440.png` })
  })

  test('2. phone 390x844: single column in the planned order, no sideways scroll', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openNewForm(page)
    await field(page, 'start_date').fill('2026-11-02')
    await field(page, 'mon_ds_count').fill('2')

    const y = async (loc: ReturnType<Page['locator']>) => (await loc.boundingBox())!.y + (await page.evaluate(() => window.scrollY))
    const countsY = await y(page.getByText(/Combined weekly total/))
    const preview = page.getByText(/After saving: posts vs IDOF|Temporary lines don|Pick a start date to preview/)
    await expect(preview).toHaveCount(1)
    const previewY = await y(preview)
    const remarksY = await y(page.getByLabel('Remarks'))
    const checklistY = await y(checklist(page))
    const saveY = await y(form(page).getByRole('button', { name: 'Save', exact: true }))
    test.info().annotations.push({ type: 'phone-order-y', description: JSON.stringify({ countsY, previewY, remarksY, checklistY, saveY }) })
    expect(countsY).toBeLessThan(previewY)
    expect(previewY).toBeLessThan(remarksY)
    expect(remarksY).toBeLessThan(checklistY)
    expect(checklistY).toBeLessThan(saveY)

    // Single column: checklist and Save start at the form's left edge.
    const left = (await field(page, 'post_assignment').boundingBox())!.x
    const cb = (await checklist(page).boundingBox())!
    expect(Math.abs(cb.x - left)).toBeLessThanOrEqual(2)

    const overflow = await page.evaluate(() => ({ sw: document.scrollingElement!.scrollWidth, iw: window.innerWidth }))
    expect(overflow.sw).toBeLessThanOrEqual(overflow.iw)

    await page.screenshot({ path: `${SHOT_DIR}/phone-390.png`, fullPage: true })
  })
})

// ───────────────────────────────────────────────────────────── 3: count-grid shortcuts
test('3. grid shortcuts: Copy Monday to all days, Weekdays only, live totals, no submit', async ({ page }) => {
  await openNewForm(page)
  const url = page.url()
  await page.evaluate(() => { (window as unknown as { __marker: number }).__marker = 1 })
  const dayInputs = form(page).locator('input[name$="_ds_count"]')
  await expect(dayInputs).toHaveCount(7)

  await field(page, 'mon_ds_count').fill('3')
  await page.getByRole('button', { name: 'Copy Monday to all days (Day Shift)' }).click()
  for (const v of await dayInputs.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))) expect(v).toBe('3')
  await expect(page.getByText(/Combined weekly total/)).toContainText('21')
  await expect(page.locator('span.tabular-nums').filter({ hasText: 'Day Shift weekly total' })).toContainText('21')
  expect(await dirty(page)).toBe('true')

  await page.getByRole('button', { name: 'Weekdays only (Day Shift)' }).click()
  const vals = await dayInputs.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))
  expect(vals).toEqual(['3', '3', '3', '3', '3', '0', '0'])
  await expect(page.getByText(/Combined weekly total/)).toContainText('15')

  // Neither button submitted or navigated: same URL, same document, no saved notice, form still here.
  expect(page.url()).toBe(url)
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(1)
  await expect(form(page)).toBeVisible()
})

// ───────────────────────────────────────────────────────────── 4: unsaved-changes guard
// First dev compile of a route takes 20s+, longer than a router.push is given: visit every route the history checks
// below pass through, ending on the previous page so the router-owned history starts there.
async function warmRoutes(page: Page) {
  await gotoResilient(page, DET_PAGE)
  await openNewForm(page)
  await gotoResilient(page, PREVIOUS_PAGE)
}

// One Back from the form (shown a second time after a leave) to the page before it. Next keeps the discarded form instance
// mounted with its edits, so the guard may re-arm on that Back and ask again: Discard then goes back past the form. Either
// way the previous page is reached with no second form entry in between.
async function backPastForm(page: Page) {
  await page.evaluate(() => history.back())
  await expect.poll(async () => ((await discardDialog(page).isVisible()) ? 'asked' : new URL(page.url()).pathname), { timeout: 30_000 })
    .not.toBe(`${DET_PAGE}/idofs/new`)
  const asked = await discardDialog(page).isVisible()
  if (asked) await discardDialog(page).getByRole('button', { name: 'Discard' }).click()
  await expect(page).toHaveURL((u) => u.pathname === PREVIOUS_PAGE, { timeout: 30_000 })
}

test.describe('unsaved-changes guard', () => {
  test('4a. in-app links: Cancel and breadcrumb ask first; Stay keeps the page, Discard leaves', async ({ page }) => {
    // Warm the detachment page: its first dev compile takes 20s+, longer than a router.push is given below.
    await gotoResilient(page, DET_PAGE)
    await openNewForm(page)
    await type(page, 'post_assignment', `${POST}-guard`)
    expect(await dirty(page)).toBe('true')

    // Cancel link
    await form(page).getByRole('link', { name: 'Cancel' }).click()
    await expect(discardDialog(page)).toBeVisible()
    await discardDialog(page).getByRole('button', { name: 'Cancel' }).click() // Stay
    await expect(discardDialog(page)).toHaveCount(0)
    expect(new URL(page.url()).pathname).toBe(`${DET_PAGE}/idofs/new`)
    await expect(field(page, 'post_assignment')).toHaveValue(`${POST}-guard`)

    // Breadcrumb link to the detachment
    const crumb = page.locator('nav a', { hasText: DET_NAME }).first()
    await expect(crumb).toBeVisible()
    await crumb.click()
    await expect(discardDialog(page)).toBeVisible()
    await discardDialog(page).getByRole('button', { name: 'Cancel' }).click()
    expect(new URL(page.url()).pathname).toBe(`${DET_PAGE}/idofs/new`)

    // Discard navigates
    await form(page).getByRole('link', { name: 'Cancel' }).click()
    await discardDialog(page).getByRole('button', { name: 'Discard' }).click()
    await expect(page).toHaveURL(new RegExp(`${DET_PAGE}$`))

    // A clean form navigates straight away (no dialog).
    await openNewForm(page)
    await form(page).getByRole('link', { name: 'Cancel' }).click()
    await expect(page).toHaveURL(new RegExp(`${DET_PAGE}$`))
    await expect(discardDialog(page)).toHaveCount(0)
  })

  test('4b. browser Back: one dialog however many Backs, Stay stays, Discard returns to the previous page', async ({ page }) => {
    const beforeunloads: string[] = []
    page.on('dialog', (d: Dialog) => { beforeunloads.push(d.type()); void d.accept() })
    const log: string[] = []

    // History: a previous page -> (client-side navigation by Next's own router) -> new form, so the router owns both entries.
    await gotoResilient(page, PREVIOUS_PAGE)
    await openByRouter(page)
    await expect(form(page)).toBeVisible()
    // Clean form: Back would be unguarded, so edit first.
    await type(page, 'post_assignment', `${POST}-back`)
    expect(await dirty(page)).toBe('true')

    const back = () => page.evaluate(() => history.back())
    const stillOnForm = async () => {
      expect(new URL(page.url()).pathname).toBe(`${DET_PAGE}/idofs/new`)
      await expect(form(page)).toBeVisible()
      await expect(field(page, 'post_assignment')).toHaveValue(`${POST}-back`)
    }

    // single Back
    await back()
    await expect(discardDialog(page)).toBeVisible()
    log.push('1 back -> dialog')
    await stillOnForm()

    // repeated Back while open -> still the one dialog, still on the form
    await back()
    await page.waitForTimeout(500)
    await back()
    await page.waitForTimeout(500)
    await expect(page.getByRole('alertdialog')).toHaveCount(1)
    log.push('repeated back while open -> 1 dialog')
    await stillOnForm()

    // Stay
    await discardDialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await stillOnForm()
    log.push('stay -> form kept')

    // Back again after Stay is still guarded
    await back()
    await expect(discardDialog(page)).toBeVisible()
    await stillOnForm()
    log.push('back after stay -> dialog')

    // Discard -> the previous page (the detachment page we came from)
    await discardDialog(page).getByRole('button', { name: 'Discard' }).click()
    await expect(page).toHaveURL(new RegExp(`${PREVIOUS_PAGE}$`), { timeout: 30_000 })
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await expect(form(page)).toHaveCount(0) // the previous page really replaced the form before the next navigation starts
    log.push('discard -> previous page')

    // Next's client navigation still works after the guard released: open the form again and Back is unguarded when clean.
    await openByRouter(page)
    expect(await dirty(page)).toBe('false')
    await back()
    await expect(page).toHaveURL(new RegExp(`${PREVIOUS_PAGE}$`), { timeout: 30_000 })
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    log.push('clean form: back -> no dialog, previous page')

    expect(beforeunloads, 'no browser beforeunload prompts during client-side Back').toEqual([])
    test.info().annotations.push({ type: 'back-guard', description: log.join(' | ') })
  })

  test('4c. reload: beforeunload dialog only while the form has unsaved edits', async ({ page }) => {
    const seen: string[] = []
    page.on('dialog', (d: Dialog) => { seen.push(d.type()); void d.accept() })

    await openNewForm(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(form(page)).toBeVisible()
    expect(seen, 'clean form reloads silently').toEqual([])

    await type(page, 'post_assignment', `${POST}-reload`)
    expect(await dirty(page)).toBe('true')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(form(page)).toBeVisible()
    expect(seen).toEqual(['beforeunload'])
    await expect(field(page, 'post_assignment')).toHaveValue('')
  })

  // #1609: History while armed is [prev, form, guard]. Discarding a link used to PUSH the destination on top of the
  // guard copy, so Back from there showed the form twice. The guard entry is now replaced: [prev, form, dest].
  test('4d. link Discard leaves no guard copy: Back from the destination shows the form once, then the previous page', async ({ page }) => {
    page.on('dialog', (d: Dialog) => { void d.accept() })
    await warmRoutes(page)
    await openByRouter(page)
    await type(page, 'post_assignment', `${POST}-link`)
    expect(await dirty(page)).toBe('true')

    const crumb = page.locator('nav a', { hasText: DET_NAME }).first()
    await crumb.click()
    await discardDialog(page).getByRole('button', { name: 'Discard' }).click()
    await expect(page).toHaveURL((u) => u.pathname === DET_PAGE, { timeout: 60_000 })
    await expect(form(page)).toHaveCount(0)

    // Back from the destination: the form, ONCE (before the fix this was the guard copy of the form URL).
    await page.evaluate(() => history.back())
    await expect(page).toHaveURL((u) => u.pathname === `${DET_PAGE}/idofs/new`, { timeout: 30_000 })
    await expect(form(page)).toBeVisible()

    // The next Back goes to the previous page. Next keeps the discarded form instance mounted (its edits are still in
    // it), so the guard re-arms on that Back: it asks again, and Discard then goes back past the form to the previous
    // page. Either way there is no second form entry in between.
    await backPastForm(page)
  })

  // #1609: a successful save is a server-action redirect (a push); the form now asks for a replace.
  test('4e. after a successful Save, Back from the detachment page shows the form once, then the page before', async ({ page }) => {
    page.on('dialog', (d: Dialog) => { void d.accept() })
    // Prefixed with POST so afterAll's prefix sweep catches it even if the redirect assertion times out. No hyphen after POST:
    // check 8 lists rows with `${POST}-%` in this detachment and expects exactly A and B.
    const name = `${POST}save`
    await warmRoutes(page)
    await openByRouter(page)
    await type(page, 'post_assignment', name)
    await field(page, 'start_date').fill('2026-11-02')
    await field(page, 'mon_ds_count').fill('2')
    expect(await dirty(page)).toBe('true')
    await form(page).getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page).toHaveURL((u) => u.pathname === DET_PAGE, { timeout: 60_000 })
    const { data } = await db().from('idof_entries').select('id').eq('detachment_id', DET).like('post_assignment', `${name}%`)
    for (const r of (data ?? []) as { id: string }[]) createdIds.add(r.id)
    expect(data ?? [], 'the save created exactly one row').toHaveLength(1)

    await page.evaluate(() => history.back())
    await expect(page).toHaveURL((u) => u.pathname === `${DET_PAGE}/idofs/new`, { timeout: 30_000 })
    await expect(form(page)).toBeVisible()
    await backPastForm(page)
  })

  // #1612: the layout's skip link used to push a null-state fragment entry above the guard, so Back + Discard (go(-2))
  // landed on the form's own entry and fell back to the detachment page.
  test('4f. skip link adds no history entry; Back then Discard lands on the page before the form', async ({ page }) => {
    page.on('dialog', (d: Dialog) => { void d.accept() })
    await warmRoutes(page)
    await openByRouter(page)
    await type(page, 'post_assignment', `${POST}-skip`)
    expect(await dirty(page)).toBe('true')

    const lengthBefore = await page.evaluate(() => history.length)
    await page.locator('a[href="#main-content"]').focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#main-content')
    expect(await page.evaluate(() => history.length), 'the skip link added no history entry').toBe(lengthBefore)
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('main-content')
    await expect(discardDialog(page)).toHaveCount(0)

    await page.evaluate(() => history.back())
    await expect(discardDialog(page)).toBeVisible()
    expect(new URL(page.url()).pathname).toBe(`${DET_PAGE}/idofs/new`)
    await discardDialog(page).getByRole('button', { name: 'Discard' }).click()
    await expect(page).toHaveURL((u) => u.pathname === PREVIOUS_PAGE, { timeout: 30_000 })
    expect(new URL(page.url()).pathname).not.toBe(DET_PAGE)
  })
})

// ───────────────────────────────────────────────────────────── 5: date warnings
test('5. date warnings: received before reported shows an amber hint and Save stays enabled', async ({ page }) => {
  await openNewForm(page)
  const save = form(page).getByRole('button', { name: 'Save', exact: true })
  await field(page, 'reported_date').fill('2026-10-10')
  await field(page, 'received_date').fill('2026-10-05')
  const hint = page.getByText('Received date is before the reported date.')
  await expect(hint).toBeVisible()
  await expect(hint).toHaveClass(/amber/)
  await expect(save).toBeEnabled()
  // Fixing the date removes the hint.
  await field(page, 'received_date').fill('2026-10-12')
  await expect(hint).toHaveCount(0)
  await expect(save).toBeEnabled()
})

// ───────────────────────────────────────────────────────────── 6: duplicate IDOF number
test('6. duplicate IDOF number on another detachment warns (case-insensitive) with a link', async ({ page }) => {
  const number = `E2E-DUP-${RUN.toUpperCase()}`
  const otherId = await seedIdof({ detachment_id: NCR_DET, post_assignment: `${POST}-dup`, idof_number: number })
  await openNewForm(page)
  const started = Date.now()
  await type(page, 'idof_number', number.toLowerCase())
  const warning = page.getByText(new RegExp(`already used on ${NCR_NAME}, ${POST}-dup`))
  await expect(warning).toBeVisible({ timeout: 10_000 })
  const elapsed = Date.now() - started
  test.info().annotations.push({ type: 'dup-warning-ms', description: String(elapsed) })
  await expect(page.locator("div.border-amber-300").filter({ hasText: "already used on" })).toBeVisible()
  const li = page.locator('li').filter({ hasText: 'already used on' })
  const link = li.getByRole('link', { name: 'View' })
  await expect(link).toBeVisible()
  expect(await link.getAttribute('href')).toContain(otherId)
  expect(await link.getAttribute('href')).toContain(NCR_DET)
  // Save is not blocked.
  await expect(form(page).getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
})

// ───────────────────────────────────────────────────────────── 7: checklist screenshot prompt
test('7. checklist: Viber/Text with no photo prompts for the screenshot; its button focuses the upload', async ({ page }) => {
  await openNewForm(page)
  const prompt = page.getByText('Viber/Text IDOF: attach the screenshot')
  await expect(prompt).toHaveCount(0)
  await field(page, 'idof_type').selectOption('viber')
  await expect(prompt).toBeVisible()
  await field(page, 'idof_type').selectOption('email')
  await expect(prompt).toHaveCount(0)
  await field(page, 'idof_type').selectOption('text')
  await expect(prompt).toBeVisible()

  await page.getByRole('button', { name: 'Go to upload' }).click()
  await expect
    .poll(() => page.evaluate(() => {
      const a = document.activeElement as HTMLInputElement | null
      return a ? `${a.tagName}:${a.type}` : 'none'
    }))
    .toBe('INPUT:file')
})

// ───────────────────────────────────────────────────────────── 8: Save and add another
test('8. Save and add another carries only the paperwork; Enter in a field is a plain Save', async ({ page }) => {
  const dialogs: string[] = []
  page.on('dialog', (d: Dialog) => { dialogs.push(d.type()); void d.accept() })
  const number = `E2E-ADD-${RUN.toUpperCase()}`

  await gotoResilient(page, DET_PAGE)
  await openNewForm(page)
  await type(page, 'post_assignment', `${POST}-A`)
  await field(page, 'start_date').fill('2026-11-02')
  await field(page, 'mon_ds_count').fill('2')
  await type(page, 'idof_number', number)
  await field(page, 'idof_type').selectOption('form')
  await field(page, 'reported_date').fill('2026-10-10')
  await field(page, 'received_date').fill('2026-10-11')
  await field(page, 'remarks').fill('e2e paperwork remark')
  expect(await dirty(page)).toBe('true')

  await form(page).getByRole('button', { name: 'Save and add another' }).click()
  await expect(page).toHaveURL(/\/idofs\/new\?.*fromIdof=/, { timeout: 30_000 })
  await expect(page.getByRole('heading', { level: 1, name: /^New Authorized Manhour/ })).toContainText('(same paperwork as the last one)')
  // Paperwork carried, the rest blank.
  await expect(field(page, 'idof_number')).toHaveValue(number)
  await expect(field(page, 'idof_type')).toHaveValue('form')
  await expect(field(page, 'reported_date')).toHaveValue('2026-10-10')
  await expect(field(page, 'received_date')).toHaveValue('2026-10-11')
  await expect(field(page, 'remarks')).toHaveValue('e2e paperwork remark')
  // Each line gets its own accounting notice and confirmation: the dates are never carried.
  await expect(field(page, 'accounting_informed_at')).toHaveValue('')
  await expect(field(page, 'accounting_confirmed_at')).toHaveValue('')
  await expect(field(page, 'post_assignment')).toHaveValue('')
  await expect(field(page, 'start_date')).toHaveValue('')
  await expect(field(page, 'mon_ds_count')).toHaveValue('0')
  // The navigation did not trigger the unsaved-changes prompt, and the new form is clean.
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(dialogs, 'no beforeunload prompt on the redirect').toEqual([])
  expect(await dirty(page)).toBe('false')

  // Clean form: Back shows no dialog.
  await page.evaluate(() => history.back())
  await page.waitForTimeout(1_000)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(dialogs).toEqual([])

  // Enter in a text field on a fresh form = plain Save: lands on the usual destination, no fromIdof.
  await openNewForm(page)
  await type(page, 'post_assignment', `${POST}-B`)
  await field(page, 'start_date').fill('2026-11-03')
  await field(page, 'post_assignment').press('Enter')
  await expect(page).toHaveURL((u) => u.pathname === DET_PAGE, { timeout: 30_000 })
  expect(page.url()).not.toContain('fromIdof')
  expect(dialogs).toEqual([])

  // Both rows really exist (checked through the service role, scoped to this run's prefix).
  const { data } = await db().from('idof_entries').select('id,post_assignment,idof_number,remarks').eq('detachment_id', DET).like('post_assignment', `${POST}-%`)
  const rows = (data ?? []) as { id: string; post_assignment: string; idof_number: string | null }[]
  for (const r of rows) createdIds.add(r.id)
  expect(rows.map((r) => r.post_assignment).sort()).toEqual([`${POST}-A`, `${POST}-B`])
  expect(rows.find((r) => r.post_assignment === `${POST}-A`)?.idof_number).toBe(number)
})

// ───────────────────────────────────────────────────────────── 9: ledger Accounting column
test('9. ledger Accounting column: Sent today / Acknowledged today fill only their dates', async ({ page }) => {
  const today = todayPHT()
  const mmdd = today.slice(5)
  const idA = await seedIdof({ post_assignment: `${POST}-acc-a`, accounting_informed_at: null, accounting_confirmed_at: null })
  const idB = await seedIdof({ post_assignment: `${POST}-acc-b`, accounting_informed_at: null, accounting_confirmed_at: null })

  await gotoResilient(page, MANHOURS_PAGE)
  await expect(page.getByRole('columnheader', { name: 'Accounting' }).first()).toBeVisible()
  const rowA = page.locator('#main-content tr').filter({ hasText: `${POST}-acc-a` })
  await expect(rowA).toHaveCount(1)
  await expect(rowA.getByRole('button', { name: 'Sent today' })).toBeVisible()
  await expect(rowA.getByRole('button', { name: 'Acknowledged today' })).toBeVisible()

  const snapshot = async (id: string) => {
    const { data, error } = await db().from('idof_entries').select('*').eq('id', id).single()
    if (error) throw new Error(error.message)
    return data as Record<string, unknown>
  }
  const before = await snapshot(idA)
  const unchanged = (a: Record<string, unknown>, b: Record<string, unknown>, except: string[]) =>
    Object.keys(a).filter((k) => !except.includes(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]))

  await rowA.getByRole('button', { name: 'Sent today' }).click()
  await expect(rowA).toContainText(`Sent ${mmdd}`)
  await expect(rowA.getByRole('button', { name: 'Sent today' })).toHaveCount(0)
  await expect(rowA.getByRole('button', { name: 'Acknowledged today' })).toBeVisible()
  const afterInformed = await snapshot(idA)
  expect(afterInformed.accounting_informed_at).toBe(today)
  expect(afterInformed.accounting_confirmed_at).toBeNull()
  // #1675: the trigger stamps who sent it (the signed-in admin) along with the date.
  const adminEmail = process.env.E2E_TEST_ADMIN_EMAIL
  if (!adminEmail) throw new Error('E2E_TEST_ADMIN_EMAIL unset: source e2e/fixtures/test-env.sh')
  const { data: users, error: usersError } = await db().auth.admin.listUsers({ perPage: 200 })
  if (usersError) throw new Error(usersError.message)
  const adminUser = users.users.find((u) => u.email?.toLowerCase() === adminEmail.toLowerCase())
  if (!adminUser) throw new Error(`[e2e] no auth user for ${adminEmail} (run e2e/fixtures/seed-db.mjs)`)
  expect(afterInformed.accounting_informed_by).toBe(adminUser.id)
  expect(unchanged(before, afterInformed, ['accounting_informed_at', 'accounting_informed_by', 'updated_at'])).toEqual([])

  await rowA.getByRole('button', { name: 'Acknowledged today' }).click()
  await expect(rowA).toContainText(`Acknowledged ${mmdd}`)
  await expect(rowA.getByRole('button', { name: 'Acknowledged today' })).toHaveCount(0)
  const afterConfirmed = await snapshot(idA)
  expect(afterConfirmed.accounting_informed_at).toBe(today)
  expect(afterConfirmed.accounting_confirmed_at).toBe(today)
  expect(afterConfirmed.accounting_informed_by).toBe(afterInformed.accounting_informed_by)
  expect(unchanged(before, afterConfirmed, ['accounting_informed_at', 'accounting_informed_by', 'accounting_confirmed_at', 'updated_at'])).toEqual([])

  // Confirming a row that was never marked informed fills both.
  const rowB = page.locator('#main-content tr').filter({ hasText: `${POST}-acc-b` })
  const beforeB = await snapshot(idB)
  await rowB.getByRole('button', { name: 'Acknowledged today' }).click()
  await expect(rowB).toContainText(`Acknowledged ${mmdd}`)
  await expect(rowB).toContainText(`Sent ${mmdd}`)
  const afterB = await snapshot(idB)
  expect(afterB.accounting_informed_at).toBe(today)
  expect(afterB.accounting_confirmed_at).toBe(today)
  expect(afterB.accounting_informed_by).toBe(afterInformed.accounting_informed_by)
  expect(unchanged(beforeB, afterB, ['accounting_informed_at', 'accounting_informed_by', 'accounting_confirmed_at', 'updated_at'])).toEqual([])

  // Survives a reload (it was saved, not just painted).
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.locator('#main-content tr').filter({ hasText: `${POST}-acc-a` })).toContainText(`Acknowledged ${mmdd}`)
})

// ───────────────────────────────────────────────────────────── 10: ledger cell "Acknowledged by"
// The acknowledging person is usually not an app user, so the ledger cell takes a typed name next to the button.
// (Test 9 clicks Acknowledged today with the box empty: accounting_confirmed_by_name stays null there, so its
// "only the dates change" snapshot checks need no change for this column.)
test('10. ledger cell: a typed "Acknowledged by" name is saved (trimmed) with Acknowledged today and shown in the title', async ({ page }) => {
  const today = todayPHT()
  const mmdd = today.slice(5)
  const typed = '  Maria Santos  '
  const name = 'Maria Santos'
  const id = await seedIdof({ post_assignment: `${POST}-ackname`, accounting_informed_at: null, accounting_confirmed_at: null })

  await gotoResilient(page, MANHOURS_PAGE)
  const row = page.locator('#main-content tr').filter({ hasText: `${POST}-ackname` })
  await expect(row).toHaveCount(1)
  const box = row.getByLabel('Acknowledged by (optional)')
  await expect(box).toBeVisible()
  await box.fill(typed)
  await row.getByRole('button', { name: 'Acknowledged today' }).click()

  await expect(row).toContainText(`Acknowledged ${mmdd}`)
  // The title carries the full date and who acknowledged it; the box is gone once the date is set.
  await expect(row.getByTitle(`Acknowledged ${today} by ${name}`, { exact: true })).toBeVisible()
  await expect(row.getByLabel('Acknowledged by (optional)')).toHaveCount(0)
  const { data, error } = await db().from('idof_entries').select('accounting_confirmed_at,accounting_confirmed_by_name').eq('id', id).single()
  if (error) throw new Error(error.message)
  expect(data).toEqual({ accounting_confirmed_at: today, accounting_confirmed_by_name: name })

  await row.screenshot({ path: `${SHOT_DIR}/ledger-acknowledged-by.png` })

  // Saved, not just painted: the reloaded ledger reads the name back from the row.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(
    page.locator('#main-content tr').filter({ hasText: `${POST}-ackname` }).getByTitle(`Acknowledged ${today} by ${name}`, { exact: true }),
  ).toBeVisible()
})

// ───────────────────────────────────────────────────────────── 11: entry form "Acknowledged by" + photo hint
test('11. entry form: Acknowledged by is saved with the date, cleared with it; the photo hint describes the file input', async ({ page }) => {
  const today = todayPHT()
  const name = 'Jose Rizal'
  const id = await seedIdof({
    post_assignment: `${POST}-ackform`,
    accounting_informed_at: addDaysPHT(today, -3),
    accounting_confirmed_at: addDaysPHT(today, -1),
    accounting_confirmed_by_name: null,
  })
  const editUrl = `${DET_PAGE}/idofs/${id}`
  const openEdit = () => gotoResilient(page, editUrl, { settle: (p) => p.getByRole('heading', { name: 'Edit Authorized Manhour' }) })
  const saved = async () => {
    await form(page).getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page).toHaveURL((u) => u.pathname === DET_PAGE, { timeout: 60_000 })
  }
  const read = async () => {
    const { data, error } = await db().from('idof_entries').select('accounting_confirmed_at,accounting_confirmed_by_name').eq('id', id).single()
    if (error) throw new Error(error.message)
    return data as { accounting_confirmed_at: string | null; accounting_confirmed_by_name: string | null }
  }

  await openEdit()
  await expect(form(page)).toBeVisible()
  await formHydrated(page)
  await expect(field(page, 'accounting_confirmed_at')).toHaveValue(addDaysPHT(today, -1))
  const nameBox = form(page).getByLabel('Acknowledged by', { exact: true })
  await expect(nameBox).toBeVisible()
  await expect(nameBox).toHaveValue('')

  // The photo hint is the file input's accessible description: its id is listed in aria-describedby.
  const hint = form(page).getByText(/Upload one or more supporting photos/)
  await expect(hint).toBeVisible()
  const hintId = await hint.evaluate((el) => el.id)
  expect(hintId, 'the photo hint has an id to point at').not.toBe('')
  const describedBy = await form(page).locator('input[type="file"]').first().evaluate((el) => el.getAttribute('aria-describedby') ?? '')
  expect(describedBy.split(/\s+/), 'photo input aria-describedby lists the hint id').toContain(hintId)

  // Typed with stray spaces: stored trimmed, the date untouched.
  await nameBox.fill(`  ${name}  `)
  await field(page, 'accounting_confirmed_at').locator('xpath=ancestor::div[contains(@class,"grid")][1]')
    .screenshot({ path: `${SHOT_DIR}/form-accounting-pair.png` })
  await saved()
  expect(await read()).toEqual({ accounting_confirmed_at: addDaysPHT(today, -1), accounting_confirmed_by_name: name })

  // The saved name comes back into the form; clearing the acknowledged date clears the name with it.
  await openEdit()
  await formHydrated(page)
  await expect(form(page).getByLabel('Acknowledged by', { exact: true })).toHaveValue(name)
  await field(page, 'accounting_confirmed_at').fill('')
  await saved()
  expect(await read()).toEqual({ accounting_confirmed_at: null, accounting_confirmed_by_name: null })
})

// ───────────────────────────────────────────────────────────── 12: hub Waiting on Accounting tab pill (beside the tab, not inside it)
const HUB = '/dashboard/admin/clients/idof'
test('12. hub: the Waiting on Accounting tab shows a pill equal to its own row count', async ({ page }) => {
  const today = todayPHT()
  // Sent 8 days ago (the rule is 7+) and never acknowledged.
  await seedIdof({ post_assignment: `${POST}-waiting`, accounting_informed_at: addDaysPHT(today, -8), accounting_confirmed_at: null })
  // The tab strip is `hidden lg:flex`: desktop width only.
  await page.setViewportSize({ width: 1440, height: 900 })

  // The strip is a grid div; the role="tablist" inside it is `display: contents` and holds only the tabs. The count
  // pill is a SIBLING of the tablist (a link inside a tab would nest <a> in <a>), wrapped in <span data-tab-badge="accounting">:
  // that span holds the badge link ("N waiting on Accounting — show them") around the number span ("N waiting on Accounting").
  const tablist = page.getByRole('tablist', { name: 'IDOF hub tabs' })
  const strip = tablist.locator('xpath=..')
  const badge = page.locator('[data-tab-badge="accounting"]')
  const pill = badge.locator('span[aria-label$=" waiting on Accounting"]')
  const badgeLink = badge.getByRole('link')
  // The pill comes from the user-scoped nav count and the hub total from the history query: both are read from the
  // pages themselves (no DB shortcut) and re-read together, so a row another session writes between them cannot flake it.
  await expect(async () => {
    await gotoResilient(page, HUB)
    await expect(tablist).toBeVisible()
    await expect(pill).toHaveCount(1)
    // The badge's own link is what users click: it goes to the Waiting on Accounting tab the total below is read from.
    await expect(badgeLink).toHaveAttribute('href', /\/waiting-on-accounting$/)
    const label = (await pill.getAttribute('aria-label')) ?? ''
    const pillCount = Number(/^(\d+) waiting on Accounting$/.exec(label)?.[1])
    expect(Number.isInteger(pillCount), `pill aria-label "${label}" is "N waiting on Accounting"`).toBe(true)

    // The tab shows its row total under the table: "1–25 of N", or "0 rows".
    await gotoResilient(page, `${HUB}/waiting-on-accounting`)
    const total = await page.getByText(/^(0 rows|\d+–\d+ of [\d,]+)$/).first().innerText()
    const hubCount = total === '0 rows' ? 0 : Number(/of ([\d,]+)$/.exec(total)![1].replace(/,/g, ''))
    expect(pillCount, 'this run seeded one waiting row').toBeGreaterThanOrEqual(1)
    expect(pillCount).toBe(hubCount)
  }).toPass({ timeout: 90_000 })

  await gotoResilient(page, HUB)
  await expect(pill).toBeVisible()
  // The tablist is `display: contents` (no box), so shoot the strip that holds the tabs and the pills.
  await strip.screenshot({ path: `${SHOT_DIR}/hub-waiting-pill.png` })
})
