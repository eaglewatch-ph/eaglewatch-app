import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { END_EDIT_WINDOW_MINUTES, endEditAccess, isInsideEndEditWindow, endEditWindowEnd } from '../end-edit-window'

const T0 = Date.parse('2027-01-10T08:00:00.000Z')
const base = { right: 'own-report' as const, material: true, ownsRecord: true, submittedAtMs: T0, nowMs: T0 + 5 * 60_000, linkedReports: 'none' as const, storeId: 'store-1', hasReason: false }

describe('endEditAccess (#3342): the TypeScript twin of edit_guard_soundoff_locked', () => {
  // Catches: the app answering "open" at exactly 30:00, or the window sliding / closing early on a DTR confirm.
  it('closes AT 30:00 (>=) and is open one millisecond before', () => {
    expect(isInsideEndEditWindow(T0, endEditWindowEnd(T0) - 1)).toBe(true)
    expect(isInsideEndEditWindow(T0, endEditWindowEnd(T0))).toBe(false)
    expect(endEditWindowEnd(T0) - T0).toBe(END_EDIT_WINDOW_MINUTES * 60_000)
  })

  // Catches: one status of the precedence table drifting from the RPC (each row is one status, in the RPC's order).
  it.each([
    ['not material: always ok, even past the window', { material: false, nowMs: T0 + 90 * 60_000 }, 'ok'],
    ['own record via a staff right: own_record_locked, in the window', { right: 'admin' as const, ownsRecord: true }, 'own_record_locked'],
    ['own-report past the window: end_locked', { nowMs: T0 + 30 * 60_000 }, 'end_locked'],
    ['own-report on a record the login no longer owns: end_locked', { ownsRecord: false }, 'end_locked'],
    ['own-report, a pending report linked: end_report_linked', { linkedReports: 'pending' as const }, 'end_report_linked'],
    ['own-report, a decided report linked: end_report_linked', { linkedReports: 'decided' as const }, 'end_report_linked'],
    ['own-report clearing the store: end_store_required', { storeId: null }, 'end_store_required'],
    ['own-report inside the window, nothing linked: ok', {}, 'ok'],
    ['staff without a reason: reason_required', { right: 'admin' as const, ownsRecord: false }, 'reason_required'],
    ['staff with a reason, pending report: end_report_pending', { right: 'own-site' as const, ownsRecord: false, hasReason: true, linkedReports: 'pending' as const }, 'end_report_pending'],
    ['staff with a reason, decided report: ok', { right: 'own-site' as const, ownsRecord: false, hasReason: true, linkedReports: 'decided' as const }, 'ok'],
  ])('%s', (_name, over, want) => {
    expect(endEditAccess({ ...base, ...over })).toBe(want)
  })

  // Catches: changing the window on only one side (the SQL says 30 minutes, the TypeScript another figure).
  it('the migration and this file use the same window', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/migrations/20270218100300_own_end_window_edit_and_trash.sql'), 'utf8')
    expect(sql).toContain(`interval '${END_EDIT_WINDOW_MINUTES} minutes'`)
  })
})
