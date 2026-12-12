import { test, expect as baseExpect } from './fixtures/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import fs from 'fs'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'

// Security Assistant DMC print (PR B). The signed-in E2E SA gets two synthetic McDonalds stores of their own, one in a batch whose period is
// OPEN (preview only) and one whose period is CLOSED (final print saves once, then reprints), plus a third store that is NOT theirs.
// Every row is created and removed here with the service role, on the LOCAL / CI stack only. The admin-tier redirect (D4) is covered by the
// page's own branch; this spec drives the SA path, which is the one that used to bounce to /dashboard.

const expect = baseExpect.configure({ timeout: 20_000 })

const SA_NAME = 'E2E Security Assistant'
const CLIENT = 'McDonalds'
const DMC = '/dashboard/reports/securityassistant/mcdonalds/dtr/dmc'
const OPEN_START = '2099-03-01'
const OPEN_END = '2099-03-15'
const CLOSED_START = '2099-01-01'
const CLOSED_END = '2099-01-15'

function saStateHasCookies(): boolean {
  try {
    const state = JSON.parse(fs.readFileSync('e2e/.auth/sa.json', 'utf8')) as { cookies?: unknown[] }
    return Array.isArray(state.cookies) && state.cookies.length > 0
  } catch {
    return false
  }
}
function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`sa-dmc-print e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } })
}
const must = <T,>(r: { data: T; error: { message: string } | null }, what: string): NonNullable<T> => {
  if (r.error || r.data == null) throw new Error(`${what}: ${r.error?.message ?? 'no row'}`)
  return r.data as NonNullable<T>
}
const href = (det: string, start: string, end: string) => `${DMC}?detachment=${det}&periodStart=${start}&periodEnd=${end}`

test.describe.configure({ mode: 'serial' })
test.use({ storageState: 'e2e/.auth/sa.json' })
test.skip(!process.env.E2E_TEST_SA_EMAIL || !saStateHasCookies(), 'no signed-in SA in this DB; SA DMC walkthrough skipped')

let admin: SupabaseClient
const made = { dets: [] as string[], batches: [] as string[], periods: [] as string[], supervisors: [] as string[] }

test.beforeAll(async () => {
  admin = db()
  const client = must(await admin.from('clients').select('id').eq('name', CLIENT).single(), 'client')
  const sa = must(await admin.from('employees').select('id').eq('full_name', SA_NAME).limit(1).maybeSingle(), 'the E2E SA employee (re-run seed-db.mjs)')
  const stamp = Date.now() % 100000
  const mkBatch = async (n: number) => {
    const b = must(await admin.from('payroll_batches').insert({ batch_number: 90000 + stamp + n, start_day: 1, end_day: 15, receive_hours_day: 16, release_pay_day: 20, active: true }).select('id').single(), 'batch')
    made.batches.push(b.id)
    return b.id as string
  }
  const mkDet = async (name: string, batch: string, mine: boolean) => {
    const d = must(await admin.from('detachments').insert({ name, area: 'NCR', city: 'E2E City', client_id: client.id, start_date: '2025-01-01', batch_id: batch }).select('id').single(), 'detachment')
    made.dets.push(d.id)
    if (mine) {
      const s = must(await admin.from('detachment_supervisors').insert({ detachment_id: d.id, employee_id: sa.id, position: 'Security Assistant' }).select('id').single(), 'assignment')
      made.supervisors.push(s.id)
    }
    return d.id as string
  }
  const openBatch = await mkBatch(1)
  const closedBatch = await mkBatch(2)
  for (const [batch, code, start, end, status] of [[openBatch, 'E2E-DMC-OPEN', OPEN_START, OPEN_END, 'open'], [closedBatch, 'E2E-DMC-CLOSED', CLOSED_START, CLOSED_END, 'closed']] as const) {
    const p = must(await admin.from('payroll_periods').insert({ batch_id: batch, period_code: code, start_date: start, end_date: end, status }).select('id').single(), 'period')
    made.periods.push(p.id)
  }
  process.env.E2E_SADMC_OPEN = await mkDet('E2E SA DMC Open Store', openBatch, true)
  process.env.E2E_SADMC_CLOSED = await mkDet('E2E SA DMC Closed Store', closedBatch, true)
  process.env.E2E_SADMC_OTHER = await mkDet('E2E SA DMC Other Store', openBatch, false)
})

test.afterAll(async () => {
  if (!admin) return
  await admin.from('dmc_documents').delete().in('detachment_id', made.dets)
  await admin.from('detachment_supervisors').delete().in('id', made.supervisors)
  await admin.from('payroll_periods').delete().in('id', made.periods)
  await admin.from('detachments').delete().in('id', made.dets)
  await admin.from('payroll_batches').delete().in('id', made.batches)
})

test('an SA opens their own store from the DMC Print link and stays on the SA page (open period: preview only)', async ({ page }) => {
  await page.goto(href(process.env.E2E_SADMC_OPEN!, OPEN_START, OPEN_END))
  await expect(page).toHaveURL(/securityassistant\/mcdonalds\/dtr\/dmc/)
  await expect(page.getByRole('button', { name: 'Preview payroll DMC' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Preview billing DMC' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Print final/ })).toHaveCount(0)
  await expect(page.getByText(/Period open — final DMC available once/)).toBeVisible()
})

test("another SA's store shows the no-access message and no buttons", async ({ page }) => {
  await page.goto(href(process.env.E2E_SADMC_OTHER!, OPEN_START, OPEN_END))
  await expect(page.getByText("This store isn't one of yours.")).toBeVisible()
  await expect(page.getByRole('button', { name: /DMC/ })).toHaveCount(0)
})

test('closed period: Print final saves once and offers Open PDF; the next visit shows who saved it and offers a reprint', async ({ page }) => {
  await page.goto(href(process.env.E2E_SADMC_CLOSED!, CLOSED_START, CLOSED_END))
  await page.getByRole('button', { name: 'Print final payroll DMC' }).click()
  await expect(page.getByRole('link', { name: 'Open PDF' }).first()).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Reprint saved payroll DMC' })).toBeVisible()
  await expect(page.getByText(/Saved .* by /).first()).toBeVisible()
})
