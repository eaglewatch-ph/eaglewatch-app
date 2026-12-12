// components/reports/dq-fix/__tests__/DqIdofSavedToast.test.tsx — Task 11 (R14).
// Mirrors components/admin/__tests__/IdofSavedNotice.test.tsx: vi.hoisted nav
// object over next/navigation, __resetUrlParamsOptimistic, and the real
// useUrlParams writing the shallow strip through window.history.
import { cleanup, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DqIdofSavedToast from '../DqIdofSavedToast'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: toastSuccess } }))

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  pathname: '/dashboard/reports/securityassistant/mcdonalds/store-shifts',
}))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => nav.searchParams,
  usePathname: () => nav.pathname,
}))

const NAMES = { 'det-1': 'McDo Ayala' }

function setUrl(query: string) {
  nav.searchParams = new URLSearchParams(query)
  window.history.pushState({}, '', query ? `${nav.pathname}?${query}` : nav.pathname)
}

beforeEach(() => {
  vi.resetAllMocks()
  __resetUrlParamsOptimistic()
  setUrl('')
})
afterEach(() => cleanup())

describe('DqIdofSavedToast', () => {
  it('toasts once with the store name and strips ?idofSaved without a navigation', () => {
    setUrl('idofSaved=det-1&sa=x')
    const replaceState = vi.spyOn(window.history, 'replaceState')
    const { container } = render(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    expect(toastSuccess).toHaveBeenCalledWith('Authorized Manhour saved for McDo Ayala — the list below is up to date.')
    expect(replaceState).toHaveBeenCalledTimes(1)
    expect(window.location.search).toBe('?sa=x')
    expect(refresh).not.toHaveBeenCalled()
    expect(container).toBeEmptyDOMElement()
  })

  it('falls back to "the store" for an id it has no name for', () => {
    setUrl('idofSaved=unknown')
    render(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).toHaveBeenCalledWith('Authorized Manhour saved for the store — the list below is up to date.')
  })

  // Object.hasOwn guard: a plain `storeNames[id] ?? 'the store'` would resolve these to inherited
  // Object.prototype members and toast "function Object()…" / "[object Object]".
  it.each(['constructor', '__proto__', 'toString'])('treats the prototype key %s as unknown, not as a store name', (key) => {
    setUrl(`idofSaved=${key}`)
    render(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    expect(toastSuccess).toHaveBeenCalledWith('Authorized Manhour saved for the store — the list below is up to date.')
  })

  it('does nothing without the param', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState')
    render(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(replaceState).not.toHaveBeenCalled()
  })

  it('toasts once under StrictMode double-invoked effects', () => {
    setUrl('idofSaved=det-1')
    render(<StrictMode><DqIdofSavedToast storeNames={NAMES} /></StrictMode>)
    expect(toastSuccess).toHaveBeenCalledTimes(1)
  })

  it('re-arms once the param leaves the URL, so a second save toasts again', () => {
    setUrl('idofSaved=det-1')
    const { rerender } = render(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    nav.searchParams = new URLSearchParams('')
    rerender(<DqIdofSavedToast storeNames={NAMES} />)
    setUrl('idofSaved=det-1')
    rerender(<DqIdofSavedToast storeNames={NAMES} />)
    expect(toastSuccess).toHaveBeenCalledTimes(2)
  })
})
