// lib/mcdo-stores/__tests__/roving-rollback-runbook.test.ts
//
// docs/runbooks/2026-12-28-mcdo-roving-rollback.sql is hand-run on prod, long after the lock-order migration (20270116100200, #2550) fixed the order its restore steps
// take locks in. The runbook's steps (a) and (c) are comments the owner pastes, so a drift in their text is invisible to every database test. This pins the text that
// matters: a recovery that takes posts or reports before the store rows deadlocks against a link or a store save (the stores come first everywhere else), and one that
// skips the newest-first rollback order or a roll-forward migration leaves bodies of different eras behind. The import fence and revert function (20270120130000) are named in the order, the
// roll-forward and the catalog check: an operator who redeploys the import app with either missing sees the new confirm refused or Undo fail only in production.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const RUNBOOK = readFileSync(join(process.cwd(), 'docs/runbooks/2026-12-28-mcdo-roving-rollback.sql'), 'utf8')
const idx = (needle: string, from = 0) => RUNBOOK.indexOf(needle, from)

describe('2026-12-28 roving rollback runbook, lock order of the roll-forward steps', () => {
  it('(c) key-shares the backed-up stores before it locks the backed-up posts', () => {
    const stores = idx('select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_list) order by s.id for key share;')
    const posts = idx('select 1 from public.detachments d where d.id in (select detachment_id from backups.mcdo_roving_rollback_list) order by d.id for no key update;')
    expect(stores).toBeGreaterThan(0)
    expect(posts).toBeGreaterThan(stores)
  })

  it('(a) key-shares the pick stores before it locks the reports', () => {
    const stores = idx('select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_picks) order by s.id for key share;')
    const reports = idx('select 1 from public.guard_uirs g where g.id in (select uir_id from backups.mcdo_roving_rollback_picks) order by g.id for no key update;')
    expect(stores).toBeGreaterThan(0)
    expect(reports).toBeGreaterThan(stores)
  })

  it('names the newest-first rollback order before this file', () => {
    const audit = idx('2027-01-22-mcdo-import-commit-audit-rollback.sql')
    const fence = idx('2027-01-20-mcdo-import-fence-rollback.sql')
    const newest = idx('2027-01-20-mcdo-import-commit-rollback.sql')
    const first = idx('2027-01-18-mcdo-save-expected-rollback.sql')
    expect(audit).toBeGreaterThan(0)
    expect(fence).toBeGreaterThan(audit)
    expect(newest).toBeGreaterThan(fence)
    expect(first).toBeGreaterThan(newest)
    const a = idx('2027-01-16-mcdo-roving-lock-order-rollback.sql')
    expect(first).toBeGreaterThan(0)
    expect(a).toBeGreaterThan(first)
    const b = idx('2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql')
    const c = idx('2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql')
    expect(a).toBeGreaterThan(0)
    expect(b).toBeGreaterThan(a)
    expect(c).toBeGreaterThan(b)
  })

  it('(b) re-applies all eight migrations in filename order', () => {
    const b = idx('(b) re-apply the migration 20261228100200')
    const line = RUNBOOK.slice(b, RUNBOOK.indexOf('\n', b))
    const order = ['20261228100200', '20270108100600', '20270112100500', '20270116100200', '20270118150000', '20270120110000', '20270120130000', '20270122110200'].map((m) => line.indexOf(m))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((x, y) => x - y)).toEqual(order)
  })

  it('(d) ends with the read-only catalog check that must return true, before the app is deployed again', () => {
    const d = idx('(d) read-only catalog check')
    expect(d).toBeGreaterThan(idx('(c) ONE transaction'))
    const block = RUNBOOK.slice(d, idx('and only then deploy the app again.'))
    for (const marker of ['mcdo_lock_send_rows(', 'p_check_expected', 'public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)', 'public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'public.mcdo_import_revert(uuid,uuid,uuid,jsonb)', 'mcdo_store_imports_fence_trg', 'app.mcdo_store_edit', 'public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)', 'v_locked', 'SELECT p_store_id AS id', "'plpgsql'", 'r.chain_group is not distinct from v_group', "has_function_privilege('service_role'"]) {
      expect(block).toContain(marker)
    }
  })
})
