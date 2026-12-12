import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SIGNATURE_SETTING_SLOTS } from '@/lib/signatures/slots'
import { SETTINGS_TAB_FIELD, SETTINGS_TAB_KEYS, KNOWN_KEYS, type SettingsFormTab } from '../settings-tab-keys'

const requireSettingsEditAction = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const revalidatePath = vi.hoisted(() => vi.fn())
const upsert = vi.hoisted(() => vi.fn())
const selectIn = vi.hoisted(() => vi.fn())
// The per-key conditional writes of saveSaPayrollSettings: insert (no stored row) and update-where-value-is-old.
const insertRes = vi.hoisted(() => vi.fn())
const updateRes = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSettingsEditAction, requireSuperAdminAction: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: { settings: { updated: 'settings.updated', sharing_updated: 'settings.sharing.updated' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({ in: selectIn }),
      upsert,
      insert: (row: unknown) => ({ select: () => insertRes(row) }),
      update: (row: unknown) => {
        const eqs: [string, unknown][] = []
        const chain = {
          eq: (col: string, v: unknown) => { eqs.push([col, v]); return chain },
          select: () => updateRes(row, eqs),
        }
        return chain
      },
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { saveSettings, saveSaPayrollSettings } from '../actions'

type Row = { key: string; value: string; updated_at: string }
const writtenRows = () => upsert.mock.calls[0][0] as Row[]
const writtenKeys = () => writtenRows().map((r) => r.key)
const writtenByKey = () => Object.fromEntries(writtenRows().map((r) => [r.key, r.value]))
// A form post as SettingsForm sends it: the active tab's id plus that tab's fields.
const tabForm = (tab: string) => {
  const fd = new FormData()
  fd.set(SETTINGS_TAB_FIELD, tab)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSettingsEditAction.mockResolvedValue({ ok: true, access: {} })
  selectIn.mockResolvedValue({ data: [], error: null })
  upsert.mockResolvedValue({ error: null })
  insertRes.mockImplementation(async (row: { key: string }) => ({ data: [{ key: row.key }], error: null }))
  updateRes.mockImplementation(async (_row: unknown, eqs: [string, unknown][]) => ({
    data: [{ key: eqs.find((e) => e[0] === 'key')?.[1] }], error: null,
  }))
})

describe('saveSettings and the officer signatures', () => {
  it('never writes any of the six signature image keys, even when the form carries them', async () => {
    const fd = tabForm('assignment-order')
    for (const key of Object.keys(SIGNATURE_SETTING_SLOTS)) fd.set(key, 'sig:ao-approver/stale.png')
    fd.set('ddo_president_name', 'Test President')

    expect(await saveSettings({}, fd)).toEqual({ success: true })

    const keys = writtenKeys()
    for (const key of Object.keys(SIGNATURE_SETTING_SLOTS)) expect(keys).not.toContain(key)
    // …and does not even read them, so they can never show up as a changed key.
    const readKeys = selectIn.mock.calls[0][1] as string[]
    for (const key of Object.keys(SIGNATURE_SETTING_SLOTS)) expect(readKeys).not.toContain(key)
    expect(keys).toContain('ddo_president_name')
  })

  it('writes the client proposal signatory name and title', async () => {
    const fd = tabForm('assignment-order')
    fd.set('proposal_signatory_name', 'Dana Reyes')
    fd.set('proposal_signatory_title', 'Head of Sales')

    expect(await saveSettings({}, fd)).toEqual({ success: true })

    const byKey = Object.fromEntries(writtenRows().map((r) => [r.key, r.value]))
    expect(byKey.proposal_signatory_name).toBe('Dana Reyes')
    expect(byKey.proposal_signatory_title).toBe('Head of Sales')
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { changedKeys: expect.arrayContaining(['proposal_signatory_name', 'proposal_signatory_title']) } }),
    )
  })

  it('stores a blank proposal signatory as an empty string (blank = fall back to the DDO Operations Manager / default title)', async () => {
    expect(await saveSettings({}, tabForm('assignment-order'))).toEqual({ success: true })
    const byKey = Object.fromEntries(writtenRows().map((r) => [r.key, r.value]))
    expect(byKey.proposal_signatory_name).toBe('')
    expect(byKey.proposal_signatory_title).toBe('')
  })

  it('refuses a non-editor before touching the database', async () => {
    requireSettingsEditAction.mockResolvedValue({ ok: false, error: 'Only Super Admins and Department Managers can edit app settings.' })
    expect(await saveSettings({}, new FormData())).toEqual({ error: 'Only Super Admins and Department Managers can edit app settings.' })
    expect(upsert).not.toHaveBeenCalled()
  })
})

