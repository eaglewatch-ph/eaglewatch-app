import { test, expect as baseExpect, type Locator, type Page, type Response } from './fixtures/test'
import fs from 'fs'
import { createHash } from 'node:crypto'
import { seedStoreGroups, E2E_PERIOD_CODE, NEW_GROUP_NAME, OLD_GROUP_NAME, type SeedPeriod } from './fixtures/store-groups-seed'
import { pdfTextRuns } from './fixtures/pdf-text'
import { formatDmcGroupNo } from '@/lib/store-groups/label'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

// Every paint here waits on a server action + router.refresh() against a dev server that compiles on demand, on a
// machine shared with other sessions: 5s is not enough (a rename round-trip measured 1-20s).
const expect = baseExpect.configure({ timeout: 20_000 })

// getByText also matches the hidden copy of a label (the Groups strip renders a desktop and a mobile variant).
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

const PS_MANPOWER = '/dashboard/reports/securityassistant/planet-sports/manpower'
const PS_SOUNDOFF = '/dashboard/reports/securityassistant/planet-sports/soundoff'
const STORES = '/dashboard/admin/master-lists/stores'
const A1 = 'E2E-SG Alpha 1', A2 = 'E2E-SG Alpha 2', A3 = 'E2E-SG Alpha 3', A4 = 'E2E-SG Alpha 4', B1 = 'E2E-SG Bravo 1', SPARE = 'E2E-SG Spare'

// Both report pages start with every SA section collapsed (the rows are not in the DOM until opened).
async function expandAll(page: Page) {
  const collapse = page.getByRole('button', { name: 'Collapse all', exact: true })
  await expect(async () => {
    if (!(await collapse.isVisible())) await page.getByRole('button', { name: 'Expand all', exact: true }).click({ timeout: 2000 })
    await expect(collapse).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 60_000 })
}

// Where did the open Assign popover really land? Three independent facts, none of which depends on how far the page
// happens to be scrolled:
//  - escaped:  the popover is a direct child of <body> (it is portalled there). That is the property that rules out
//              clipping: no ancestor with overflow != visible can cut it, because it has no ancestor but <body>. (The
//              old walk over overflow ancestors stopped at <body>, so once portalled it could never report anything.)
//  - hits:     elementFromPoint at five points inside the box that are on screen; false = something else paints on top
//              (`covers` names it). The Next dev indicator (<nextjs-portal>) is dev-only chrome, not the product: ignored.
//  - sideways / vertical: the box stays inside the viewport (it flips above the trigger when there is no room below).
function measurePopover(page: Page) {
  return page.getByRole('dialog', { name: 'Assign group' }).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const pts: [number, number][] = [[0.1, 0.1], [0.9, 0.1], [0.5, 0.5], [0.1, 0.9], [0.9, 0.9]].map(([fx, fy]) => [r.left + r.width * fx, r.top + r.height * fy])
    const onScreen = pts.filter(([x, y]) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight)
    const at = onScreen.map(([x, y]) => document.elementFromPoint(x, y))
    const covers = at.filter((t) => t && !el.contains(t) && t.tagName !== 'NEXTJS-PORTAL')
    return {
      escaped: el.parentElement === document.body,
      sideways: r.left >= 0 && r.right <= window.innerWidth,
      vertical: r.top >= 0 && r.bottom <= window.innerHeight,
      tested: onScreen.length,
      coveredBy: covers.map((t) => `${t!.tagName.toLowerCase()}.${String(t!.className).slice(0, 50)}`),
      box: [r.left, r.top, r.right, r.bottom].map(Math.round),
      viewport: [window.innerWidth, window.innerHeight],
    }
  })
}
// Scrolls the PAGE (window only: scrolling the popover into view with scrollIntoView would also scroll an overflow
// container, which reveals a clipped popover and hides exactly the defect we are looking for), then measures.
async function popoverGeometry(page: Page) {
  const dlg = page.getByRole('dialog', { name: 'Assign group' })
  await expect(dlg).toBeVisible()
  await dlg.evaluate((el) => {
    const r = el.getBoundingClientRect()
    if (r.bottom > window.innerHeight) window.scrollBy(0, Math.min(r.bottom - window.innerHeight + 16, r.top - 8))
    else if (r.top < 0) window.scrollBy(0, r.top - 8)
  })
  return measurePopover(page)
}

// One worker, in order, for the WHOLE file. fullyParallel would otherwise run the admin and SA describes in parallel
// workers, and both seed (and renumber) the same Planet Sports client.
test.describe.configure({ mode: 'serial' })

