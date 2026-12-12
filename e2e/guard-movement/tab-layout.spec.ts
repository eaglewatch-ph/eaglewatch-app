// e2e/guard-movement/tab-layout.spec.ts
//
// Layout check for the redesigned Guard Movement tabs (Out Guards, New Guards, Records: issue #2609 PR 1; Borrowed: PR 2).
// A jsdom test cannot measure any of this, so the browser does:
//   * 390 x 844 (phone): cards only (no Table toggle), each card face <= 200 px tall, every tap target 44 x 44 px,
//     "Details" opens a region with the detachment, and the controls inside it are 44 x 44 px too;
//   * 1,366 x 768 (office screen, sidebar open): the table fits its scroll box, no cell overflows, the long surname is
//     never split mid-word and the name link is not clamped; "Details" opens the expanded row.
//
// The Queue (#2609 PR 3b-2a) is covered too: guard F has a waiting back-to-duty request (a discipline case, so its main button opens the
// note dialog and writes nothing), measured as a phone card (Details closed <= 200 px, 44 px taps, Details opens, the main button does not
// toggle it, Select is on the phone and checkboxes appear only after it) and as the 1,366 px table in select mode (no sideways overflow).
//
// Catches: a card that regrows past 200 px; taps under 44 px (including the nested phone / copy / coverage controls);
// Details that does not open; a table wider than an office screen; names breaking mid-word or overlapping the next column.
//
// Seeds (all synthetic, unique ids): guard A on sick leave, overdue, at a SHORT-named detachment ("Ayala") whose
// commander has a callable 0900 number; guard B awol_unverified with no movement (status-only row); guard C a new
// guard with no onboarding report ("No record on file"); guard D under_investigation (the longest single-word chip)
// with duplicate_of set (a "Duplicate" badge in the Records Reason cell); guard E an overdue open loan (on_duty_borrowed,
// review_status 'borrowed') from a second detachment into "Ayala", for the Borrowed tab. Guards A and D are recorded at a fixed worst-case-width
// time ("Mar 28, 2026, 12:58 AM": wide month, two-digit day and hour), never "now", so the Records cell fits at every hour of the day. Guard G (Queue only): a waiting sick-leave request at its own fully staffed detachment (one IDOF place, one on-duty guard) so the Coverage pill ("Complete") is drawn; it also carries the Edited block. Each test narrows the list with ?q=<code>.

import { createClient } from '@supabase/supabase-js'
import { test, expect, type Locator, type Page } from '../fixtures/test'
import { settleStream } from '../fixtures/nav'
import { KBD_IDS, seedKbdGuard, seedMovement, cleanupKbdFixtures } from '../fixtures/seed-movements'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'

const id = (n: number) => `e2e0e3c1-0000-4000-8000-${String(n).padStart(12, '0')}`
const DET_ID = id(1)
const SUP_ID = id(2)
const GUARD_A = id(11)
const GUARD_B = id(12)
const GUARD_C = id(13)
const GUARD_D = id(14)
const GUARD_E = id(15)
const GUARD_F = id(16)
const GUARD_G = id(17)
const HOME_DET_ID = id(3)
const COVERED_DET_ID = id(4)
const COVERED_IDOF_ID = id(5)
const CODE_A = 'E2E-TABLAYOUT-A'
const CODE_B = 'E2E-TABLAYOUT-B'
const CODE_C = 'E2E-TABLAYOUT-C'
const CODE_D = 'E2E-TABLAYOUT-D'
const CODE_E = 'E2E-TABLAYOUT-E'
const CODE_F = 'E2E-TABLAYOUT-F'
const CODE_G = 'E2E-TABLAYOUT-G'
const DET_NAME = 'Ayala'
const LONG_SURNAME = 'Maximilianopoulos'
const NAME_A = `${LONG_SURNAME} Christopherson, R.`
const NAME_B = 'E2E TabLayout Awol Guard'
const NAME_C = `${LONG_SURNAME}-Bartholomewston, Q.`
const NAME_D = 'E2E TabLayout Longchip Guard'
const NAME_E = `${LONG_SURNAME} Loanwright, T.`
const NAME_F = `${LONG_SURNAME} Returnwright, V.`
const NAME_G = 'E2E TabLayout Staffed Guard'
// 12:58 AM PHT on Mar 28: the widest recorded-at string the Records "Submitted / edited by" cell can show (the list has no default date window).
const RECORDED_AT_WIDEST = '2026-03-27T16:58:00Z'
// Guard A is recorded a day earlier and edited at the widest time, so its Records cell also shows the "Edited" block.
const RECORDED_AT_EARLIER = '2026-03-26T16:58:00Z'

