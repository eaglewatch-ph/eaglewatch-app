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
    from: () => ({ insert: h.insert, update: () => ({ eq: h.update }) }),
  }),
}))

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