test.describe.serial('store group names + gapless numbers (admin)', () => {
  let ps: Awaited<ReturnType<typeof seedStoreGroups>>
  let mc: Awaited<ReturnType<typeof seedStoreGroups>>
  test.beforeAll(async () => { ps = await seedStoreGroups('Planet Sports'); mc = await seedStoreGroups('McDonalds') })
  test.afterAll(async () => {
    // Both restores always run: a failure in the first must not leave the second client dirty.
    const results = await Promise.allSettled([ps?.restore(), mc?.restore()])
    const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []))
    if (failed.length) throw new Error(`store-groups e2e restore failed (${failed.length} of ${results.length}):\n${failed.join('\n---\n')}`)
  })

  const STRIP = 'nav[aria-label="Groups"]'
  const groupNumber = (t: string) => Number(t.match(/\d+/)![0])
  // Real group HEADERS only: the Groups strip chips also read "Group N", so anything inside the strip is left out here
  // and checked on its own (chips()).
  async function headers(page: Page) {
    const texts = await page.locator('main').getByText(/^Group \d+/)
      .evaluateAll((els, strip) => els.filter((e) => !e.closest(strip)).map((e) => (e as HTMLElement).innerText), STRIP)
    return texts.map(groupNumber)
  }
  async function chips(page: Page) {
    return (await page.locator(`main ${STRIP} a`).allInnerTexts()).map(groupNumber)
  }
  // What the page prints must be exactly what the DB stores (not a renumber done on screen), and what the DB stores
  // must be 1..N with no holes. Polls because a rename/move paints before router.refresh() has landed.
  async function expectScreenIsStoredAndGapless(page: Page, seed: { storedGroups: () => Promise<number[]> }) {
    await expect.poll(async () => {
      const stored = await seed.storedGroups()
      const nums = await headers(page)
      const onScreen = [...new Set(nums)].sort((a, b) => a - b)
      if (!(nums.length > 0 && JSON.stringify(onScreen) === JSON.stringify(stored))) {
        return `screen ${JSON.stringify(onScreen)} (${nums.length} headers) vs stored ${JSON.stringify(stored)}`
      }
      // Every page this helper runs on has a Groups strip: one chip per group (desktop + mobile copy), same numbers as the headers.
      const chipSet = [...new Set(await chips(page))].sort((a, b) => a - b)
      return JSON.stringify(chipSet) === JSON.stringify(stored) ? 'match' : `strip chips ${JSON.stringify(chipSet)} vs stored ${JSON.stringify(stored)}`
    }, { message: 'group numbers on screen (headers and strip chips) vs stored in the DB' }).toBe('match')
    const stored = await seed.storedGroups()
    expect(stored.length).toBeGreaterThan(0)
    expect(stored, 'stored group numbers are gapless 1..N').toEqual(stored.map((_, i) => i + 1))
  }

  test('desktop: rename a group; the label follows on Manpower and Sound-off, and the DMC label source agrees', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const n = (await ps.groupsOf())[A1]!
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    await expect(page.locator('tr', { hasText: A1 }).first()).toBeVisible()
    await page.getByRole('button', { name: `Rename Group ${n}`, exact: true }).first().click()
    await page.getByRole('textbox', { name: `Name for Group ${n}`, exact: true }).fill('E2E Iloilo')
    await page.getByRole('textbox', { name: `Name for Group ${n}`, exact: true }).press('Enter')
    await expect(seen(page, 'E2E Iloilo')).toBeVisible()
    await expectScreenIsStoredAndGapless(page, ps)
    await page.goto(PS_SOUNDOFF)
    await expandAll(page)
    await expect(seen(page, 'E2E Iloilo')).toBeVisible()
    // The label a freshly generated DMC prints comes from this one read (Task 14); it must say what the header says.
    await expect.poll(async () => (await ps.labelOf(A1))).toEqual({ store_group: n, name: 'E2E Iloilo' })
    expect(formatDmcGroupNo(n, 'E2E Iloilo')).toBe(`${n} (E2E Iloilo)`)
  })

  test('"+ New group" on two members of a three-branch group: three distinct groups, still gapless', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const start = await ps.groupsOf()
    // Seeded together: A1, A3 and A4 are ONE group, so each move below must visibly split it further.
    expect(start[A3]).not.toBeNull()
    expect([start[A1], start[A4]]).toEqual([start[A3], start[A3]])
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    for (const branch of [A1, A4]) {
      const r = page.locator('tr', { hasText: branch }).first()
      await r.getByRole('button', { name: 'Assign', exact: true }).click()
      // The popover is portalled to <body>, so it is NOT inside the row: find it by role + its aria-label (title of the trigger).
      const popover = page.getByRole('dialog', { name: 'Assign group' })
      await expect(popover).toBeVisible()
      await popover.getByRole('button', { name: '+ New group' }).click()
      // The popover closes as soon as the server action resolves (before router.refresh() lands), so this only says the
      // click was accepted; the DB poll below is what proves the write happened and the group really split.
      await expect(popover).toHaveCount(0)
      await expect.poll(async () => {
        const g = await ps.groupsOf()
        return branch === A1 ? g[A1] !== g[A3] : g[A4] !== g[A3] && g[A4] !== g[A1]
      }, { message: `${branch} is in a group of its own` }).toBe(true)
    }
    // Numbers come from the DB: three branches that began in ONE group are now in three different ones.
    const end = await ps.groupsOf()
    expect(new Set([end[A1], end[A3], end[A4]]).size).toBe(3)
    expect(end[A1], 'first moved branch vs its remaining sibling').not.toBe(end[A3])
    expect(end[A4], 'second moved branch vs its remaining sibling').not.toBe(end[A3])
    expect(end[A4], 'second moved branch vs the first moved branch').not.toBe(end[A1])
    await page.reload()
    await expandAll(page)
    await expectScreenIsStoredAndGapless(page, ps)
  })

  test('mobile: rename through the bottom sheet, then clear it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    // Read the label BEFORE opening: the bottom sheet is modal, so the page behind it leaves the accessibility tree.
    const label = (await page.getByRole('button', { name: /^Rename Group \d+$/ }).first().getAttribute('aria-label'))!.replace('Rename ', '')
    const rename = page.getByRole('button', { name: `Rename ${label}`, exact: true })
    const member = Object.entries(await ps.groupsOf()).find(([, g]) => `Group ${g}` === label)![0]   // a branch of the group being renamed
    await rename.click()
    await page.getByRole('textbox', { name: `Name for ${label}`, exact: true }).fill('E2E Cebu')
    // dispatchEvent: the Next dev indicator overlays the sheet's bottom row in dev and swallows real pointer clicks.
    await page.getByRole('button', { name: 'Save' }).dispatchEvent('click')
    await expect(seen(page, 'E2E Cebu')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)   // the sheet has closed: our write finished
    // Deliberately NO wait for router.refresh() here: Clear straight after Save used to be a silent no-op while the refresh
    // was in flight (the editor stayed disabled). Fix round 1 (item B) made it work, and this is the regression guard.
    await rename.click()
    await page.getByRole('button', { name: 'Clear' }).dispatchEvent('click')
    await expect.poll(async () => (await ps.labelOf(member)).name).toBeNull()
    await expect(page.getByText('E2E Cebu').filter({ visible: true })).toHaveCount(0)
  })

  // #1601, forced instead of left to timing: Save's router.refresh() is held back until AFTER Clear has painted AND its own
  // refresh has landed, so the held payload (rendered before Clear committed, still holding the old name) arrives last.
  // The newer edit must still win. (Measured on Next 16.4.3: the router drops a superseded refresh when a newer one is
  // dispatched, so this passes with or without useWriteWins; the unit tests in GroupHeaderLabel.test.tsx are what pin both
  // arrival orders. This is the check that the real router + hook never repaint the old name.) The held response is
  // gated on really containing the saved name, so the "stale" payload is not already the cleared one.
  test('mobile: a slow refresh from Save cannot bring the cleared name back', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    const label = (await page.getByRole('button', { name: /^Rename Group \d+$/ }).first().getAttribute('aria-label'))!.replace('Rename ', '')
    const rename = page.getByRole('button', { name: `Rename ${label}`, exact: true })
    const member = Object.entries(await ps.groupsOf()).find(([, g]) => `Group ${g}` === label)![0]
    let release: () => void = () => {}
    const held = new Promise<void>((r) => { release = r })
    let markStale: () => void = () => {}
    const staleCaptured = new Promise<void>((r) => { markStale = r })   // the held response holds the saved name
    let heldRequest: unknown = null
    let heldOne = false
    await page.route(/[?&]_rsc=/, async (route) => {
      const req = route.request()
      if (req.method() !== 'GET' || heldOne || req.headers()['next-router-prefetch']) return route.continue()   // only Save's refresh
      heldOne = true
      const res = await route.fetch()   // rendered NOW, i.e. before Clear commits
      if (!(await res.text()).includes('E2E Cebu')) { heldOne = false; return route.fulfill({ response: res }) }   // not the refresh we want
      heldRequest = req
      markStale()
      await held
      return route.fulfill({ response: res })
    })
    await rename.click()
    await page.getByRole('textbox', { name: `Name for ${label}`, exact: true }).fill('E2E Cebu')
    await page.getByRole('button', { name: 'Save' }).dispatchEvent('click')
    await expect(seen(page, 'E2E Cebu')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await staleCaptured   // from here on the held payload is known to carry the old name
    const isRefresh = (r: Response) => /[?&]_rsc=/.test(r.url()) && r.request().method() === 'GET' && r.request() !== heldRequest && !r.request().headers()['next-router-prefetch']
    const clearRefresh = page.waitForResponse(isRefresh)   // Clear's own refresh (not held): it lands BEFORE the stale one
    await rename.click()
    await page.getByRole('button', { name: 'Clear' }).dispatchEvent('click')
    await expect.poll(async () => (await ps.labelOf(member)).name).toBeNull()
    await expect(page.getByText('E2E Cebu').filter({ visible: true })).toHaveCount(0)   // painted from Clear's result
    await clearRefresh   // so the stale payload is the LAST one to arrive
    const delivered = page.waitForResponse((r) => r.request() === heldRequest)
    release()   // now the stale payload is delivered to the page
    await delivered
    await page.waitForLoadState('networkidle')   // and anything it triggers (a corrective refresh) has finished
    await expect(page.getByText('E2E Cebu').filter({ visible: true })).toHaveCount(0)
    await page.unroute(/[?&]_rsc=/)
    await page.reload()
    await expandAll(page)
    await expect(page.getByText('E2E Cebu').filter({ visible: true })).toHaveCount(0)
  })

  // The Assign popover is portalled to <body> and position:fixed from the trigger's rect (fix round 1, item A), because it
  // used to be clipped by the desktop tables (overflow-auto + sticky name column) and the mobile cards (overflow-hidden)
  // and painted over by the next row's button. Open the first and the last trigger on each page: the first overlaps the
  // rows below it, the last hangs off the bottom of its container. All four geometry facts must hold.
  for (const [vp, w, h] of [['desktop', 1400, 1100], ['mobile', 390, 844]] as const) {
    for (const [pageName, url] of [['Manpower', PS_MANPOWER], ['Sound-off', PS_SOUNDOFF]] as const) {
      for (const which of ['first', 'last'] as const) {
        test(`${vp} ${pageName} (${which} Assign): the popover is fully visible, not clipped or covered`, async ({ page }) => {
          await page.setViewportSize({ width: w, height: h })
          await page.goto(url)
          await expandAll(page)
          const triggers = page.getByRole('button', { name: 'Assign', exact: true })
          await expect(triggers.first()).toBeVisible()
          const t = which === 'first' ? triggers.first() : triggers.last()
          await t.scrollIntoViewIfNeeded()
          // Mobile: the Next dev indicator can sit over the trigger and swallow a real pointer click, so dispatch the click.
          if (vp === 'mobile') await t.dispatchEvent('click'); else await t.click()
          const g = await popoverGeometry(page)
          test.info().annotations.push({ type: 'popover geometry', description: JSON.stringify(g) })
          expect(g.tested, 'at least one sample point of the popover is on screen').toBeGreaterThan(0)
          expect(g.sideways, `popover box ${g.box} escapes the viewport ${g.viewport} sideways`).toBe(true)
          expect(g.vertical, `popover box ${g.box} escapes the viewport ${g.viewport} vertically`).toBe(true)
          expect(g.escaped, 'popover must be portalled to <body> so no overflow ancestor can clip it').toBe(true)
          expect(g.coveredBy, `${g.tested} points tested`).toEqual([])
        })
      }
    }
  }

  test('Groups strip: a chip opens a collapsed SA and the target header lands below the sticky thead', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 420 })   // short, so the jump really scrolls
    const n = (await ps.groupsOf())[B1]!
    await page.goto(PS_MANPOWER)
    // SAs start collapsed: the target row does not exist until the chip opens its SA.
    await expect(page.locator(`#group-${n}`)).toHaveCount(0)
    const chip = page.getByRole('navigation', { name: 'Groups' }).getByRole('link', { name: new RegExp(`^Group ${n}\\b`) })
    await expect(chip).toBeVisible()
    await expect(async () => {   // retry the click until hydration has attached the handler
      await chip.click()
      await expect(page.locator(`#group-${n}`)).toHaveCount(1, { timeout: 1500 })
    }).toPass({ timeout: 30_000 })
    await expect(page).toHaveURL(new RegExp(`#group-${n}$`))   // set by the jump AFTER it scrolled
    const m = await page.locator(`#group-${n}`).evaluate((el) => {
      const r = el.getBoundingClientRect()
      const thead = el.closest('table')?.querySelector('thead')
      return { top: r.top, bottom: r.bottom, theadBottom: thead ? thead.getBoundingClientRect().bottom : null, scrollY: window.scrollY, vh: window.innerHeight }
    })
    test.info().annotations.push({ type: 'jump geometry', description: JSON.stringify(m) })
    expect(m.theadBottom).not.toBeNull()
    expect(m.top).toBeGreaterThanOrEqual(m.theadBottom! - 0.5)
    expect(m.bottom).toBeLessThanOrEqual(m.vh)
  })

  test('Escape while the reliever <select> has focus cancels the rename editor', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const n = (await ps.groupsOf())[A3]!
    const nameBefore = (await ps.labelOf(A3)).name
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    await page.getByRole('button', { name: `Rename Group ${n}`, exact: true }).first().click()
    const box = page.getByRole('textbox', { name: `Name for Group ${n}`, exact: true })
    await box.fill('E2E discarded')
    const sel = page.getByLabel(`Reliever branch for Group ${n}`, { exact: true })
    await sel.focus()
    await expect(sel).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(box).toHaveCount(0)   // editor closed
    await expect(page.getByText('E2E discarded')).toHaveCount(0)   // and the draft was dropped, not saved
    await expect(page.getByRole('button', { name: `Rename Group ${n}`, exact: true }).first()).toBeVisible()
    // And nothing reached the database: reload (a fresh server render) and read the stored name.
    await page.reload()
    await expandAll(page)
    await expect(page.getByText('E2E discarded')).toHaveCount(0)
    expect((await ps.labelOf(A3)).name).toBe(nameBefore)
  })

  test('Master Lists › Stores (McDonalds) shows stored, gapless numbers', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto(STORES)
    await expect(page.locator('tr', { hasText: A1 }).first()).toBeVisible()
    await expectScreenIsStoredAndGapless(page, mc)
    await page.screenshot({ path: 'test-results/store-groups-stores.png' })
  })

  test('Master Lists › Stores: the Groups strip shows and a chip scrolls its group header into view', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 420 })   // short, so the jump really scrolls
    const n = (await mc.groupsOf())[B1]!
    await page.goto(STORES)
    await expect(page.locator('tr', { hasText: A1 }).first()).toBeVisible()
    const strip = page.getByRole('navigation', { name: 'Groups' })
    await expect(strip).toBeVisible()
    await expect(strip).toContainText(/\d+ groups?/)
    const chip = strip.getByRole('link', { name: new RegExp(`^Group ${n}\\b`) })
    await expect(chip).toBeVisible()
    // The Stores page has no collapsible SA sections: the header exists up front, the chip just has to bring it to the top.
    await expect(page.locator(`#group-${n}`)).toHaveCount(1)
    // Precondition (so the jump below cannot pass vacuously): nothing has scrolled yet and the target header is below the
    // fold. Bravo's group sorts after Alpha's, behind the page header, stat cards and Alpha's whole table, which are far
    // taller than 420px; if that ever stops being true this fails here instead of passing without a scroll.
    const before = await page.locator(`#group-${n}`).evaluate((el) => ({ top: el.getBoundingClientRect().top, scrollY: window.scrollY, vh: window.innerHeight }))
    expect(before.scrollY).toBe(0)
    expect(before.top, 'target header starts below the fold').toBeGreaterThan(before.vh)
    // Retry until the HANDLER ran: a pre-hydration click is a native hash jump (URL changes, but no focus), so the
    // retry condition is focus on the target, which only GroupJumpLink's handler does.
    await expect(async () => {
      await chip.click()
      await expect(page.locator(`#group-${n}`)).toBeFocused({ timeout: 1500 })
    }).toPass({ timeout: 30_000 })
    await expect(page).toHaveURL(new RegExp(`#group-${n}$`))   // set by the jump AFTER it scrolled
    const m = await page.locator(`#group-${n}`).evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, vh: window.innerHeight, scrollY: window.scrollY }
    })
    test.info().annotations.push({ type: 'jump geometry', description: JSON.stringify(m) })
    expect(m.scrollY, 'the jump really scrolled the page').toBeGreaterThan(0)
    expect(m.top).toBeGreaterThanOrEqual(0)
    expect(m.bottom).toBeLessThanOrEqual(m.vh)
  })

  test('reassign (Master Lists › Stores, McDonalds): the replacement takes the group, the old branch is released', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const start = await mc.groupsOf()
    expect(start[SPARE]).toBeNull()
    await page.goto(STORES)
    await page.locator('tr', { hasText: A1 }).first().getByRole('button', { name: 'Change' }).click()
    await page.getByPlaceholder('Search stores…').fill(SPARE)
    await page.getByRole('button', { name: new RegExp(SPARE) }).click()
    await expect.poll(async () => (await mc.groupsOf())[A1]).toBeNull()
    const end = await mc.groupsOf()
    expect(end[SPARE]).not.toBeNull()
    expect(end[SPARE]).toBe(end[A3])   // Alpha 1 and Alpha 3 shared a group; Spare took Alpha 1's seat
  })

  test('DTR shows the group chip next to the store name (extra E2)', async ({ page }) => {
    // The DTR page lists only branches that have a DTR cell in the period (no cells = no row), and the seeded branches have
    // none, so give Alpha 1 one for today (PHT): the default period is the half-month that contains it. Removed by restore().
    const today = todayPHT()
    await ps.seedDtrRows(ps.idByName.get(A1)!, { periodCode: E2E_PERIOD_CODE, start: today, end: today }, { [today]: 8 })
    await page.goto('/dashboard/reports/securityassistant/planet-sports/dtr')
    await expandAll(page)   // the branches sit under collapsed 'SA: ...' sections
    const row = page.locator('tr', { hasText: 'E2E-SG Alpha 1' }).first()
    await expect(row.getByText(/^Group \d+/)).toBeVisible()
  })

  test('admin opens Group changes and sees the rename (extra E7)', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto(PS_MANPOWER)
    await page.getByRole('button', { name: 'Group changes' }).click()
    await expect(page.getByText(/renamed|Name “/).first()).toBeVisible()
  })
})