const PHONE = { width: 390, height: 844 }
const OFFICE = { width: 1366, height: 768 }
const TRACKER = '/dashboard/admin/deployment/guard-movement/tracker'
const NEW_GUARDS = '/dashboard/admin/deployment/guard-movement/new-guards'
const RECORDS = '/dashboard/admin/deployment/guard-movement/records'
const BORROWED = '/dashboard/admin/deployment/guard-movement/borrowed'
const QUEUE = '/dashboard/admin/deployment/guard-movement'

function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

async function seed(): Promise<{ movementA: string; movementE: string }> {
  const sb = db()
  const today = todayPHT()
  const det = await sb.from('detachments').upsert({
    id: DET_ID, name: DET_NAME, area: 'NCR', city: 'Makati', status: 'operational', allows_consecutive_do: false,
  })
  if (det.error) throw new Error(`seed detachment: ${det.error.message}`)
  const homeDet = await sb.from('detachments').upsert({
    id: HOME_DET_ID, name: 'Makati Home', area: 'NCR', city: 'Makati', status: 'operational', allows_consecutive_do: false,
  })
  if (homeDet.error) throw new Error(`seed home detachment: ${homeDet.error.message}`)
  const sup = await sb.from('employees').upsert({
    id: SUP_ID, full_name: 'E2E TabLayout Commander', employee_type: 'supervisor', status: 'on_duty',
    detachment_id: DET_ID, guard_code: 'E2E-TABLAYOUT-S', contact_number: '09000000071',
  })
  if (sup.error) throw new Error(`seed supervisor: ${sup.error.message}`)
  // Not upsert: detachment_supervisors has a BEFORE INSERT trigger (see e2e/fixtures/seed-db.mjs linkSupervisors).
  const have = await sb.from('detachment_supervisors').select('employee_id').eq('detachment_id', DET_ID).eq('employee_id', SUP_ID)
  if (have.error) throw new Error(`seed link read: ${have.error.message}`)
  if (!have.data?.length) {
    const link = await sb.from('detachment_supervisors').insert({ detachment_id: DET_ID, employee_id: SUP_ID, position: 'Detachment Commander' })
    if (link.error) throw new Error(`seed link: ${link.error.message}`)
  }
  await seedKbdGuard({ id: GUARD_A, name: NAME_A, code: CODE_A, status: 'on_sick_leave', detachmentId: DET_ID })
  await seedKbdGuard({ id: GUARD_B, name: NAME_B, code: CODE_B, status: 'awol_unverified' })
  await seedKbdGuard({ id: GUARD_C, name: NAME_C, code: CODE_C, status: 'new_guard' })
  await seedKbdGuard({ id: GUARD_D, name: NAME_D, code: CODE_D, status: 'under_investigation' })
  await seedKbdGuard({ id: GUARD_E, name: NAME_E, code: CODE_E, status: 'borrowed', detachmentId: DET_ID })
  await seedKbdGuard({ id: GUARD_F, name: NAME_F, code: CODE_F, status: 'on_sick_leave', detachmentId: DET_ID })
  // Every date explicit: the fixture defaults the effective date to today. 10 days ago, due back 3 days ago -> overdue.
  const movementA = await seedMovement({
    guardId: GUARD_A, movementType: 'on_sick_leave', reviewStatus: 'acknowledged', detachmentId: DET_ID,
    effectiveDate: addDaysPHT(today, -10), expectedReturn: addDaysPHT(today, -3),
    createdAt: RECORDED_AT_EARLIER, updatedAt: RECORDED_AT_WIDEST,
  })
  // Guard D: the longest single-word chip ("Under Investigation") in the Records Movement column, and a
  // "Duplicate" badge (a one-word uppercase pill that cannot shrink) in its Reason cell.
  const movementD = await seedMovement({
    guardId: GUARD_D, movementType: 'under_investigation', reviewStatus: 'acknowledged',
    effectiveDate: addDaysPHT(today, -5), expectedReturn: addDaysPHT(today, 5),
    createdAt: RECORDED_AT_WIDEST, updatedAt: RECORDED_AT_WIDEST,
  })
  const dup = await sb.from('guard_movement_reports').update({ duplicate_of: movementA }).eq('id', movementD)
  if (dup.error) throw new Error(`seed duplicate_of: ${dup.error.message}`)
  // Guard E: an open loan from "Makati Home" into "Ayala", due back 3 days ago (overdue, so the Borrowed tab's default Overdue chip lists it).
  const movementE = await seedMovement({
    guardId: GUARD_E, movementType: 'on_duty_borrowed', reviewStatus: 'borrowed', detachmentId: HOME_DET_ID, borrowedToDetachmentId: DET_ID,
    effectiveDate: addDaysPHT(today, -10), expectedReturn: addDaysPHT(today, -3),
  })
  // Guard F: a waiting back-to-duty request, a discipline case (its main button asks for a note first: the measure never approves anything).
  // It also recommends "Do not return" and holds two proof files (synthetic private keys; the objects do not exist, so a thumbnail falls back to its link),
  // so the card's chip + "Proof: 2 files" line, and the table cell's chip + Proof line, are inside the measured checks.
  const PROOF_UID = '00000000-0000-4000-8000-0000000000f6'
  await seedMovement({
    guardId: GUARD_F, movementType: 'request_back_to_duty', reviewStatus: 'pending', detachmentId: DET_ID,
    effectiveDate: addDaysPHT(today, -2), rbtdIsDisciplineCase: true, rbtdLeaveType: 'on_sick_leave',
    rbtdRecommendation: 'do_not_return',
    attachmentRefs: {
      rbtd_proof_attachment_url: `movement-documents/guard-movements/rbtd_proof_attachment/${PROOF_UID}/1-a.jpg`,
      rbtd_texted_attachment_url: `movement-documents/guard-movements/rbtd_texted_attachment/${PROOF_UID}/1-b.jpg`,
    },
  })
  // Guard G: a waiting sick-leave request at a fully staffed post (one permanent IDOF place, one on-duty guard: Coverage reads
  // "Complete"), so the Queue's Coverage pill is really drawn and measured. Filed by the fixture supervisor, so the Submitted
  // cell carries the SUPERVISOR badge; created / edited at the widest time so its Edited block shows too.
  const covDet = await sb.from('detachments').upsert({
    id: COVERED_DET_ID, name: 'E2E TabLayout Covered', area: 'NCR', city: 'Makati', status: 'operational', allows_consecutive_do: false,
  })
  if (covDet.error) throw new Error(`seed covered detachment: ${covDet.error.message}`)
  const idof = await sb.from('idof_entries').upsert({
    id: COVERED_IDOF_ID, detachment_id: COVERED_DET_ID, post_assignment: 'E2E', request_type: 'increase', shift: 'day',
    post_type: 'permanent', start_date: '2026-01-01', end_date: null, hours_per_day: 12, photo_urls: [],
    mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
    mon_count: 1, tue_count: 1, wed_count: 1, thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
  })
  if (idof.error) throw new Error(`seed covered idof: ${idof.error.message}`)
  await seedKbdGuard({ id: GUARD_G, name: NAME_G, code: CODE_G, status: 'on_duty', detachmentId: COVERED_DET_ID })
  await seedMovement({
    guardId: GUARD_G, movementType: 'on_sick_leave', reviewStatus: 'pending', detachmentId: COVERED_DET_ID,
    effectiveDate: addDaysPHT(today, 1), expectedReturn: addDaysPHT(today, 3),
    createdAt: RECORDED_AT_EARLIER, updatedAt: RECORDED_AT_WIDEST,
    // edited_by is an auth user id (not an employee id): the fixture supervisor's, so the Edited block draws a name and a badge.
    editedBy: KBD_IDS.supervisorUserId,
  })
  const loan =await sb.from('guard_movement_reports').update({ prior_detachment_id: HOME_DET_ID }).eq('id', movementE)
  if (loan.error) throw new Error(`seed loan home detachment: ${loan.error.message}`)
  return { movementA, movementE }
}

