// e2e/fixtures/managed-picker.ts
//
// Shared helpers for the ManagedCombobox specs (e2e/option-lists/*). Not a spec: Playwright only runs *.spec.ts.
import { expect, type Page } from './test'
import { createClient } from '@supabase/supabase-js'
import { isLocalSupabaseUrl } from './local-url.mjs'

/** Service-role client for fixtures and cleanup. Local stacks only, like the other specs that seed. */
export function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

// Unique per run: parallel workers (and --repeat-each) can start in the same millisecond.
export const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

export const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Anchored: the action row "Add “<name>” as a new …" also contains the name.
export const exactOption = (label: string) => new RegExp(`^${esc(label)}(\\b|$)`)

/**
 * The picker whose trigger is named `name` (its ariaLabel). The trigger is server-rendered, so it is visible and
 * clickable before React hydrates, and a click in that window does nothing: `open` retries the click until the menu is
 * really open, but never toggles an open one shut.
 *
 * `open` first waits for the trigger to be ENABLED: while a write (add / rename / undo) is still settling the trigger
 * is disabled and the popover still open, and the settle then closes it in the same commit that re-enables the
 * trigger. Reading `aria-expanded` before that races the close — under load the test filtered or clicked a row just
 * before the popover vanished (a Rename that stays disabled, then detaches; a filter that finds 0 options).
 */
export function picker(page: Page, name: string) {
  const trigger = page.getByRole('button', { name, exact: true })
  const search = page.getByRole('combobox', { name: `Search ${name}` })
  const open = async () => {
    await expect(trigger, `${name}: the last write settles (trigger re-enabled)`).toBeEnabled({ timeout: 60_000 })
    await expect(async () => {
      if ((await trigger.getAttribute('aria-expanded', { timeout: 2_000 })) !== 'true') await trigger.click({ timeout: 2_000 })
      await expect(search).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
  }
  /** Open, filter to `text`. */
  const find = async (text: string) => {
    await open()
    await search.fill(text)
  }
  return { trigger, search, open, find }
}

/** A sonner toast containing `text`. */
export const toastWith = (page: Page, text: string | RegExp) => page.locator('[data-sonner-toast]').filter({ hasText: text })
