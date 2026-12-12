// e2e/guard-movement/queue-search-typing.spec.ts
//
// Regression lock for the queue-page search box eating keystrokes.
//
// THE BUG (owner-reported on the Detachments list, fixed in FilterBar):
// the search field pushed its debounced value into the URL, the server
// re-rendered, and the value came back down as a prop — which the field then
// adopted, wiping everything typed during that round-trip. Mid-word the text
// visibly jumped backwards and the following keystrokes concatenated onto the
// stale value, so the page searched for something the user never typed.
//
// WHY THIS TEST IS SHAPED THE WAY IT IS — two traps, both of which produced a
// green-but-meaningless run while the bug was live:
//
//   1. It only reproduces under CONTINUOUS typing. Pause for the 300ms debounce
//      between letters and each new commit starts a navigation that supersedes
//      the in-flight one, so the stale echo never renders. The test therefore
//      types a word, pauses just long enough to commit it, then types without
//      ever leaving a 300ms gap.
//   2. It needs the echo to actually land WHILE typing. A fixed keystroke count
//      can't guarantee that on an unknown-speed dev server, so the tail is typed
//      in a loop that runs until the URL changes (proof the round-trip landed)
//      and the test FAILS if that never happens — a run that didn't exercise the
//      race is a failed run, not a passing one.
//
// The page is only read from: the test types into the search box and asserts on
// what the field holds. No fixtures, no cleanup.

import { test, expect, type Page } from '../fixtures/test'

const QUEUE = '/dashboard/admin/deployment/guard-movement'
// Deliberately matches no guard: the queue renders empty sections fast, so the
// round-trip we're timing is the artificial delay below and not query work.
const FIRST = 'zzq'
const FILLER = 'abcdefghijklmnopqrstuvwxyz'
const RSC_DELAY_MS = 900   // hold the first navigation so typing overlaps it
const KEY_GAP_MS = 110     // well under the 300ms debounce → no superseding commit
const TAIL_BUDGET_MS = 12_000

type Sample = { t: number; value: string }

// Sample the field from inside the page: React writes `.value` directly, which
// fires no event, and polling over the wire is too coarse to catch a wipe that
// is undone by the next keystroke 110ms later.
async function startSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __searchSamples?: { t: number; value: string }[]; __searchTimer?: number }
    w.__searchSamples = []
    const t0 = performance.now()
    w.__searchTimer = window.setInterval(() => {
      const el = document.querySelector('input[type="search"]') as HTMLInputElement | null
      if (el) w.__searchSamples!.push({ t: Math.round(performance.now() - t0), value: el.value })
    }, 25)
  })
}

async function readSamples(page: Page): Promise<Sample[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __searchSamples?: Sample[]; __searchTimer?: number }
    if (w.__searchTimer) window.clearInterval(w.__searchTimer)
    return w.__searchSamples ?? []
  })
}

test.describe('queue search box', () => {
  test('keeps every keystroke while a committed search round-trips', async ({ page }) => {
    // Hold only the FIRST RSC navigation back. That is the one carrying the
    // stale echo; delaying every one would just let each new commit cancel the
    // last and hide the race entirely.
    let delayed = false
    await page.route('**/*', async (route) => {
      if (!delayed && route.request().url().includes('_rsc=')) {
        delayed = true
        await new Promise((r) => setTimeout(r, RSC_DELAY_MS))
      }
      await route.continue()
    })

    await page.goto(QUEUE, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Guard Movement' })).toBeVisible({ timeout: 30_000 })

    const search = page.getByPlaceholder('Search name or code…')
    await expect(search).toBeVisible()
    await search.click()

    await startSampler(page)

    let typed = ''
    for (const ch of FIRST) {
      await page.keyboard.type(ch)
      typed += ch
      await page.waitForTimeout(KEY_GAP_MS)
    }

    // Long enough for the 300ms debounce to fire and put a navigation in flight.
    await page.waitForTimeout(450)

    // Now type continuously until that navigation lands (the URL gains ?q=).
    const started = Date.now()
    let landed = false
    for (let i = 0; !landed && Date.now() - started < TAIL_BUDGET_MS; i++) {
      const ch = FILLER[i % FILLER.length]
      await page.keyboard.type(ch)
      typed += ch
      await page.waitForTimeout(KEY_GAP_MS)
      landed = new URL(page.url()).searchParams.get('q') !== null
    }

    const samples = await readSamples(page)

    expect(
      landed,
      'the committed search never round-tripped, so this run never exercised the race',
    ).toBe(true)
    expect(samples.length, 'sampler collected nothing').toBeGreaterThan(10)

    // The field is only ever appended to, so every observed value must be a
    // prefix of what has been typed, and must never get shorter. A wipe breaks
    // both at once: it drops back to the committed word, then the keystrokes
    // that follow concatenate onto it ("zzq" + "de…" → "zzqde…", not a prefix).
    const offending = samples.filter((s) => !typed.startsWith(s.value))
    expect(
      offending.slice(0, 5),
      `field held text that was never typed (typed "${typed}")`,
    ).toEqual([])

    let high = 0
    const shrank: Sample[] = []
    for (const s of samples) {
      if (s.value.length < high) shrank.push(s)
      high = Math.max(high, s.value.length)
    }
    expect(shrank.slice(0, 5), 'field lost characters mid-typing').toEqual([])

    // And it settles on exactly what was typed, in the field and in the URL.
    await expect(search).toHaveValue(typed)
    await expect(page).toHaveURL(new RegExp(`[?&]q=${typed}(&|$)`), { timeout: 30_000 })
  })
})