test.describe.serial('store group names (SA)', () => {
  // global-setup writes sa.json empty when the env var is unset OR the SA user does not exist in this DB.
  test.skip(!process.env.E2E_TEST_SA_EMAIL || !saStateHasCookies(), 'no signed-in SA (E2E_TEST_SA_EMAIL unset, or e2e/.auth/sa.json has no cookies because the SA user is missing from this DB) — re-run seed-db.mjs, then the suite; SA walkthrough skipped')
  test.use({ storageState: 'e2e/.auth/sa.json' })
  let ps: Awaited<ReturnType<typeof seedStoreGroups>>
  test.beforeAll(async () => { ps = await seedStoreGroups('Planet Sports', { linkSaEmail: process.env.E2E_TEST_SA_EMAIL }) })
  test.afterAll(async () => { await ps?.restore() })

  test('an SA of the client renames a group and gets Assign on Sound-off', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    const n = (await ps.groupsOf())[A1]!
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    await page.getByRole('button', { name: `Rename Group ${n}`, exact: true }).first().click()
    await page.getByRole('textbox', { name: `Name for Group ${n}`, exact: true }).fill('E2E SA Name')
    await page.getByRole('textbox', { name: `Name for Group ${n}`, exact: true }).press('Enter')
    await expect(seen(page, 'E2E SA Name')).toBeVisible()
    await expect.poll(async () => (await ps.labelOf(A1)).name).toBe('E2E SA Name')
    await page.goto(PS_SOUNDOFF)
    await expandAll(page)
    await expect(page.getByRole('button', { name: 'Assign', exact: true }).first()).toBeVisible()
  })
})

