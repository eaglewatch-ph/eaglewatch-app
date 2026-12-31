import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ insert: h.insert, update: () => ({ eq: () => ({ select: h.update }) }) }),
  }),
}))

import { redirect } from 'next/navigation'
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
  h.insert.mockReset().mockResolvedValue({ error: failure })
  h.update.mockReset().mockResolvedValue({ error: failure })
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
  })

  it('a row updated redirects to the list', async () => {
    h.update.mockResolvedValue({ data: [{ id: 's1' }], error: null })
    await updateStore('s1', {}, form())
    expect(redirect).toHaveBeenCalledWith('/dashboard/admin/master-lists/stores')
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