async function cleanup(): Promise<void> {
  const sb = db()
  await cleanupKbdFixtures([GUARD_A, GUARD_B, GUARD_C, GUARD_D, GUARD_E, GUARD_F, GUARD_G])
  await sb.from('idof_entries').delete().eq('id', COVERED_IDOF_ID)
  await sb.from('detachment_supervisors').delete().eq('detachment_id', DET_ID)
  await sb.from('employees').delete().eq('id', SUP_ID)
  await sb.from('detachments').delete().in('id', [DET_ID, HOME_DET_ID, COVERED_DET_ID])
}

async function gotoList(page: Page, path: string, code: string, name: string, opts: { visibleOnly?: boolean } = {}): Promise<void> {
  await page.goto(`${path}?q=${encodeURIComponent(code)}`)
  await settleStream(page)
  // A measure of an empty list proves nothing: the seeded row must be on screen first. visibleOnly (the Queue): on a phone it keeps
  // a hidden table copy ahead of the card, so the first match of the name can be the hidden one.
  // filter({ visible: true }), not .and(page.locator('visible=true')): the bare `visible=` engine at page scope matches nothing.
  const match = opts.visibleOnly ? page.getByText(name).filter({ visible: true }) : page.getByText(name)
  await expect(match.first()).toBeVisible({ timeout: 20_000 })
}

