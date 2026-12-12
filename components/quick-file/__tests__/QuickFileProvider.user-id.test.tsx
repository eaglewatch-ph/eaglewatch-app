// The userId the provider hands the modal is the ACCOUNT id: seeded from the cookie (localSessionUser, never the token's
// session_id claim) and confirmed by getUser(). Only a confirmed sign-out (AuthSessionMissingError) clears a known id; any
// other failure, including a plain 401/403 (bad_jwt on a stale access token), keeps it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AuthApiError, AuthSessionMissingError } from '@supabase/auth-js'
import type { QuickFileRequestInput } from '../types'

const mocks = vi.hoisted(() => ({
  local: { kind: 'unknown' } as { kind: 'user'; id: string } | { kind: 'signed-out' } | { kind: 'unknown' },
  getUser: vi.fn(),
}))

vi.mock('../QuickFileModal', () => ({
  default: ({ req, userId, signedOut }: { req: QuickFileRequestInput | null; userId?: string; signedOut?: boolean }) =>
    req ? <div role="dialog" aria-label="Mock quick file">id:{userId ?? 'nobody'} signedOut:{signedOut ? 'yes' : 'no'}</div> : null,
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getUser: mocks.getUser } }) }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => mocks.local }))
// A distinct session id: the provider must never read it.
vi.mock('@/lib/offline/session-cookie', () => ({ localSessionId: () => 'session-claim-id' }))

import QuickFileProvider from '../QuickFileProvider'
import { useQuickFile } from '../use-quick-file'

const request: QuickFileRequestInput = { kind: 'movement', audience: 'admin', scope: { mode: 'admin' } }
function Trigger() {
  const { open } = useQuickFile()
  return <button onClick={() => open(request)}>File now</button>
}
const dialog = () => screen.getByRole('dialog', { name: 'Mock quick file' })
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

beforeEach(() => {
  mocks.local = { kind: 'unknown' }
  mocks.getUser.mockReset()
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return document.body } })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

async function mountOpen() {
  render(<QuickFileProvider><Trigger /></QuickFileProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'File now' }))
  await screen.findByRole('dialog', { name: 'Mock quick file' })
}

describe('QuickFileProvider user id', () => {
  it('seeds from the cookie account id (not the session_id claim) while getUser() is still pending', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockReturnValue(new Promise(() => {})) // stuck auth lock
    await mountOpen()
    expect(dialog()).toHaveTextContent('id:account-id')
  })

  it('keeps a known id when getUser() fails with a network error, and re-confirms when back online', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: { name: 'AuthRetryableFetchError', status: 0 } })
    await mountOpen()
    await flush()
    expect(dialog()).toHaveTextContent('id:account-id')
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: 'account-id' } }, error: null })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await flush()
    expect(mocks.getUser).toHaveBeenCalledTimes(2)
    expect(dialog()).toHaveTextContent('id:account-id')
  })

  it('clears the id on a confirmed signed-out answer', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: new AuthSessionMissingError() })
    await mountOpen()
    await flush()
    expect(dialog()).toHaveTextContent('id:nobody')
  })

  it('keeps a known id on a plain 403 (bad_jwt) from the online re-check', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: 'account-id' } }, error: null })
    await mountOpen()
    await flush()
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthApiError('bad jwt', 403, 'bad_jwt') })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await flush()
    expect(mocks.getUser).toHaveBeenCalledTimes(2)
    expect(dialog()).toHaveTextContent('id:account-id')
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthApiError('nope', 401, 'no_authorization') })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await flush()
    expect(dialog()).toHaveTextContent('id:account-id')
  })

  it('tells the modal the user is signed out only after a confirmed sign-out, and clears the known id then', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: 'account-id' } }, error: null })
    await mountOpen()
    await flush()
    expect(dialog()).toHaveTextContent('signedOut:no')
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthSessionMissingError() })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await flush()
    expect(dialog()).toHaveTextContent('id:nobody')
    expect(dialog()).toHaveTextContent('signedOut:yes')
  })

  it('after a sign-out, re-confirms when the tab becomes visible again and lifts the signed-out state', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthSessionMissingError() })
    await mountOpen()
    await flush()
    expect(dialog()).toHaveTextContent('signedOut:yes')
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: 'account-id' } }, error: null })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(dialog()).toHaveTextContent('id:account-id')
    expect(dialog()).toHaveTextContent('signedOut:no')
  })

  it('after a sign-out, open() re-confirms too', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValueOnce({ data: { user: null }, error: new AuthSessionMissingError() })
    render(<QuickFileProvider><Trigger /></QuickFileProvider>)
    await flush()
    mocks.getUser.mockResolvedValueOnce({ data: { user: { id: 'account-id' } }, error: null })
    fireEvent.click(screen.getByRole('button', { name: 'File now' }))
    await screen.findByRole('dialog', { name: 'Mock quick file' })
    await flush()
    expect(mocks.getUser).toHaveBeenCalledTimes(2)
    expect(dialog()).toHaveTextContent('signedOut:no')
  })

  it('does not call getUser() on a tab return or open() while signed in (no extra traffic)', async () => {
    mocks.local = { kind: 'user', id: 'account-id' }
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'account-id' } }, error: null })
    await mountOpen()
    await flush()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(mocks.getUser).toHaveBeenCalledTimes(1)
  })

  it('adopts the id getUser() confirms when the cookie gave none', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'from-get-user' } }, error: null })
    await mountOpen()
    await flush()
    expect(dialog()).toHaveTextContent('id:from-get-user')
  })
})
