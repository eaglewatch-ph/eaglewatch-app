import { test, expect as baseExpect, type Page } from './fixtures/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import fs from 'fs'
import { settleStream } from './fixtures/nav'
import { todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Head SA per client (docs/superpowers/specs/2026-10-08-head-sa-design.md). The walk:
//   1. admin makes the signed-in E2E SA the head of McDonalds (Admin > Clients),
//   2. the SA now sees a branch it is NOT assigned to (DTR, Sound-off + the My stores / All switch),
//   3. the SA acts on it (confirms a DTR cell the peer SA owns),
//   4. the SA reaches a UIR filed against a store that has no detachment,
//   5. admin removes the grant and everything narrows back.
// The fixtures come from e2e/fixtures/seed-db.mjs section 9 (rows found BY NAME below). The client is McDonalds, not
// Planet Sports: store-groups.spec.ts drives Planet Sports with this same SA.

const expect = baseExpect.configure({ timeout: 20_000 })

const CLIENT = 'McDonalds'
const PEER_BRANCH = 'E2E HeadSA Peer Branch'
const PEER_GUARD = 'E2E HeadSA Peer Guard'
const PEER_UIR_REF = 'E2E-UIR-HEADSA'
const SA_NAME = 'E2E Security Assistant'
const PEER_SA = 'E2E Peer SA'
const PEER_STORE = 'E2E HeadSA Peer Store'

const CLIENTS_PAGE = '/dashboard/admin/clients/companies'
const MCD_DTR = '/dashboard/reports/securityassistant/mcdonalds/dtr'
const MCD_SOUNDOFF = '/dashboard/reports/securityassistant/mcdonalds/soundoff'
const MCD_UIR = '/dashboard/reports/securityassistant/uir'

// getByText also matches the hidden copy of a label (desktop table + mobile cards).
const seen = (page: Page, text: string) => page.getByText(text).filter({ visible: true }).first()

// Read at load time: global-setup has already run, so sa.json exists. Unreadable or cookie-less = no SA session.
function saStateHasCookies(): boolean {
  try {
    const state = JSON.parse(fs.readFileSync('e2e/.auth/sa.json', 'utf8')) as { cookies?: unknown[] }
    return Array.isArray(state.cookies) && state.cookies.length > 0
  } catch {
    return false
  }
}

// LOCAL / CI stack only (same guard as store-groups-seed): this spec writes and deletes rows with the service role.
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`head-sa e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}
const must = <T,>(r: { data: T; error: { message: string } | null }, what: string): T => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r.data
}

// One worker, in order, for the whole file: each step builds on the previous one's grant.
test.describe.configure({ mode: 'serial' })
test.skip(
  !process.env.E2E_TEST_SA_EMAIL || !saStateHasCookies(),
  'no signed-in SA (E2E_TEST_SA_EMAIL unset, or e2e/.auth/sa.json has no cookies because the SA user is missing from this DB) — re-run seed-db.mjs, then the suite; head-SA walkthrough skipped',
)

let admin: SupabaseClient
let clientId: string
let saEmployeeId: string
let peerGuardId: string
let uirId: string

// Removes the grant and re-opens the DTR cell (re-dated to TODAY, PHT: seed-db.mjs dated it when the seed ran, which is stale
// on a long-lived local DB and can fall outside the period the DTR page opens on), whatever state a (failed) run left
// behind. Throws if a cleanup call fails.
async function restore() {
  if (!admin || !clientId || !saEmployeeId) return
  const errs: string[] = []
  const heads = await admin.from('sa_client_heads').delete().eq('client_id', clientId).eq('employee_id', saEmployeeId)
  if (heads.error) errs.push(`remove head grant: ${heads.error.message}`)
  if (peerGuardId) {
    const cell = await admin.from('dtr_entries').update({ work_date: todayPHT(), confirmed_at: null, confirmed_by: null }).eq('guard_id', peerGuardId)
    if (cell.error) errs.push(`reopen + re-date dtr cell: ${cell.error.message}`)
  }
  if (errs.length) throw new Error(`head-sa e2e restore left the DB dirty:\n${errs.join('\n')}`)
}

test.beforeAll(async () => {
  admin = db()
  clientId = (must(await admin.from('clients').select('id').eq('name', CLIENT).single(), 'client') as { id: string }).id
  saEmployeeId = (must(await admin.from('employees').select('id').eq('full_name', SA_NAME).eq('employee_type', 'sa').single(), 'e2e sa employee') as { id: string }).id
  peerGuardId = (must(await admin.from('employees').select('id').eq('full_name', PEER_GUARD).single(), 'peer guard (seed-db.mjs section 9 ran?)') as { id: string }).id
  uirId = (must(await admin.from('guard_uirs').select('id').eq('uir_ref', PEER_UIR_REF).single(), 'peer uir') as { id: string }).id
  // Start clean: no leftover grant from a killed run, and the cell open.
  await restore()
})
// A failed step must not leave the grant behind (the next run, and every later spec, would see a head SA).
test.afterAll(async () => { await restore() })

async function openHeadSaEditor(page: Page) {
  await page.goto(CLIENTS_PAGE)
  await page.getByRole('button', { name: new RegExp(CLIENT) }).filter({ visible: true }).first().click()
  const section = page.getByRole('region', { name: `Head SA for ${CLIENT}` })
  await expect(section).toBeVisible()
  await expect(section.getByRole('heading', { name: 'Head SA' })).toBeVisible()
  return section
}

// A click or fill made before the page has hydrated is lost (the section stays collapsed, the controlled search stays
// empty), so every such action retries until its visible effect is there (same pattern as store-groups.spec.ts expandAll).
async function expandAll(page: Page) {
  const collapse = page.getByRole('button', { name: 'Collapse all', exact: true })
  await expect(async () => {
    if (!(await collapse.isVisible())) await page.getByRole('button', { name: 'Expand all', exact: true }).click({ timeout: 2000 })
    await expect(collapse).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 60_000 })
}
// Each SA step starts from the SA's own session (e2e/.auth/sa.json) and the same desktop viewport.
const SA_STATE = 'e2e/.auth/sa.json'

test.describe.serial('1. admin grants the head SA', () => {
  test('Admin > Clients: add the E2E SA under Head SA and save', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const section = await openHeadSaEditor(page)
    await expect(section.getByText('No head SA set.')).toBeVisible()
    await section.getByPlaceholder('Add head SA…').fill('E2E Security')
    await section.getByRole('button', { name: new RegExp(SA_NAME) }).first().click()
    await section.getByRole('button', { name: 'Save head SAs' }).click()
    await expect(section.getByRole('status')).toHaveText('Saved')
    await expect(section.getByRole('alert')).toHaveCount(0)
    // The row chip in the client list shows the head's name (server-recomputed after the save).
    await expect(seen(page, `Head SA: ${SA_NAME}`)).toBeVisible()
    // And the grant is really stored.
    const { data } = await admin.from('sa_client_heads').select('employee_id').eq('client_id', clientId)
    expect((data ?? []).map((r: { employee_id: string }) => r.employee_id)).toEqual([saEmployeeId])
  })
})

test.describe.serial('2-4. the head SA sees and acts on a branch it is not assigned to', () => {
  test.use({ storageState: SA_STATE, viewport: { width: 1400, height: 900 } })

  test('DTR lists the peer branch; Sound-off has My stores / All and the switch narrows the list', async ({ page }) => {
    // DTR: the peer SA's branch, which the E2E SA is not assigned to. Searching auto-expands the SA group it sits under.
    await page.goto(MCD_DTR)
    await expect(async () => {
      await page.getByPlaceholder('Search branch or guard...').fill('E2E HeadSA Peer')
      await expect(seen(page, PEER_BRANCH)).toBeVisible({ timeout: 3000 })
    }).toPass({ timeout: 60_000 })

    // Sound-off: the switch exists for a head; the default view is every store of the client.
    await page.goto(MCD_SOUNDOFF)
    const nav = page.getByRole('navigation', { name: 'Stores shown' })
    const mine = nav.getByRole('link', { name: 'My stores' })
    const all = nav.getByRole('link', { name: "All McDonald's" })
    await expect(mine).toBeVisible()
    await expect(all).toBeVisible()
    await expect(all).toHaveAttribute('aria-current', 'page')
    // Anchors that are in the DOM even while every SA section is collapsed, so "narrowed" can never pass vacuously:
    // the SA filter lists one <option> per SA section, and the Branches tile counts the branches in scope.
    const peerSaOption = page.locator('select option', { hasText: PEER_SA })
    const branchesTile = page.getByText('Branches', { exact: true }).first().locator('..')
    try {
      await expandAll(page)
      await expect(seen(page, PEER_BRANCH)).toBeVisible()
      await expect(peerSaOption).toHaveCount(1)
      await expect(branchesTile).toHaveText(/^[1-9]\d*Branches$/)

      // "My stores" = own assignments only (the E2E SA has none): no peer SA section, no branches at all.
      await mine.click()
      await expect(page).toHaveURL(/[?&]mine=1/)
      await expect(page.getByRole('navigation', { name: 'Stores shown' }).getByRole('link', { name: 'My stores' })).toHaveAttribute('aria-current', 'page')
      await expect(peerSaOption).toHaveCount(0)
      await expect(branchesTile).toHaveText('0Branches')
      await expect(page.getByText(PEER_BRANCH)).toHaveCount(0)

      // "All McDonald's" brings it back.
      await page.getByRole('navigation', { name: 'Stores shown' }).getByRole('link', { name: "All McDonald's" }).click()
      await expect(page).not.toHaveURL(/[?&]mine=1/)
      await expect(peerSaOption).toHaveCount(1)
      await expandAll(page)
      await expect(seen(page, PEER_BRANCH)).toBeVisible()
    } catch (e) {
      await page.screenshot({ path: 'test-results/head-sa-soundoff.png' })   // the one failure screenshot
      throw e
    }
  })

  test('the head SA confirms a DTR cell on the peer branch (no scope error)', async ({ page }) => {
    await page.goto(MCD_DTR)
    const row = page.locator('tr', { hasText: PEER_GUARD }).first()
    await expect(async () => {
      await page.getByPlaceholder('Search branch or guard...').fill('E2E HeadSA Peer')
      await expect(row).toBeVisible({ timeout: 3000 })
    }).toPass({ timeout: 60_000 })
    // The seeded guard has exactly one entry (today); every other day is an empty "add entry" cell.
    // Entry cells carry data-entry-date (the tooltip text is not a stable hook: it changes with the cell source).
    const confirm = page.getByRole('button', { name: 'Confirm', exact: true })
    await expect(async () => {   // a cell click made before hydration opens nothing
      if (!(await confirm.isVisible())) await row.locator('td[data-entry-date]').click({ timeout: 2000 })
      await expect(confirm).toBeVisible({ timeout: 2000 })
    }).toPass({ timeout: 60_000 })
    await confirm.click()
    // The dialog closes on success and shows the server's message in place on a refusal.
    await expect(confirm).toHaveCount(0)
    await expect(page.getByText(/outside your scope/i)).toHaveCount(0)
    // The write really happened, as the SA.
    await expect.poll(async () => {
      const { data } = await admin.from('dtr_entries').select('confirmed_at').eq('guard_id', peerGuardId).single()
      return (data as { confirmed_at: string | null } | null)?.confirmed_at ? 'confirmed' : 'open'
    }).toBe('confirmed')
    // ...and the cell now carries the "confirmed by" tooltip once the page has refreshed.
    await expect(page.locator('tr', { hasText: PEER_GUARD }).first().locator('td[title*="confirmed by"]')).toBeVisible()
  })

  test('the UIR queue lists a UIR filed against a store with no detachment, and it opens', async ({ page }) => {
    await page.goto(MCD_UIR)
    await expect(page.getByRole('heading', { name: "McDonald's — UIR Approval Queue" })).toBeVisible()
    await expect(seen(page, PEER_UIR_REF)).toBeVisible()
    // The detail page does not bounce the head SA back to the queue (assertSaUirAccess).
    await page.goto(`${MCD_UIR}/${uirId}`)
    await expect(page).toHaveURL(new RegExp(`${MCD_UIR}/${uirId}$`))
    await expect(page.getByRole('heading', { name: 'Unusual Incident Report', level: 1 })).toBeVisible()
    await expect(seen(page, PEER_STORE)).toBeVisible()   // the body prints the guard and store; only the breadcrumb prints the ref
  })
})

test.describe.serial('5. admin removes the head SA and the scope narrows back', () => {
  test('Admin > Clients: remove the head SA and save', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const section = await openHeadSaEditor(page)
    await section.getByRole('button', { name: `Remove ${SA_NAME} as head SA` }).click()
    await section.getByRole('button', { name: 'Save head SAs' }).click()
    await expect(section.getByRole('status')).toHaveText('Saved')
    await expect(section.getByText('No head SA set.')).toBeVisible()
    const { data } = await admin.from('sa_client_heads').select('employee_id').eq('client_id', clientId)
    expect(data ?? []).toEqual([])
  })

  test.describe('the SA after the revoke', () => {
    test.use({ storageState: SA_STATE, viewport: { width: 1400, height: 900 } })

    test('DTR no longer lists the peer branch; the UIR is gone from the queue and its detail redirects', async ({ page }) => {
      // DTR: with no scope left the grid is the empty state, which is what proves the page rendered and narrowed.
      await page.goto(MCD_DTR)
      await settleStream(page)
      await expect(page.getByPlaceholder('Search branch or guard...')).toBeVisible()
      await expect(page.getByText('No records found.')).toBeVisible()
      await expect(page.getByText(PEER_BRANCH)).toHaveCount(0)

      // UIR queue: the section renders (heading), is empty, and the ref is gone.
      await page.goto(MCD_UIR)
      await settleStream(page)
      await expect(page.getByRole('heading', { name: "McDonald's — UIR Approval Queue" })).toBeVisible()
      await expect(page.getByText('No entries.').filter({ visible: true }).first()).toBeVisible()
      await expect(page.locator('p:text-is("Pending")').first().locator('..')).toHaveText('Pending0')
      await expect(page.getByText(PEER_UIR_REF)).toHaveCount(0)

      // The detail page bounces the SA back to the queue.
      await page.goto(`${MCD_UIR}/${uirId}`)
      await settleStream(page)
      await expect(page).toHaveURL(new RegExp(`${MCD_UIR}$`))
    })
  })
})
