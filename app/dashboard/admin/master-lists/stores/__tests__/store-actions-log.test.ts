import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
  read: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      insert: h.insert,
      select: () => ({ eq: () => ({ maybeSingle: h.read }) }),
      // h.update gets the written values and every .eq filter the update carried.
      update: (values: unknown) => {
        const filters: Record<string, unknown> = {}
        const chain = {
          eq: (column: string, value: unknown) => { filters[column] = value; return chain },
          select: () => h.update(values, filters),
        }
        return chain
      },
    }),
  }),
}))

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createStore, updateStore } from '../actions'

const ROW_EMAIL = 'ops.contact+synthetic@example.test'
const failure = {
  code: '22P02',
  // Postgres quotes a rejected value in the message too (R1-B1), so the message must not be logged either.
  message: `invalid input value for enum store_status: "${ROW_EMAIL}"`,
  details: `Key (name)=(Synthetic Store) already exists. recipients: ${ROW_EMAIL}`,
  hint: `remarks: private note`,
}

function form(): FormData {
  const fd = new FormData()
  fd.set('name', 'Synthetic Store'); fd.set('area', 'North'); fd.set('status', 'active')
  fd.set('remarks', 'private note'); fd.set('client_email_recipients', ROW_EMAIL)
  return fd
}

beforeEach(() => {
  vi.mocked(redirect).mockClear()
  vi.mocked(revalidatePath).mockClear()
  h.insert.mockReset().mockResolvedValue({ error: failure })
  h.update.mockReset().mockResolvedValue({ error: failure })
  h.read.mockReset().mockResolvedValue({ data: { id: 's1', updated_at: '2027-01-01T00:00:00+00:00' }, error: null })
})

// The failure caught: the whole Postgres error was logged, and its `details` carries the failing row (contact emails,
// remarks), which then sat in server logs.
describe('createStore / updateStore failure logging', () => {
  it.each([
    ['createStore', () => createStore({}, form())],
    // A caller-supplied id that is not a uuid (here an email) must not be copied into the log either (R2-B1).
    ['updateStore', () => updateStore(ROW_EMAIL, {}, form())],
  ])('%s logs the code, never the row in details/hint, and still shows the fixed sentence', async (_n, run) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await run()
    const logged = JSON.stringify(spy.mock.calls)
    expect(logged).toContain('22P02')
    expect(logged).not.toContain(ROW_EMAIL)
    expect(logged).not.toContain('private note')
    expect(r.error).toMatch(/^Could not (create|save) the store/)
    spy.mockRestore()
  })
})

describe('updateStore: a save that changed nothing', () => {
  // RLS or a removed store makes the update match no row with no error: the editor was sent to the list as if it saved.
  it('zero rows updated is a sentence and no redirect', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.update.mockResolvedValue({ data: [], error: null })
    expect(await updateStore('s1', {}, form())).toEqual({ error: "This store was not found or you can't change it. Nothing was saved." })
    expect(redirect).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a row updated redirects to the list', async () => {
    h.update.mockResolvedValue({ data: [{ id: 's1' }], error: null })
    await updateStore('s1', {}, form())
    expect(redirect).toHaveBeenCalledWith('/dashboard/admin/master-lists/stores')
  })

  // Back after Save replayed the pre-save form, so the next save posted old values. redirect throws, so order matters.
  it('a row updated revalidates the edit page before it redirects', async () => {
    h.update.mockResolvedValue({ data: [{ id: 's1' }], error: null })
    await updateStore('s1', {}, form())
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/master-lists/stores/s1')
    expect(vi.mocked(revalidatePath).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(redirect).mock.invocationCallOrder[0])
  })
})

// A missing field threw (the page's error screen instead of a sentence), and a negative or fractional guard count was written as sent.
describe('createStore / updateStore refuse bad fields without writing', () => {
  const without = (key: string) => { const f = form(); f.delete(key); return f }
  const withValue = (key: string, value: string) => { const f = form(); f.set(key, value); return f }
  it.each([
    ['a missing name', without('name'), 'Enter the store name.'],
    ['a blank area', withValue('area', '  '), 'Enter the area.'],
    ['a missing status', without('status'), 'Status must be Active or Inactive.'],
    ['an unknown status', withValue('status', 'closed'), 'Status must be Active or Inactive.'],
    ['a negative count', withValue('ds_count', '-1'), 'Day shift guards must be a whole number, 0 or more.'],
    ['a fractional count', withValue('augment_count', '1.5'), 'Augmentation guards must be a whole number, 0 or more.'],
    ['a schedule box that is not a number', withValue('auth_ns_wed', 'two'), 'Auth NS, Wednesday must be a whole number, 0 or more.'],
  ])('%s', async (_n, fd, message) => {
    expect(await createStore({}, fd)).toEqual({ error: message })
    expect(await updateStore('s1', {}, fd)).toEqual({ error: message })
    expect(h.insert).not.toHaveBeenCalled()
    expect(h.update).not.toHaveBeenCalled()
  })

  it('a form without remarks or counts still saves (they are optional)', async () => {
    h.insert.mockResolvedValue({ error: null })
    await createStore({}, without('remarks'))
    expect(h.insert).toHaveBeenCalledWith(expect.objectContaining({ remarks: null, ds_count: 0, auth_ds_mon: 0 }))
  })
})

