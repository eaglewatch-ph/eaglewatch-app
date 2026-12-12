import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2034: a pure cookie-deletion write (auth-js _removeSession on a revoked session) inside a
// server action makes Next re-render the page into the action reply, whose auth gate redirects
// to /login and unmounts the form. createClient must skip that write for server actions only.

type SetAll = (c: { name: string; value: string; options?: Record<string, unknown> }[]) => void
let capturedSetAll: SetAll | undefined

vi.mock('@supabase/ssr', () => ({
  createServerClient: (_url: string, _key: string, cfg: { cookies: { setAll: SetAll } }) => {
    capturedSetAll = cfg.cookies.setAll
    return {}
  },
}))

const mockSet = vi.fn()
vi.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => [], set: (...a: unknown[]) => mockSet(...a) }),
  headers: async () => ({ has: (n: string) => hasHeader && n === 'next-action' }),
}))

let hasHeader = false
const { createClient } = await import('@/lib/supabase/server')

const DELETIONS = [
  { name: 'sb-127-auth-token', value: '', options: { path: '/', maxAge: 0 } },
  { name: 'sb-127-auth-token.0', value: '', options: { path: '/', maxAge: 0 } },
]

beforeEach(() => {
  mockSet.mockReset()
  capturedSetAll = undefined
  hasHeader = false
})

describe('createClient setAll in a server action', () => {
  it('writes nothing for a pure deletion set', async () => {
    hasHeader = true
    await createClient()
    capturedSetAll!(DELETIONS)
    expect(mockSet).not.toHaveBeenCalled()
  })

  it('treats an expired `expires` or a Max-Age 0 with a value as a deletion too', async () => {
    hasHeader = true
    await createClient()
    capturedSetAll!([
      { name: 'a', value: 'x', options: { expires: new Date(0) } },
      { name: 'b', value: 'x', options: { maxAge: 0 } },
    ])
    expect(mockSet).not.toHaveBeenCalled()
  })

  it('writes a mixed refresh set (new token + deleted surplus chunk) in full', async () => {
    hasHeader = true
    await createClient()
    const mixed = [
      { name: 'sb-127-auth-token', value: 'new-token', options: { path: '/', maxAge: 400 } },
      { name: 'sb-127-auth-token.1', value: '', options: { path: '/', maxAge: 0 } },
    ]
    capturedSetAll!(mixed)
    expect(mockSet).toHaveBeenCalledTimes(2)
    expect(mockSet).toHaveBeenNthCalledWith(1, 'sb-127-auth-token', 'new-token', mixed[0].options)
    expect(mockSet).toHaveBeenNthCalledWith(2, 'sb-127-auth-token.1', '', mixed[1].options)
  })

  it('writes deletions when allowSessionClear is set (deliberate sign-out)', async () => {
    hasHeader = true
    await createClient({ allowSessionClear: true })
    capturedSetAll!(DELETIONS)
    expect(mockSet).toHaveBeenCalledTimes(2)
  })
})

describe('createClient setAll outside a server action', () => {
  it('writes deletions as before when there is no next-action header', async () => {
    hasHeader = false
    await createClient()
    capturedSetAll!(DELETIONS)
    expect(mockSet).toHaveBeenCalledTimes(2)
    expect(mockSet).toHaveBeenCalledWith('sb-127-auth-token', '', DELETIONS[0].options)
  })

  it('swallows the Server Component context throw', async () => {
    hasHeader = false
    mockSet.mockImplementation(() => {
      throw new Error('Cookies can only be modified in a Server Action or Route Handler')
    })
    await createClient()
    expect(() => capturedSetAll!([{ name: 'a', value: 'x', options: {} }])).not.toThrow()
    expect(mockSet).toHaveBeenCalledTimes(1)
  })
})