// Every a / button / input inside `root` must be a 44 px tap target. A full-width button (the card's main action)
// only needs the height.
async function expectTapTargets(root: Locator, rootWidth: number): Promise<void> {
  const problems = await root.evaluate((el, w) => {
    const bad: string[] = []
    for (const c of Array.from(el.querySelectorAll('a, button, input'))) {
      const r = c.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue // not rendered
      const label = (c.getAttribute('aria-label') || c.textContent || c.tagName).trim().slice(0, 40)
      const wide = c.tagName === 'BUTTON' && r.width >= w * 0.4
      if (r.height < 43.5) bad.push(`${label}: ${Math.round(r.width)}x${Math.round(r.height)} (height)`)
      else if (!wide && r.width < 43.5) bad.push(`${label}: ${Math.round(r.width)}x${Math.round(r.height)} (width)`)
    }
    return bad
  }, rootWidth)
  expect(problems, 'tap targets under 44 px').toEqual([])
}

// One worker seeds and removes the fixed fixture ids: parallel workers would delete each other's rows.
test.describe.configure({ mode: 'serial' })

test.describe('Guard Movement tabs: layout at 390 and 1366 px', () => {
  let movementA = ''
  let movementE = ''
  test.beforeAll(async () => { ({ movementA, movementE } = await seed()) })
  test.afterAll(async () => { await cleanup() })

  test.describe('phone, 390 x 844', () => {
    test.use({ viewport: PHONE })

    const cases: Array<{ tab: string; path: string; code: string; name: string }> = [
      { tab: 'Out Guards (overdue, with supervisor)', path: TRACKER, code: CODE_A, name: NAME_A },
      { tab: 'Out Guards (status-only)', path: TRACKER, code: CODE_B, name: NAME_B },
      { tab: 'New Guards (no record)', path: NEW_GUARDS, code: CODE_C, name: NAME_C },
      { tab: 'Borrowed (overdue loan)', path: BORROWED, code: CODE_E, name: NAME_E },
    ]

    for (const c of cases) {
      test(`${c.tab}: cards only, face <= 200 px, 44 px taps, Details opens`, async ({ page }) => {
        await gotoList(page, c.path, c.code, c.name)
        await expect(page.locator('table')).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Table', exact: true })).toHaveCount(0)

        const card = page.locator('article', { hasText: c.name }).first()
        await expect(card).toBeVisible()
        const box = await card.boundingBox()
        expect(box, 'card has a box').not.toBeNull()
        expect(box!.height).toBeLessThanOrEqual(200)
        await expectTapTargets(card, box!.width)

        const details = card.getByRole('button', { name: /^Details/ })
        await details.click()
        await expect(details).toHaveAttribute('aria-expanded', 'true')
        const region = card.getByRole('region', { name: /^Details for/ })
        await expect(region).toBeVisible()
        if (c.code === CODE_A) await expect(region).toContainText(DET_NAME)
        const open = await card.boundingBox()
        await expectTapTargets(region, open!.width)
      })
    }
  })

  test.describe('Queue, phone 390 x 844', () => {
    test.use({ viewport: PHONE })

    test('waiting return: face <= 200 px, 44 px taps, the main button does not toggle Details, Details opens, Select works on the phone', async ({ page }) => {
      await gotoList(page, QUEUE, CODE_F, NAME_F, { visibleOnly: true })
      const wrap = page.locator('[data-card-id]').filter({ hasText: NAME_F }).first()
      const card = wrap.locator('[data-row-focus]').first()
      await expect(card).toBeVisible()
      // The seeded proof must really reach the card (the loader's rbtd_proof), or its height proves nothing about the Proof line.
      // Guard F is a discipline case, so the card's single chip is "Discipline case" (not "Do not return").
      await expect(card.getByText('Proof: 2 files')).toBeVisible()
      const box = await card.boundingBox()
      expect(box, 'card has a box').not.toBeNull()
      expect(box!.height).toBeLessThanOrEqual(200)
      await expectTapTargets(card, box!.width)

      const details = card.getByRole('button', { name: /^Details/ })
      await expect(details).toHaveAttribute('aria-expanded', 'false')
      // The main button (a discipline case: it opens the note dialog and writes nothing) must not also toggle the card.
      await card.getByRole('button', { name: 'Approve return' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(details).toHaveAttribute('aria-expanded', 'false')

      await details.click()
      await expect(details).toHaveAttribute('aria-expanded', 'true')
      const region = wrap.getByRole('region', { name: /^Details for/ })
      await expect(region).toBeVisible()
      await expect(region).toContainText(DET_NAME)
      await expectTapTargets(region, (await wrap.boundingBox())!.width)
      await details.click()
      await expect(details).toHaveAttribute('aria-expanded', 'false')

      // Select is on the phone; the row checkboxes appear only after it.
      await expect(page.getByRole('checkbox', { name: /^Select row/ })).toHaveCount(0)
      const select = page.getByRole('button', { name: /^Select/ }).first()
      await expect(select).toBeVisible()
      await select.click()
      await expect(page.getByRole('checkbox', { name: /^Select row/ }).first()).toBeVisible()
    })
  })

  test.describe('office screen, 1366 x 768 (sidebar open)', () => {
    test.use({ viewport: OFFICE })

    const cases: Array<{ tab: string; path: string; code: string; name: string }> = [
      { tab: 'Out Guards', path: TRACKER, code: CODE_A, name: NAME_A },
      { tab: 'Out Guards status-only', path: TRACKER, code: CODE_B, name: NAME_B },
      { tab: 'New Guards', path: NEW_GUARDS, code: CODE_C, name: NAME_C },
      { tab: 'Records', path: RECORDS, code: CODE_A, name: NAME_A },
      { tab: 'Records, longest chip word', path: RECORDS, code: CODE_D, name: NAME_D },
      { tab: 'Borrowed (overdue loan)', path: BORROWED, code: CODE_E, name: NAME_E },
    ]

    for (const c of cases) {
      test(`${c.tab}: table fits, no cell overflows, names stay whole`, async ({ page }) => {
        await gotoList(page, c.path, c.code, c.name)
        const table = page.locator('table').first()
        await expect(table).toBeVisible()
        // Guard D's row must really carry the Duplicate badge, or the measure below proves nothing about it.
        if (c.code === CODE_D) await expect(table.getByText('Duplicate', { exact: true })).toBeVisible()
        // Guard A's Records row must really carry the Edited block (updated_at differs from created_at), or its width goes unmeasured.
        if (c.tab === 'Records') await expect(table.getByText('Edited', { exact: true })).toBeVisible()

        // The list's scroll wrapper must not scroll sideways.
        const wrapper = await table.evaluate((t) => {
          const w = t.parentElement as HTMLElement
          return { scrollWidth: w.scrollWidth, clientWidth: w.clientWidth }
        })
        expect(wrapper.scrollWidth).toBeLessThanOrEqual(wrapper.clientWidth + 1)

        // No cell clips or overflows its content into the next column.
        const overflowing = await table.evaluate((t) =>
          Array.from(t.querySelectorAll('td'))
            .filter((td) => td.scrollWidth > td.clientWidth + 1)
            .map((td) => (td.textContent ?? '').trim().slice(0, 40)),
        )
        expect(overflowing, 'cells wider than their column').toEqual([])

        // The long surname (a word with no hyphen) is never split mid-word, and the name link itself is not clamped.
        const link = table.locator('a', { hasText: LONG_SURNAME }).first()
        if (await link.count()) {
          const shape = await link.evaluate((a, word) => {
            const node = Array.from(a.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(word)) as Text | undefined
            let lineBoxes = -1
            if (node) {
              const at = (node.textContent ?? '').indexOf(word)
              const range = document.createRange()
              range.setStart(node, at)
              range.setEnd(node, at + word.length)
              lineBoxes = range.getClientRects().length
            }
            const cs = getComputedStyle(a)
            return {
              lineBoxes,
              overflowWrap: cs.overflowWrap,
              lineClamp: cs.getPropertyValue('-webkit-line-clamp'),
              hiddenHeight: a.scrollHeight - a.clientHeight,
            }
          }, LONG_SURNAME)
          expect(shape.lineBoxes, 'surname on one line box').toBe(1)
          expect(shape.overflowWrap).toBe('normal')
          expect(['', 'none']).toContain(shape.lineClamp)
          expect(shape.hiddenHeight).toBeLessThanOrEqual(1)
        }
      })
    }

    // Guard F: the widest names / buttons. Guard G: a drawn Coverage pill ("Complete") and the Edited block, both with the SUPERVISOR
    // badge in the Submitted cell. Catches the pill or the badge poking out of a narrow column, which the F row alone never draws.
    for (const q of [{ code: CODE_F, name: NAME_F }, { code: CODE_G, name: NAME_G }]) {
      test(`Queue: the table fits in select mode, no cell overflows (${q.code})`, async ({ page }) => {
        await gotoList(page, QUEUE, q.code, q.name, { visibleOnly: true })
        await page.getByRole('button', { name: /^Select/ }).first().click()
        await expect(page.getByRole('checkbox', { name: /^Select row/ }).first()).toBeVisible()
        const table = page.locator('table').filter({ hasText: q.name }).first()
        await expect(table).toBeVisible()
        const row = table.locator('tr', { hasText: q.name }).first()
        // The measure proves nothing unless the row really draws the badge (and, for G, the pill).
        await expect(row.getByText('Supervisor', { exact: true }).first()).toBeVisible()
        // Guard F's row must really carry the Proof line and the "Do not return" chip (the loader's rbtd_proof / rbtd_recommendation).
        if (q.code === CODE_F) {
          await expect(row.getByText('Proof: 2 files')).toBeVisible()
          await expect(row.getByText('Do not return', { exact: true })).toBeVisible()
        }
        if (q.code === CODE_G) {
          await expect(row.getByTestId('reliever-pill')).toHaveText('Complete')
          await expect(row.getByText('Edited', { exact: true })).toBeVisible()
          // The Edited block must really draw its editor's role badge (edited_by is seeded), inside the block and inside its cell.
          const editedBadge = await row.evaluate((tr) => {
            const label = Array.from(tr.querySelectorAll('div')).find((d) => (d.textContent ?? '').trim() === 'Edited')
            const block = label?.parentElement
            const badge = block?.querySelector('span.rounded-full')
            if (!block || !badge) return null
            const a = badge.getBoundingClientRect()
            const b = block.getBoundingClientRect()
            const c = (block.closest('td') as HTMLElement).getBoundingClientRect()
            return { w: a.width, inBlock: a.left >= b.left - 1 && a.right <= b.right + 1, inCell: a.left >= c.left - 1 && a.right <= c.right + 1 }
          })
          expect(editedBadge, 'Edited block draws a role badge').not.toBeNull()
          expect(editedBadge!.w).toBeGreaterThan(0)
          expect(editedBadge!.inBlock, 'Edited badge inside its block').toBe(true)
          expect(editedBadge!.inCell, 'Edited badge inside its cell').toBe(true)
          // A long unbroken surname (the fixture's names are short) must clip at the Submitted cell's edge, not run into Coverage.
          const longName = await row.evaluate((tr) => {
            const td = Array.from(tr.querySelectorAll('td')).find((t) => (t.textContent ?? '').includes('Edited'))!
            const spans = Array.from(td.querySelectorAll('span.line-clamp-1')) as HTMLElement[]
            for (const s of spans) s.textContent = 'Buenaventura,'
            const cell = td.getBoundingClientRect()
            return {
              count: spans.length,
              past: spans.map((s) => Math.round(s.getBoundingClientRect().right - cell.right)),
              cellOverflow: td.scrollWidth - td.clientWidth,
            }
          })
          expect(longName.count, 'submitter and editor name spans').toBe(2)
          for (const p of longName.past) expect(p, 'long name span right edge vs its cell').toBeLessThanOrEqual(1)
          expect(longName.cellOverflow).toBeLessThanOrEqual(1)
        }
        // A three-digit row number (page size 100) must stay inside the narrow "#" cell (its px-1! side padding): no 100 rows seeded.
        const rowNumber = await row.evaluate((tr) => {
          const td = Array.from(tr.querySelectorAll('td')).find((t) => (t.textContent ?? '').trim() === '1' && t.firstChild?.nodeType === 3)!
          td.textContent = '100'
          const range = document.createRange()
          range.selectNodeContents(td)
          return { past: Math.round(range.getBoundingClientRect().right - td.getBoundingClientRect().right), overflow: td.scrollWidth - td.clientWidth }
        })
        expect(rowNumber.past, '"100" text right edge vs its cell').toBeLessThanOrEqual(1)
        expect(rowNumber.overflow).toBeLessThanOrEqual(1)
        // A long word in the narrow Reason column breaks inside its cell instead of running into Remarks (the fixture's words are short).
        if (q.code === CODE_F) {
          const reasonOverflow = await table.evaluate((t, name) => {
            const col = Array.from(t.querySelectorAll('thead th')).findIndex((th) => (th.textContent ?? '').trim() === 'Reason')
            const tr = Array.from(t.querySelectorAll('tbody tr')).find((r) => (r.textContent ?? '').includes(name))
            const td = tr?.children[col] as HTMLElement | undefined
            const button = td?.querySelector('button')
            if (!td || !button) return null
            button.textContent = 'Hospitalization'
            return td.scrollWidth - td.clientWidth
          }, q.name)
          expect(reasonOverflow, 'the Reason cell draws its text button').not.toBeNull()
          expect(reasonOverflow!, 'long Reason word vs its cell').toBeLessThanOrEqual(1)
          // The Guard column exists to draw a ~17-letter surname whole at 1,366 px; a mid-word break (td scrollWidth cannot see a
          // wrapped word) gives the surname's Range two line boxes.
          const surnameLines = await table.evaluate((t, [name, surname]) => {
            const col = Array.from(t.querySelectorAll('thead th')).findIndex((th) => (th.textContent ?? '').trim() === 'Guard')
            const tr = Array.from(t.querySelectorAll('tbody tr')).find((r) => (r.textContent ?? '').includes(name))
            const td = tr?.children[col] as HTMLElement | undefined
            const text = td?.querySelector('a')?.firstChild
            if (!text || text.nodeType !== 3) return null
            const range = document.createRange()
            range.setStart(text, 0)
            range.setEnd(text, surname.length)
            return range.getClientRects().length
          }, [q.name, LONG_SURNAME])
          expect(surnameLines, 'the Guard cell draws its name link text').not.toBeNull()
          expect(surnameLines, 'the long surname is drawn on one line').toBe(1)
          // The Date column draws each piece of dateRangePieces unbroken: the widest pieces (a same-month range's first piece, a
          // second date with the widest months, May and Nov, in Linux Chromium) must end inside the cell. The fixture's dates are
          // relative to today, so draw them here.
          const datePieces = await table.evaluate((t, name) => {
            const col = Array.from(t.querySelectorAll('thead th')).findIndex((th) => (th.textContent ?? '').trim() === 'Date')
            const tr = Array.from(t.querySelectorAll('tbody tr')).find((r) => (r.textContent ?? '').includes(name))
            const td = tr?.children[col] as HTMLElement | undefined
            const span = td?.querySelector('span.whitespace-nowrap') as HTMLElement | null | undefined
            if (!td || !span) return null
            return ['May 28-30,', '– May 30, 2026', '– Nov 30, 2026', 'Dec 28, 2026'].map((piece) => {
              span.textContent = piece
              return { piece, past: Math.round(span.getBoundingClientRect().right - td.getBoundingClientRect().right), overflow: td.scrollWidth - td.clientWidth }
            })
          }, q.name)
          expect(datePieces, 'the Date cell draws its nowrap pieces').not.toBeNull()
          for (const d of datePieces!) {
            expect(d.past, `Date piece "${d.piece}" right edge vs its cell`).toBeLessThanOrEqual(1)
            expect(d.overflow, `Date cell overflow with "${d.piece}"`).toBeLessThanOrEqual(1)
          }
        }
        // A deployed row's Arrival chip must stay inside the narrow Arrival column. Neither fixture row is deployed and the e2e server
        // runs with the arrival feature off (no overlay), so the cell is empty: draw the chip the way the column renders it (the wrapper
        // and chip classes of guard-movement-config.tsx / ArrivalChip.tsx; keep them in step) with each label shape from
        // lib/deployment-soundoff/pill.ts, the redeployment one with a long unbreakable detachment name. Run for guard F only.
        if (q.code === CODE_F) {
          const chips = await table.evaluate((t, name) => {
            const col = Array.from(t.querySelectorAll('thead th')).findIndex((th) => (th.textContent ?? '').trim() === 'Arrival')
            const tr = Array.from(t.querySelectorAll('tbody tr')).find((r) => (r.textContent ?? '').includes(name))
            const td = tr?.children[col] as HTMLElement | undefined
            if (!td) return null
            const out: Array<{ label: string; past: number; cellOverflow: number }> = []
            for (const label of ['⏳ awaiting sound-off', '⚠ overdue', '⏳ awaiting · Mandaluyong', '⚠ overdue · Muntinlupa-Alabang']) {
              td.innerHTML = '<div class="[&>span]:whitespace-normal [&>span]:text-left [&>span]:px-1"><span class="inline-flex items-center gap-1 whitespace-nowrap rounded text-xs font-medium px-2 py-0.5 bg-red-100 text-red-800"><span></span></span></div>'
              td.querySelector('span span')!.textContent = label
              const chip = td.querySelector('div > span') as HTMLElement
              out.push({ label, past: Math.round(chip.getBoundingClientRect().right - td.getBoundingClientRect().right), cellOverflow: td.scrollWidth - td.clientWidth })
            }
            return out
          }, q.name)
          expect(chips, 'the Arrival cell exists').not.toBeNull()
          for (const c of chips!) {
            expect(c.past, `Arrival chip "${c.label}" right edge vs its cell`).toBeLessThanOrEqual(1)
            expect(c.cellOverflow, `Arrival cell overflow with "${c.label}"`).toBeLessThanOrEqual(1)
          }
        }
        const wrapper = await table.evaluate((t) => {
          const w = t.parentElement as HTMLElement
          return { scrollWidth: w.scrollWidth, clientWidth: w.clientWidth }
        })
        expect(wrapper.scrollWidth).toBeLessThanOrEqual(wrapper.clientWidth + 1)
        const overflowing = await table.evaluate((t) =>
          Array.from(t.querySelectorAll('td'))
            .filter((td) => td.scrollWidth > td.clientWidth + 1)
            .map((td) => (td.textContent ?? '').trim().slice(0, 40)),
        )
        expect(overflowing, 'cells wider than their column').toEqual([])
        // A header's sort button is wider than its label (icon + gap): a narrow column pushes it into the next header.
        const overflowingHeaders = await table.evaluate((t) =>
          Array.from(t.querySelectorAll('th'))
            .filter((th) => th.scrollWidth > th.clientWidth + 1)
            .map((th) => (th.textContent ?? '').trim().slice(0, 40)),
        )
        expect(overflowingHeaders, 'header cells wider than their column').toEqual([])
        // A badge or pill is its own box: it must sit inside its cell (a clipped one can still pass the cell scrollWidth check).
        const poking = await row.evaluate((tr) => {
          const bad: string[] = []
          for (const el of Array.from(tr.querySelectorAll('[data-testid=reliever-pill], span.rounded-full'))) {
            const td = el.closest('td')
            if (!td) continue
            const a = el.getBoundingClientRect()
            const b = td.getBoundingClientRect()
            if (a.right > b.right + 1 || a.left < b.left - 1) bad.push(`${(el.textContent ?? '').trim()}: ${Math.round(a.right - b.right)}px past`)
          }
          return bad
        })
        expect(poking, 'badges / pills outside their cell').toEqual([])
      })
    }

    test('Out Guards: Details on the overdue row opens the expanded row', async ({ page }) => {
      await gotoList(page, TRACKER, CODE_A, NAME_A)
      const row = page.locator('tr', { hasText: NAME_A }).first()
      const details = row.getByRole('button', { name: /^Details/ })
      await details.click()
      await expect(details).toHaveAttribute('aria-expanded', 'true')
      await expect(page.locator(`#gm-row-details-${movementA}`)).toBeVisible()
    })

    test('Borrowed: Details on the loan opens the expanded row', async ({ page }) => {
      await gotoList(page, BORROWED, CODE_E, NAME_E)
      const row = page.locator('tr', { hasText: NAME_E }).first()
      const details = row.getByRole('button', { name: /^Details/ })
      await details.click()
      await expect(details).toHaveAttribute('aria-expanded', 'true')
      await expect(page.locator(`#gm-row-details-${movementE}`)).toBeVisible()
    })

    test('Records: Details on the row opens the expanded row', async ({ page }) => {
      await gotoList(page, RECORDS, CODE_A, NAME_A)
      const row = page.locator('tr', { hasText: NAME_A }).first()
      const details = row.getByRole('button', { name: /^Details/ })
      await details.click()
      await expect(details).toHaveAttribute('aria-expanded', 'true')
      await expect(page.locator(`#gm-row-details-${movementA}`)).toBeVisible()
    })
  })
})