// Two people had Edit store open: the later save wrote every field of its form and silently replaced the earlier change.
describe('updateStore: someone else saved while the form was open', () => {
  const opened = {
    id: 's1', name: 'Synthetic Store', area: 'North', client_id: null, store_type_id: null, detachment_id: 'd1', batch_id: null,
    ds_count: 1, ns_count: 1, augment_count: 0,
    auth_ds_mon: 8, auth_ds_tue: 8, auth_ds_wed: 8, auth_ds_thu: 8, auth_ds_fri: 8, auth_ds_sat: 8, auth_ds_sun: 8,
    auth_ns_mon: 8, auth_ns_tue: 8, auth_ns_wed: 8, auth_ns_thu: 8, auth_ns_fri: 8, auth_ns_sat: 8, auth_ns_sun: 8,
    status: 'active', client_email_recipients: [ROW_EMAIL], remarks: null, created_at: '2026-01-01T00:00:00+00:00', updated_at: '2027-01-01T00:00:00+00:00',
  }
  const LATER = '2027-01-01T00:05:00+00:00'
  let stored: Record<string, unknown>

  // What the edit form posts: the boxes as they were opened, the changes typed over them, and the opened values themselves.
  function posted(changes: Record<string, string> = {}, at: Record<string, unknown> = opened): FormData {
    const fd = new FormData()
    for (const [key, value] of Object.entries(at)) fd.set(key, Array.isArray(value) ? value.join(', ') : String(value ?? ''))
    for (const [key, value] of Object.entries(changes)) fd.set(key, value)
    fd.set('opened', JSON.stringify(at))
    return fd
  }

  beforeEach(() => {
    stored = { ...opened }
    h.read.mockImplementation(async () => ({ data: { ...stored }, error: null }))
    h.update.mockImplementation(async (values: Record<string, unknown>, filters: Record<string, unknown>) => {
      if ('updated_at' in filters && filters.updated_at !== stored.updated_at) return { data: [], error: null }
      stored = { ...stored, ...values }
      return { data: [{ id: 's1' }], error: null }
    })
  })

  it('writes nothing over a field someone else changed, and names it by its form label', async () => {
    stored = { ...stored, area: 'South', ds_count: 3, updated_at: LATER }
    const result = await updateStore('s1', {}, posted({ remarks: 'mine' }))
    expect(result.error).toBe('Someone changed this store after you opened it: Area, Day shift guards. Nothing was saved, and what you typed is still here. Open the store in a new tab to see the new values.')
    expect(h.update).not.toHaveBeenCalled()
    expect(redirect).not.toHaveBeenCalled()
  })

  it('saves when the other change is the value being submitted, or is in a column the form does not have', async () => {
    stored = { ...stored, area: 'South', created_at: LATER, updated_at: LATER }
    await updateStore('s1', {}, posted({ area: 'South', remarks: 'mine' }))
    expect(stored).toMatchObject({ area: 'South', remarks: 'mine' })
    expect(redirect).toHaveBeenCalled()
  })

  it('does not write when the field changes between the read and the write', async () => {
    h.read.mockImplementationOnce(async () => {
      const seen = { ...stored }
      stored = { ...stored, area: 'South', updated_at: LATER }
      return { data: seen, error: null }
    })
    const result = await updateStore('s1', {}, posted({ remarks: 'mine' }))
    expect(result.error).toMatch(/^Someone changed this store after you opened it: Area\./)
    expect(stored).toMatchObject({ area: 'South', remarks: null })
    expect(redirect).not.toHaveBeenCalled()
  })

  // A broken or partial `opened` could not show the other change (a missing count read as 0), so a stale form silently
  // put 5 guards back over someone else's 0.
  const five = { ...opened, ds_count: 5 }
  it.each([
    ['not JSON', '{'],
    ['empty', ''],
    ['null', 'null'],
    ['a list', '[]'],
    ['an empty object', '{}'],
    ['a row without ds_count', JSON.stringify({ ...five, ds_count: undefined })],
    ['a count as text', JSON.stringify({ ...five, ds_count: '5' })],
    ['recipients as text', JSON.stringify({ ...five, client_email_recipients: ROW_EMAIL })],
  ])('refuses a save whose opened values cannot be read (%s)', async (_n, broken) => {
    stored = { ...stored, ds_count: 0, updated_at: LATER }
    const fd = posted({}, five)
    fd.set('opened', broken)
    const result = await updateStore('s1', {}, fd)
    expect(result.error).toBe("This page could not check for other people's changes. Nothing was saved. Open the store again and retry.")
    expect(h.update).not.toHaveBeenCalled()
    expect(redirect).not.toHaveBeenCalled()
  })

  // Before the migration there is no row version: a write filtered on the id alone silently undid a save made in between.
  it('refuses to save a row that has no updated_at yet', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const before: Record<string, unknown> = { ...opened }
    delete before.updated_at
    stored = { ...before }
    const result = await updateStore('s1', {}, posted({ remarks: 'mine' }, before))
    expect(result.error).toBe("Stores can't be edited for a few minutes while the app is being updated. Nothing was saved, and what you typed is still here. Please try again shortly.")
    expect(h.update).not.toHaveBeenCalled()
    expect(redirect).not.toHaveBeenCalled()
  })
})
