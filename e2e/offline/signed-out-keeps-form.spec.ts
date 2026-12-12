import { test, expect, type BrowserContext, type Locator, type Page } from '../fixtures/test'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { stringFromBase64URL } from '@supabase/ssr'
import { authStorageKey, combineChunksSync } from '../../lib/offline/local-session'
import { SIGNED_OUT_MESSAGE } from '../../lib/offline/offline-save-error'
import { buildStorageState } from '../fixtures/global-setup'
import { isLocalSupabaseUrl } from '../fixtures/local-url.mjs'
import {
  MAIN_FORM,
  UIR_PATH,
  fillUir,
  guardUserId,
  hasPortalState,
  openShell,
  portalUserId,
  renewGuardState,
  submitUir,
  useGuard,
} from './helpers'

// #2034 / #2053, the real-browser half. A user whose session is gone submits an offline-capable form ONLINE. Next's client
// reducer navigates the tab for an action that answers with a redirect, which unmounts the form and loses the typed report,
// so the signed-out answer must be one that does NOT navigate: the middleware's 401 text/plain for a request with no
// session at all, and an action-thrown Error (digest EW_SIGNED_OUT) when the session is revoked server-side while the cookie
// JWT is still valid. A unit test that mocks the router cannot prove this; only the real reducer can.
//
// Two forms, because the two cases need different actions:
//   - No session at all (cookies cleared): the middleware answers before any action runs, so any offline-capable form proves it.
//     The guard UIR form does (the guard self-filing Beyond 12 form this spec used to submit is retired).
//   - Session revoked server-side while the JWT is valid: only an action that asks the auth service (supabase.auth.getUser() ->
//     throwSignedOut) can notice. submitGuardUIR verifies the JWT locally by design (a deliberate performance choice) and would
//     submit normally, so this case targets the supervisor Beyond 12 form: fileBeyond12 starts with that server-side check.
//
// The revoke is SCOPED to a session this spec signs in for itself: the shared supervisor.json (loaded by ~16 other specs, some in
// parallel workers) is never touched. The revoked test signs the seeded supervisor in again for its own storage state and ends
// only that session ('local' sign-out); the other sessions of the account, supervisor.json's included, stay valid.
//
// Production build (E2E_SERVER=start, as e2e.yml does), the seeded offline guard A and the seeded supervisor; each describe skips
// itself without its account.

const TYPED = 'Relief did not arrive, synthetic e2e text'
const B12_NEW_PATH = '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new'

// The form is still the same mounted one: same URL, the message shown, the typed report still in the field, and the
// button usable again (not busy, not replaced by an error page or the login page).
//
// A navigation away can come LATE: the rejected action clears the auth cookies, the browser client then reports a
// sign-out, and a handler that routes to /login fires a few hundred ms after the message is already on screen (the CI
// failure this guards against). So seeing the message is not enough: hold the page for SETTLE_MS and require the URL to
// stay on the form the whole time, then assert the rest.
const SETTLE_MS = 2000
async function expectFormKept(page: Page, kept: { url: string; field: Locator; button: Locator }) {
  await expect(page.getByText(SIGNED_OUT_MESSAGE)).toBeVisible()
  const until = Date.now() + SETTLE_MS
  while (Date.now() < until) {
    expect(page.url()).toBe(kept.url)
    await page.waitForTimeout(100)
  }
  await expect(page).toHaveURL(kept.url)
  await expect(kept.field).toHaveValue(TYPED)
  await expect(kept.button).toBeEnabled()
}

test.describe('no session at all, guard UIR form', () => {
  useGuard(test, 'a')

  // A cleared-cookie test does not revoke anything, but keep the guard's state fresh like shared-phone.spec.ts.
  test.afterEach(async () => {
    await renewGuardState('a')
  })

  test('no session at all (cookies cleared): submit keeps the tab on the form, shows the signed-out message, keeps the text', async ({ page, context }) => {
    await page.goto(UIR_PATH)
    await expect(openShell(page, guardUserId('a'))).toBeVisible()
    await expect(page.locator(MAIN_FORM).first()).toBeVisible()
    await fillUir(page, TYPED)
    await context.clearCookies()
    await submitUir(page)
    await expectFormKept(page, { url: page.url(), field: page.locator('#what_text'), button: page.getByRole('button', { name: 'Submit UIR' }) })
  })
})