// ── PR 3: the DMC is frozen at generation (D5 / E8 / E9 / E10 / E12), and one rule picks a store's SA (D6) ────────────────
// One closed payroll period, one guard on Alpha 1 with three DTR cells (9.5h, a 13h day that makes the over-12h supplement, 8h),
// a legacy branch in the same group whose payroll DMC predates Migration C (render_props / group_label NULL), and the E2E SA email
// (saEmail only RESOLVES the signed-in SA for the own-page check — it does NOT link that SA to any branch; D6 step 9 seeds its own
// 'sa'-type winner). Everything is created through store-groups-seed.ts and removed by restore().
test.describe.serial('store groups — frozen DMC + SA rule', () => {
  let ps: Awaited<ReturnType<typeof seedStoreGroups>>
  let a1: string, group: number, period: SeedPeriod, guardId: string, legacy: { id: string; name: string }, token: string
  const DMC_PAGE = () => `/dashboard/admin/manhour/dmc/${a1}/${period.periodCode}`
  const day = (i: number) => addDaysPHT(period.start, i)
  const REG_REASON = 'E2E frozen-chart check'
  // Hours on Alpha 1's three cells. The 13h day is the one over 12 hours: REG 8 + OT 4 + 1 beyond.
  const ORIGINAL = 9.5, EDITED = 6.5, OVER_12 = 13, BACK_UNDER_12 = 8

  // The server-action call behind the Regenerate button, captured from the page so it can be replayed on another document id.
  let regenerateCall: { url: string; headers: Record<string, string>; body: string } | null = null
  function captureRegenerate(page: Page) {
    page.on('request', (r) => {
      const h = r.headers()
      const body = r.postData() ?? ''
      if (r.method() === 'POST' && h['next-action'] && body.includes('"documentId"') && body.includes('"reason"')) {
        regenerateCall = { url: r.url(), headers: { 'next-action': h['next-action'], 'next-router-state-tree': h['next-router-state-tree'] ?? '', 'content-type': h['content-type'] ?? 'text/plain;charset=UTF-8', accept: h['accept'] ?? 'text/x-component' }, body }
      }
    })
  }
  // A click before React has attached its handlers does nothing, and these buttons vanish once they work, so wait for the handlers first.
  const hydrated = (el: Locator) => expect.poll(() => el.evaluate((n) => Object.keys(n).some((k) => k.startsWith('__reactProps')))).toBe(true)
  const regenerateViaUi = async (page: Page, reason: string) => {
    page.once('dialog', (d) => { void d.accept(reason) })   // the Regenerate button asks for the reason with window.prompt
    const regenerate = page.getByRole('button', { name: 'Regenerate', exact: true })
    await hydrated(regenerate)
    await regenerate.click()
    await expect(page.getByText('DMC regenerated.')).toBeVisible({ timeout: 90_000 })
  }
  const fileText = async (path: string) => {
    const { data, error } = await ps.admin.storage.from('dmc-documents').download(path)
    if (error || !data) throw new Error(`download ${path}: ${error?.message}`)
    const buf = Buffer.from(await data.arrayBuffer())
    return { buf, runs: pdfTextRuns(buf) }
  }

  test.beforeAll(async () => {
    // saEmail only RESOLVES the signed-in SA (for the own-page check); no branch is linked to it, so D6 step 9 never depends on it.
    ps = await seedStoreGroups('Planet Sports', { saEmail: saStateHasCookies() ? process.env.E2E_TEST_SA_EMAIL : undefined })
    a1 = ps.idByName.get(A1)!
    period = await ps.seedClosedPayrollPeriod(a1)
    group = await ps.nameGroupOf(A1, OLD_GROUP_NAME)
    ;({ guardId } = await ps.seedDtrRows(a1, period, { [day(0)]: ORIGINAL, [day(1)]: OVER_12, [day(2)]: 8 }))
    legacy = await ps.seedLegacyDmcBranch(period)
  })
  test.afterAll(async () => { await ps?.restore() })

  test('setup: the legacy branch shares Alpha 1\'s group and its DMC row has no snapshot', async () => {
    const [{ store_group: a1Group }, { store_group: legacyGroup }] = await Promise.all([a1, legacy.id].map(async (id) => {
      const { data, error } = await ps.admin.from('detachments').select('store_group').eq('id', id).single()
      if (error) throw new Error(error.message)
      return data as { store_group: number | null }
    }))
    expect(a1Group).toBe(group)
    expect(legacyGroup, 'the legacy branch is in the same group').toBe(group)
    const rows = await ps.dmcRows(legacy.id, period.periodCode, 'payroll')
    expect(rows).toHaveLength(1)
    expect([rows[0].render_props, rows[0].group_label]).toEqual([null, null])
    expect(await ps.dmcRows(a1, period.periodCode, 'payroll')).toHaveLength(0)
    expect(await ps.labelOf(A1), 'Alpha 1\'s group carries the name the frozen label will print').toEqual({ store_group: group, name: OLD_GROUP_NAME })
  })

  test('D5/E9: Generate freezes the label and the chart on the row, and creates the supplement (E12)', async ({ page }) => {
    await page.goto(DMC_PAGE())
    const generate = page.getByRole('button', { name: 'Generate DMC', exact: true })
    await hydrated(generate)
    await generate.click()
    await expect(page.getByText('DMC generated successfully.')).toBeVisible({ timeout: 90_000 })
    const [row] = await ps.dmcRows(a1, period.periodCode, 'payroll')
    expect(row, 'a payroll DMC row').toBeTruthy()
    const frozen = row.render_props?.props
    expect(row.render_props?.v).toBe(1)
    expect(String(frozen?.storeGroup)).toBe(`${group} (${OLD_GROUP_NAME})`)
    expect(String(frozen.storeGroup).endsWith(`(${OLD_GROUP_NAME})`)).toBe(true)
    expect(row.group_label, 'group_label equals the printed label').toBe(String(frozen.storeGroup))
    expect(frozen.guards[0].byDate[day(0)], 'the chart is frozen with the hours as generated').toBe(ORIGINAL)
    expect(row.pdf_path).toBeTruthy()
    // E12: the supplement rides with the payroll sheet.
    const supplements = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    expect(supplements).toHaveLength(1)
    expect(supplements[0].voided_at).toBeNull()
    expect(supplements[0].pdf_path).toBeTruthy()
    expect(supplements[0].group_label).toBe(`${group} (${OLD_GROUP_NAME})`)
    await expect.poll(async () => ((await ps.auditFor(row.id, 'dmc.generated'))[0]?.metadata.supplement?.action ?? null), { message: 'dmc.generated audit records the supplement action' }).toBe('create')
  })

  test('the group is renamed through the Manpower header editor, then one DTR cell is changed (steps 3 and 4)', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto(PS_MANPOWER)
    await expandAll(page)
    await page.getByRole('button', { name: `Rename Group ${group}`, exact: true }).first().click()
    await page.getByRole('textbox', { name: `Name for Group ${group}`, exact: true }).fill(NEW_GROUP_NAME)
    await page.getByRole('textbox', { name: `Name for Group ${group}`, exact: true }).press('Enter')
    await expect(seen(page, NEW_GROUP_NAME)).toBeVisible()
    await expect.poll(async () => (await ps.labelOf(A1)).name).toBe(NEW_GROUP_NAME)
    // A later correction to the DTR (the seed's admin client stands in for an edit made after the chart was reviewed).
    await ps.setDtrHours(guardId, day(0), EDITED)
    const [row] = await ps.dmcRows(a1, period.periodCode, 'payroll')
    expect(row.render_props.props.guards[0].byDate[day(0)], 'neither the rename nor the edit touches the frozen row').toBe(ORIGINAL)
    expect(row.group_label).toBe(`${group} (${OLD_GROUP_NAME})`)
  })

  test('D5/E9: signing through the client portal prints the chart that was reviewed (Old Name, original hours)', async ({ page }) => {
    token = await ps.issueSignToken(period.periodCode)
    await page.goto(`/client-portal/dmc/${token}`)
    const canvas = page.locator('canvas').first()
    await expect(canvas).toBeVisible()
    // Pre-hydration pointer events draw nothing: wait for React to attach its props to the canvas.
    await expect.poll(() => canvas.evaluate((el) => Object.keys(el).some((k) => k.startsWith('__reactProps')))).toBe(true)
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + 30, box.y + 60)
    await page.mouse.down()
    for (const [dx, dy] of [[80, 20], [140, 90], [200, 30], [260, 80]]) await page.mouse.move(box.x + dx, box.y + dy, { steps: 6 })
    await page.mouse.up()
    await page.getByLabel('Your full name').fill('E2E Client Rep')
    await page.getByRole('checkbox').check()
    await page.getByRole('button', { name: /^Sign all/ }).first().click()
    // The success card is replaced by 'Nothing to sign' as soon as router.refresh() lands (nothing is left unsigned), so either
    // is the page saying it worked; the rows below are the real proof.
    await expect(page.getByText(/signed successfully/).or(page.getByText('Nothing to sign'))).toBeVisible({ timeout: 90_000 })
    await expect.poll(async () => (await ps.dmcRows(a1, period.periodCode, 'payroll'))[0]?.signed_at ?? null, { timeout: 60_000 }).not.toBeNull()

    const [row] = await ps.dmcRows(a1, period.periodCode, 'payroll')
    expect(row.signed_at).toBeTruthy()
    expect(row.signed_pdf_sha256, 'signed_pdf_sha256 is set').toMatch(/^[0-9a-f]{64}$/)
    await expect.poll(async () => ((await ps.auditFor(row.id, 'dmc.signed'))[0]?.metadata.render_source ?? null), { message: 'the dmc.signed audit says which path rendered the signed PDF' }).toBe('snapshot')
    const { buf, runs } = await fileText(row.signed_pdf_path)
    expect(createHash('sha256').update(buf).digest('hex'), 'the stored hash is the hash of the stored file').toBe(row.signed_pdf_sha256)
    // The PDF text helper reads standard-font PDFs only (e2e/fixtures/pdf-text.ts); a failure to find ANY text throws, so this is not vacuous.
    expect(runs.some((r) => r.includes(`${group} (${OLD_GROUP_NAME})`)), `Group No. prints the frozen label; runs: ${runs.slice(0, 12).join(' | ')}`).toBe(true)
    expect(runs.some((r) => r.includes(NEW_GROUP_NAME)), 'the new name is not on the signed sheet').toBe(false)
    expect(runs, 'the original hours are on the sheet').toContain(String(ORIGINAL))
    expect(runs, 'the edited hours are not').not.toContain(String(EDITED))
    // The legacy sheet in the same signing session had no snapshot: it was rendered live and says so.
    const [legacyRow] = await ps.dmcRows(legacy.id, period.periodCode, 'payroll')
    expect(legacyRow.signed_at).toBeTruthy()
    await expect.poll(async () => ((await ps.auditFor(legacyRow.id, 'dmc.signed'))[0]?.metadata.render_source ?? null)).toBe('live')
    const legacyText = (await fileText(legacyRow.signed_pdf_path)).runs
    expect(legacyText.some((r) => r.includes(`${group} (${NEW_GROUP_NAME})`)), 'the legacy sheet prints the live label').toBe(true)
  })

  test('E9: the client bundle prints Old Name for the frozen sheet and the live label for the legacy sheet', async ({ page }) => {
    await page.addInitScript(() => { Object.defineProperty(navigator, 'canShare', { value: () => false }) })   // force the plain download path
    await page.goto(`/dashboard/admin/manhour/dmc?client=${ps.clientId}&period=${period.periodCode}`)
    const button = page.getByRole('button', { name: 'Generate client bundle PDF' })
    await expect(button).toBeEnabled()
    let runs: string[] = []
    await expect(async () => {   // the click only counts once the page has hydrated
      const download = page.waitForEvent('download', { timeout: 20_000 })
      await button.click()
      runs = pdfTextRuns(fs.readFileSync((await (await download).path())!))
    }).toPass({ timeout: 120_000 })
    expect(runs.some((r) => r.includes(`${group} (${OLD_GROUP_NAME})`)), 'the frozen sheet keeps Old Name').toBe(true)
    expect(runs.some((r) => r.includes(`${group} (${NEW_GROUP_NAME})`)), 'the legacy sheet prints the live label').toBe(true)
    expect(runs).toContain(String(ORIGINAL))
    expect(runs).not.toContain(String(EDITED))
  })

  test('E10 + E12: regenerating the signed DMC voids it, reprints the current label and replaces the supplement', async ({ page }) => {
    captureRegenerate(page)
    await page.goto(DMC_PAGE())
    const before = await ps.dmcRows(a1, period.periodCode, 'payroll')
    const beforeSupplement = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    expect(before).toHaveLength(1)
    await regenerateViaUi(page, REG_REASON)

    const rows = await ps.dmcRows(a1, period.periodCode, 'payroll')
    expect(rows).toHaveLength(2)
    const [oldRow, newRow] = rows
    expect(oldRow.voided_at, 'the signed row is voided').toBeTruthy()
    expect(oldRow.signed_pdf_path, 'and keeps its signed file').toBeTruthy()
    expect(oldRow.group_label).toBe(`${group} (${OLD_GROUP_NAME})`)
    expect(newRow.voided_at).toBeNull()
    expect([newRow.signed_at, newRow.signed_pdf_path]).toEqual([null, null])
    expect(newRow.group_label).toBe(`${group} (${NEW_GROUP_NAME})`)
    expect(String(newRow.render_props.props.storeGroup)).toBe(newRow.group_label)
    expect(newRow.render_props.props.guards[0].byDate[day(0)], 'regenerating re-freezes the CURRENT hours').toBe(EDITED)
    await expect.poll(async () => {
      const a = (await ps.auditFor(newRow.id, 'dmc.regenerated'))[0]?.metadata
      return a ? [a.group_label_before, a.group_label_after] : null
    }, { message: 'dmc.regenerated records the label before and after' }).toEqual([`${group} (${OLD_GROUP_NAME})`, `${group} (${NEW_GROUP_NAME})`])

    // E12: the over-12h row is replaced with the payroll regenerate.
    const supplements = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    expect(supplements).toHaveLength(beforeSupplement.length + 1)
    const [oldSup, newSup] = supplements
    expect(oldSup.id).toBe(beforeSupplement[0].id)
    expect(oldSup.voided_at).toBeTruthy()
    expect(oldSup.voided_reason).toBe(`Replaced with payroll regenerate: ${REG_REASON}`)
    expect(newSup.voided_at).toBeNull()
    expect(newSup.pdf_path).toBeTruthy()
    expect(newSup.group_label).toBe(`${group} (${NEW_GROUP_NAME})`)
    await expect.poll(async () => ((await ps.auditFor(newRow.id, 'dmc.regenerated'))[0]?.metadata.supplement?.action ?? null)).toBe('replace')
    expect(regenerateCall, 'the Regenerate click was captured for the replay in the next test').not.toBeNull()
  })

  test('step 8: a supplement cannot be regenerated on its own, and nothing is voided by trying', async ({ page }) => {
    await page.goto(DMC_PAGE())
    const heading = page.getByRole('heading', { name: 'Beyond-12h Supplement' })
    await expect(heading).toBeVisible()
    // The UI offers no Regenerate on the supplement (only the payroll and billing panels have one) ...
    await expect(heading.locator('xpath=..').getByRole('button')).toHaveCount(0)
    // (the same locator on the payroll panel does find its buttons, so the zero above is not a broken selector)
    await expect(page.getByRole('heading', { name: /^Payroll DMC/ }).locator('xpath=..').getByRole('button', { name: 'Regenerate', exact: true })).toHaveCount(1)
    // ... so the refusal is exercised on the wire: the exact server-action request the Regenerate button sent, with the
    // supplement's id in place of the payroll document's.
    expect(regenerateCall, 'captured in the previous test').not.toBeNull()
    const [live] = (await ps.dmcRows(a1, period.periodCode, 'beyond_12h')).filter((r) => r.voided_at == null)
    const rowsBefore = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    const args = JSON.parse(regenerateCall!.body) as Array<{ documentId: string; reason: string }>
    args[0] = { ...args[0], documentId: live.id }
    const res = await page.request.post(regenerateCall!.url, { headers: regenerateCall!.headers, data: JSON.stringify(args) })
    expect(res.status()).toBe(200)
    expect(await res.text()).toContain('regenerated with its payroll DMC')
    const rowsAfter = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    expect(rowsAfter.map((r) => [r.id, r.voided_at])).toEqual(rowsBefore.map((r) => [r.id, r.voided_at]))
    expect(rowsAfter.filter((r) => r.voided_at == null).map((r) => r.id)).toEqual([live.id])
  })

  test('E12: once no DTR day is over 12 hours, regenerating payroll voids the supplement and leaves none live', async ({ page }) => {
    await ps.setDtrHours(guardId, day(1), BACK_UNDER_12)
    await page.goto(DMC_PAGE())
    await regenerateViaUi(page, 'E2E back under 12h')
    const payroll = await ps.dmcRows(a1, period.periodCode, 'payroll')
    expect(payroll).toHaveLength(3)
    const newest = payroll[2]
    expect(newest.voided_at).toBeNull()
    const supplements = await ps.dmcRows(a1, period.periodCode, 'beyond_12h')
    expect(supplements.filter((r) => r.voided_at == null), 'no live supplement').toHaveLength(0)
    expect(supplements.at(-1)!.voided_reason).toBe('Replaced with payroll regenerate: E2E back under 12h')
    await expect.poll(async () => ((await ps.auditFor(newest.id, 'dmc.regenerated'))[0]?.metadata.supplement?.action ?? null)).toBe('void')
    await page.reload()
    // The page must have rendered (the payroll sheet is there) before 'no supplement heading' means anything.
    await expect(page.getByRole('heading', { name: /^Payroll DMC/ })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Beyond-12h Supplement' })).toHaveCount(0)
  })

  // ── D6: one SA rule ──────────────────────────────────────────────────────────────────────────────────────────────────
  const DEVIATION = '/dashboard/admin/manhour/manpower-deviation?type=manhours'
  // The SA group headings of the deviation table, in order ("SA · Name(n)": the row that also carries the subtotals).
  // textContent, not innerText: the heading is CSS-uppercased, and only the group rows carry aria-expanded (not the Grand total row).
  const saHeadings = (page: Page) => page.locator('tbody th[scope="row"][aria-expanded]').evaluateAll((els) => els.map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()))

  test('D6: a second "Security Assistant" row with a lower id does not move the store off its real SA', async ({ page }) => {
    // Always runs: the winner is an 'sa'-type employee seeded here (no auth user), not the signed-in SA.
    const extra = await ps.seedExtraSa(a1)
    expect(extra.lowId < extra.winnerId, 'the supervisor row\'s employee id sorts below the SA\'s').toBe(true)
    await page.goto(`${DEVIATION}&detachment=${a1}`)
    // Polled: a render in flight can briefly show the group twice (seen under heavy load), and the settled page must show one.
    await expect.poll(() => saHeadings(page), { message: 'the store is under the SA, once' }).toEqual([expect.stringContaining(`SA · ${extra.winnerName}`)])
    expect((await saHeadings(page)).join('\n')).not.toContain(extra.lowName)
    await expect(page.getByText('SA headings could not be loaded')).toHaveCount(0)
  })

  test.describe('the SA own page', () => {
    test.use({ storageState: 'e2e/.auth/sa.json' })
    test('D6: the signed-in SA still sees their store on their own Manhour Deviation page (visibility unchanged)', async ({ page }) => {
      // The only skippable D6 step (brief): it needs a signed-in SA. Same shape as step 9, on Alpha 2, with the signed-in SA as the winner.
      test.skip(!ps.saEmployeeName || !saStateHasCookies(), 'no signed-in SA in this DB')
      const a2 = ps.idByName.get(A2)!
      const extra = await ps.seedExtraSa(a2, 'real')
      await page.goto(`/dashboard/reports/securityassistant/planet-sports/manhour-deviation?det=${a2}`)
      await expect(page.locator('tbody').getByText(A2, { exact: true }).first()).toBeVisible()
      await expect.poll(() => saHeadings(page)).toEqual([expect.stringContaining(`SA · ${extra.winnerName}`)])
    })
  })

  test('D6: a store with no client is listed under its SA in the all-clients view, not under Unassigned', async ({ page }) => {
    const clientless = await ps.seedClientlessDetachment()
    await page.goto(`${DEVIATION}&detachment=${clientless.id}`)
    await expect.poll(() => saHeadings(page), { message: 'the store is under its own SA, once' }).toEqual([expect.stringContaining(`SA · ${clientless.saName}`)])
    expect((await saHeadings(page)).join('\n')).not.toMatch(/No SA or Detachment Commander/)
    await expect(page.locator('tbody').getByText(clientless.name, { exact: true }).first()).toBeVisible()
  })
})