const keysOf = (tab: SettingsFormTab): string[] => [...SETTINGS_TAB_KEYS[tab]]
const OTHER_TABS = (tab: SettingsFormTab) => (Object.keys(SETTINGS_TAB_KEYS) as SettingsFormTab[]).filter((t) => t !== tab)

describe('saveSettings writes only the keys of the tab that was submitted', () => {
  // The form mounts just the active tab's fields in one <form>; writing the other tabs' keys
  // from that submit blanked them (prod 2026-07-22: a DDO signatory save blanked two SMS settings).
  it('notifications tab: writes its own keys and no DDO / assignment-order / arrival / proposal key', async () => {
    const fd = tabForm('notifications')
    fd.set('sms_api_key', 'key-1')
    fd.set('sms_enabled', 'on')
    expect(await saveSettings({}, fd)).toEqual({ success: true })

    expect(writtenKeys().sort()).toEqual(keysOf('notifications').sort())
    for (const other of OTHER_TABS('notifications')) {
      for (const key of keysOf(other)) expect(writtenKeys()).not.toContain(key)
    }
  })

  it('assignment-order tab (the July scenario): the sms_* / viber_* / critical-incident keys are untouched', async () => {
    const fd = tabForm('assignment-order')
    fd.set('ddo_president_name', 'Test President')
    expect(await saveSettings({}, fd)).toEqual({ success: true })

    expect(writtenKeys().sort()).toEqual(keysOf('assignment-order').sort())
    for (const key of keysOf('notifications')) expect(writtenKeys()).not.toContain(key)
    for (const key of keysOf('arrival-soundoff')) expect(writtenKeys()).not.toContain(key)
    expect(writtenKeys().some((k) => k.startsWith('sms_') || k.startsWith('viber_'))).toBe(false)
  })

  it('arrival-soundoff tab: writes only the five arrival keys', async () => {
    const fd = tabForm('arrival-soundoff')
    fd.set('arrival_escalation_hours', '3')
    expect(await saveSettings({}, fd)).toEqual({ success: true })

    expect(writtenKeys().sort()).toEqual(keysOf('arrival-soundoff').sort())
    expect(writtenByKey().arrival_escalation_hours).toBe('3')
  })

  it('reads the current values (for the changed-keys audit) only for the submitted tab', async () => {
    await saveSettings({}, tabForm('arrival-soundoff'))
    expect([...(selectIn.mock.calls[0][1] as string[])].sort()).toEqual(keysOf('arrival-soundoff').sort())
  })

  it('audits only changed keys of the submitted tab', async () => {
    selectIn.mockResolvedValue({ data: [{ key: 'sms_api_key', value: 'old' }], error: null })
    const fd = tabForm('notifications')
    fd.set('sms_api_key', 'new')
    await saveSettings({}, fd)

    const meta = logAuditEvent.mock.calls[0][0].metadata as { changedKeys: string[] }
    expect(meta.changedKeys).toContain('sms_api_key')
    for (const other of OTHER_TABS('notifications')) {
      for (const key of keysOf(other)) expect(meta.changedKeys).not.toContain(key)
    }
  })

  it('still normalizes the boolean toggles of the submitted tab to true / false', async () => {
    const fd = tabForm('assignment-order')
    fd.set('ddo_autogen_enabled', 'on')
    fd.set('ddo_show_custodian_signature', 'true')
    // ddo_email_paused unchecked => absent
    await saveSettings({}, fd)

    const v = writtenByKey()
    expect(v.ddo_autogen_enabled).toBe('true')
    expect(v.ddo_show_custodian_signature).toBe('true')
    expect(v.ddo_email_paused).toBe('false')
    expect(v.ddo_auto_email_enabled).toBe('false')
    expect(v.ddo_show_admin_officer_signature).toBe('false')
  })

  it('saves the SMS / Viber toggles as true / false, the only values the senders read', async () => {
    // lib/sms/send.ts treats anything but 'true' as off: a ticked box used to save 'on'.
    const fd = tabForm('notifications')
    fd.set('sms_enabled', 'on')
    // viber_enabled unchecked => absent
    await saveSettings({}, fd)

    const v = writtenByKey()
    expect(v.sms_enabled).toBe('true')
    expect(v.viber_enabled).toBe('false')
  })

  it('does not turn the toggles of another tab to false', async () => {
    await saveSettings({}, tabForm('notifications'))
    expect(writtenKeys().some((k) => k.startsWith('ddo_'))).toBe(false)
  })

  it.each([
    ['a missing tab', undefined],
    ['an empty tab', ''],
    ['a tab that has no settings form', 'documents'],
    ['an unknown tab', 'nope'],
    ['an inherited property name', 'constructor'],
    ['__proto__', '__proto__'],
  ])('refuses %s with a plain error and writes nothing', async (_label, tab) => {
    const fd = new FormData()
    if (tab !== undefined) fd.set(SETTINGS_TAB_FIELD, tab)
    fd.set('sms_api_key', 'x')

    const res = await saveSettings({}, fd)

    expect(res.success).toBeUndefined()
    expect(res.error).toMatch(/which settings tab/i)
    expect(selectIn).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('security licence notice contact (notifications tab)', () => {
  const save = async (name: string, phone: string) => {
    const fd = tabForm('notifications')
    fd.set('doc201_training_officer_name', name)
    fd.set('doc201_training_officer_phone', phone)
    return saveSettings({}, fd)
  }

  it('is owned by the notifications tab and saved as typed (trimmed); empty is allowed (falls back to the Guard Guide contact)', async () => {
    expect(SETTINGS_TAB_KEYS.notifications).toContain('doc201_training_officer_name')
    expect(SETTINGS_TAB_KEYS.notifications).toContain('doc201_training_officer_phone')
    // pii-ok: synthetic number for the settings validation test
    expect(await save('  Ana Reyes ', ' 0917 000 0000 ')).toEqual({ success: true })
    expect(writtenByKey().doc201_training_officer_name).toBe('Ana Reyes')
    // pii-ok: synthetic number for the settings validation test
    expect(writtenByKey().doc201_training_officer_phone).toBe('0917 000 0000')
    upsert.mockClear()
    expect(await save('', '')).toEqual({ success: true })
    expect(writtenByKey().doc201_training_officer_phone).toBe('')
  })

  it('refuses a phone with letters or over 20 characters, and a name over 80, with a fixed message and no write', async () => {
    const phoneMsg = 'The training officer phone may only hold digits, spaces and + (20 characters at most).'
    expect(await save('Ana', 'call me')).toEqual({ error: phoneMsg })
    expect(await save('Ana', '1'.repeat(21))).toEqual({ error: phoneMsg })
    expect(await save('x'.repeat(81), '')).toEqual({ error: 'The training officer name must be 80 characters or fewer.' })
    expect(upsert).not.toHaveBeenCalled()
  })
})

describe('SETTINGS_TAB_KEYS', () => {
  it('puts every known key in exactly one tab, so a newly added key cannot be forgotten', () => {
    const counts = new Map<string, number>()
    for (const tab of Object.keys(SETTINGS_TAB_KEYS) as SettingsFormTab[]) {
      for (const key of SETTINGS_TAB_KEYS[tab]) counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    expect(KNOWN_KEYS.length).toBeGreaterThan(0)
    for (const key of KNOWN_KEYS) expect(counts.get(key), key).toBe(1)
    expect([...counts.keys()].sort()).toEqual([...KNOWN_KEYS].sort())
  })

  it('never lists a signature image key', () => {
    for (const key of Object.keys(SIGNATURE_SETTING_SLOTS)) expect(KNOWN_KEYS).not.toContain(key)
  })
})

describe("saveSaPayrollSettings: payroll period auto-close grace days", () => {
  const graceForm = (v?: string) => {
    const fd = new FormData()
    if (v !== undefined) fd.set("payroll_period_auto_close_grace_days", v)
    return fd
  }
  // Every row this save wrote, whether it went in as an insert or as a conditional update.
  const saRows = () => [
    ...insertRes.mock.calls.map(([row]) => row as { key: string; value: string }),
    ...updateRes.mock.calls.map(([row, eqs]) => ({
      ...(row as { value: string }),
      key: (eqs as [string, unknown][]).find((e) => e[0] === "key")![1] as string,
    })),
  ]
  const graceRow = () => saRows().find((r) => r.key === "payroll_period_auto_close_grace_days")

  it("allow: an admin with settings edit saves a whole-day value and the change is audited as a settings update", async () => {
    expect(await saveSaPayrollSettings({}, graceForm("12"))).toEqual({ success: true })
    expect(graceRow()?.value).toBe("12")
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "settings.updated", resourceType: "app_settings",
      metadata: expect.objectContaining({ changedKeys: expect.arrayContaining(["payroll_period_auto_close_grace_days"]) }),
    }))
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/admin/settings")
  })

  it("blank, out-of-range or non-whole input saves the documented default (5), never a value the cron would reject", async () => {
    for (const bad of [undefined, "", "61", "-1", "2.5", "abc"]) {
      insertRes.mockClear()
      await saveSaPayrollSettings({}, graceForm(bad))
      expect(graceRow()?.value).toBe("5")
    }
    insertRes.mockClear()
    await saveSaPayrollSettings({}, graceForm("0"))
    expect(graceRow()?.value).toBe("0")
  })

  // Stored rows exactly as a previous save wrote them, so a re-save of the same form is "no change".
  const storedAfterSaving = async (grace: string) => {
    await saveSaPayrollSettings({}, graceForm(grace))
    const rows = saRows().map(({ key, value }) => ({ key, value }))
    insertRes.mockClear()
    updateRes.mockClear()
    logAuditEvent.mockClear()
    revalidatePath.mockClear()
    return rows
  }
  const GRACE = "payroll_period_auto_close_grace_days"

  it("audits the old and new value of only the key that changed (30 -> 0 grace days)", async () => {
    const stored = (await storedAfterSaving("30"))
    selectIn.mockResolvedValue({ data: stored, error: null })
    await saveSaPayrollSettings({}, graceForm("0"))
    // Only the changed row is written, and only if it still holds the value we read (compare-and-swap).
    expect(saRows().map((r) => r.key)).toEqual([GRACE])
    expect(insertRes).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(updateRes.mock.calls[0][1]).toEqual([["key", GRACE], ["value", "30"]])
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0].metadata).toEqual({
      changedKeys: [GRACE],
      changes: { [GRACE]: { old: "30", new: "0" } },
    })
  })

  it("writes no audit entry when the save changes nothing", async () => {
    const stored = await storedAfterSaving("30")
    selectIn.mockResolvedValue({ data: stored, error: null })
    expect(await saveSaPayrollSettings({}, graceForm("30"))).toEqual({ success: true })
    expect(upsert).not.toHaveBeenCalled()
    expect(insertRes).not.toHaveBeenCalled()
    expect(updateRes).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/admin/settings")
  })

  it("a concurrent change to the same key is reported and not audited with a stale old value (30 read, 10 stored by another admin, 0 saved)", async () => {
    const stored = await storedAfterSaving("30")
    selectIn.mockResolvedValue({ data: stored, error: null })
    // The conditional update (where value = '30') matches nothing: the other admin already stored 10.
    updateRes.mockResolvedValue({ data: [], error: null })
    const res = await saveSaPayrollSettings({}, graceForm("0"))
    expect(res.success).toBeUndefined()
    expect(res.error).toBe(
      `Another admin changed ${GRACE} at the same time. Reload the page to see the current values, then try again.`,
    )
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it("when a later key conflicts, the error says which keys were already saved and the audit lists only those", async () => {
    const stored = await storedAfterSaving("30")
    // A second changed key: its stored value differs from what this form saves (the default).
    const first = stored[0].key
    selectIn.mockResolvedValue({
      data: stored.map((r) => (r.key === first ? { ...r, value: "999" } : r)),
      error: null,
    })
    // The first key's conditional update succeeds; the grace-days one matches nothing (changed by another admin).
    updateRes.mockImplementation(async (_row: unknown, eqs: [string, unknown][]) => ({
      data: eqs.find((e) => e[0] === "key")![1] === GRACE ? [] : [{ key: first }], error: null,
    }))
    const res = await saveSaPayrollSettings({}, graceForm("0"))
    expect(res.error).toBe(
      `Another admin changed ${GRACE} at the same time. Reload the page to see the current values, then try again. Saved: ${first}.`,
    )
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect((logAuditEvent.mock.calls[0][0].metadata as { changedKeys: string[] }).changedKeys).toEqual([first])
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/admin/settings")
  })

  it("a key with no stored row is inserted and audited with old null", async () => {
    const stored = (await storedAfterSaving("30")).filter((r) => r.key !== GRACE)
    selectIn.mockResolvedValue({ data: stored, error: null })
    expect(await saveSaPayrollSettings({}, graceForm("12"))).toEqual({ success: true })
    expect(saRows().map((r) => r.key)).toEqual([GRACE])
    expect(updateRes).not.toHaveBeenCalled()
    expect(logAuditEvent.mock.calls[0][0].metadata).toEqual({
      changedKeys: [GRACE],
      changes: { [GRACE]: { old: null, new: "12" } },
    })
  })

  it("when the stored values cannot be read, audits all six keys with old null and old_unknown", async () => {
    selectIn.mockResolvedValue({ data: null, error: { message: "boom" } })
    await saveSaPayrollSettings({}, graceForm("12"))
    const meta = logAuditEvent.mock.calls[0][0].metadata as {
      changedKeys: string[]; changes: Record<string, { old: unknown; new: string }>; old_unknown?: boolean
    }
    expect(meta.changedKeys).toHaveLength(6)
    expect(writtenRows()).toHaveLength(6)
    expect(upsert.mock.calls[0][1]).toEqual({ onConflict: "key" })
    expect(meta.old_unknown).toBe(true)
    for (const key of meta.changedKeys) expect(meta.changes[key].old).toBeNull()
    expect(meta.changes[GRACE].new).toBe("12")
  })

  it("deny: without settings edit nothing is written and no audit entry is made", async () => {
    requireSettingsEditAction.mockResolvedValue({ ok: false, error: "Not allowed" })
    expect(await saveSaPayrollSettings({}, graceForm("12"))).toEqual({ error: "Not allowed" })
    expect(upsert).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