// The access token of the page's own session cookie (the JWT the cookie still carries as valid).
async function sessionAccessToken(context: BrowserContext): Promise<string> {
  const key = authStorageKey(process.env.NEXT_PUBLIC_SUPABASE_URL ?? 'http://127.0.0.1:55321')
  const byName = new Map((await context.cookies()).map((c) => [c.name, c.value]))
  const joined = combineChunksSync(key, (name) => byName.get(name))
  if (!joined) throw new Error('the page has no session cookie')
  const json = joined.startsWith('base64-') ? stringFromBase64URL(joined.slice('base64-'.length)) : joined
  return (JSON.parse(json) as { access_token: string }).access_token
}

// This spec's OWN supervisor session (a fresh sign-in, so its own session row), never the shared supervisor.json.
const OWN_SUPERVISOR_STATE = path.join(__dirname, '..', '.auth', 'offline-signed-out-supervisor.json')

test.describe('session revoked server-side, supervisor Beyond 12 form', () => {
  test.use({ storageState: OWN_SUPERVISOR_STATE })
  test.skip(
    !hasPortalState('supervisor') || !process.env.E2E_TEST_SUPERVISOR_EMAIL,
    'No seeded supervisor (E2E_TEST_SUPERVISOR_EMAIL + E2E_TEST_SUPERVISOR_ID, run e2e/fixtures/seed-db.mjs).',
  )

  // A new sign-in is a new auth session (the local stack keeps no single-session-per-user limit), so revoking it below cannot
  // reach supervisor.json's session. Written per describe run (a retry signs in again, as the revoked one is gone).
  test.beforeAll(async () => {
    fs.mkdirSync(path.dirname(OWN_SUPERVISOR_STATE), { recursive: true })
    fs.writeFileSync(OWN_SUPERVISOR_STATE, JSON.stringify(await buildStorageState(process.env.E2E_TEST_SUPERVISOR_EMAIL!), null, 2))
  })
  test.afterAll(() => {
    fs.rmSync(OWN_SUPERVISOR_STATE, { force: true })
  })

  test('session revoked server-side while the cookie JWT is still valid: the action throws signed-out and the form stays', async ({ page, context }) => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
    if (!isLocalSupabaseUrl(url)) throw new Error(`Refusing to touch ${url} (local only).`)
    await page.goto(`${B12_NEW_PATH}?det=${process.env.E2E_TEST_DETACHMENT_ID!}`)
    await expect(openShell(page, portalUserId('supervisor'))).toBeVisible()
    await expect(page.locator(MAIN_FORM).first()).toBeVisible()
    await page.getByLabel('Extending guard').selectOption(process.env.E2E_TEST_GUARD_ID!)
    await page.locator('#reason').fill(TYPED)
    const formUrl = page.url()

    const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
    // 'local' deletes only the session row named by this JWT's session_id claim (GoTrue's logout handler for scope=local calls
    // LogoutSession on that id; 'global' would end every session of the user). The JWT is still signature-valid, but GoTrue's
    // getUser() rejects a token whose session_id no longer exists, which is the state fileBeyond12's server check must meet.
    const { error } = await admin.auth.admin.signOut(await sessionAccessToken(context), 'local')
    expect(error).toBeNull()
    await page.getByRole('button', { name: 'Save as Initial' }).click()
    await expectFormKept(page, { url: formUrl, field: page.locator('#reason'), button: page.getByRole('button', { name: 'Save as Initial' }) })

    // The recovery the note asks for ("Sign in again in a new tab"): the revoked session's cookie is still here with a valid
    // JWT, so /login must show the sign-in page (the middleware asks the auth service and clears the dead cookies) and not bounce
    // the user into the app. The original tab keeps its form and text throughout (R6-B1).
    const loginTab = await context.newPage()
    await loginTab.goto('/login')
    await expect(loginTab).toHaveURL(/\/login$/)
    await expect(loginTab.getByRole('button', { name: /sign in with google/i })).toBeVisible()
    await loginTab.close()
    await expect(page).toHaveURL(formUrl)
    await expect(page.locator('#reason')).toHaveValue(TYPED)
  })
})
