// `?file=<key>` on Movements & Requests opens the matching QuickFile form once, then drops ONLY that param (shallow).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { QuickFileContext } from '@/components/quick-file/use-quick-file'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import Toolbar from '../Toolbar'

const PATH = '/dashboard/supervisors-portal/movements-requests'
const replace = vi.fn()
const push = vi.fn()

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => PATH,
  useRouter: () => ({ replace, push }),
}))

const DETS = [{ id: 'd1', name: 'Test Site' }]

function renderToolbar(search: string, viewerIsAdmin = false, canFileMovements = true) {
  window.history.replaceState(null, '', search ? `${PATH}?${search}` : PATH)
  const open = vi.fn()
  const view = render(
    <QuickFileContext.Provider value={{ open }}>
      <Toolbar viewerIsAdmin={viewerIsAdmin} canFileMovements={canFileMovements} scopeIds={['d1']} detachments={DETS} />
    </QuickFileContext.Provider>,
  )
  return { open, ...view }
}

beforeEach(() => {
  __resetUrlParamsOptimistic()
  replace.mockClear()
  push.mockClear()
})
afterEach(() => cleanup())

describe('Movements & Requests toolbar: ?file= deep link', () => {
  it('opens the VL request form once, with the same scope as the New Guard Request button', () => {
    const { open, rerender } = renderToolbar('file=vacation_leave&det=d1')
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith({
      kind: 'request',
      lockKind: false,
      audience: 'supervisor',
      scope: { mode: 'scoped', detachmentIds: ['d1'] },
      detachments: DETS,
      prefillRequestType: 'vacation_leave',
    })
    // a re-render does not reopen it
    rerender(
      <QuickFileContext.Provider value={{ open }}>
        <Toolbar viewerIsAdmin={false} scopeIds={['d1']} detachments={DETS} />
      </QuickFileContext.Provider>,
    )
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens the day-off swap request form', () => {
    const { open } = renderToolbar('file=swap_day_off')
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', prefillRequestType: 'swap_day_off', audience: 'supervisor' })
  })

  it('opens a movement form with its prefill type', () => {
    const { open } = renderToolbar('file=on_sick_leave')
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', prefillType: 'on_sick_leave', audience: 'supervisor' })
  })

  it('uses the admin audience and scope for an admin viewer', () => {
    const { open } = renderToolbar('file=request_back_to_duty', true)
    expect(open.mock.calls[0][0]).toMatchObject({
      kind: 'movement',
      prefillType: 'request_back_to_duty',
      audience: 'admin',
      scope: { mode: 'admin' },
    })
  })

  it('removes only the file param, shallowly, keeping the scope params', () => {
    renderToolbar('det=d1&file=vacation_leave&view=officer')
    const sp = new URLSearchParams(window.location.search)
    expect(sp.has('file')).toBe(false)
    expect(sp.get('det')).toBe('d1')
    expect(sp.get('view')).toBe('officer')
    expect(replace).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('does nothing for an unknown key (and still tidies the param)', () => {
    const { open } = renderToolbar('file=resigned&det=d1')
    expect(open).not.toHaveBeenCalled()
    expect(new URLSearchParams(window.location.search).has('file')).toBe(false)
  })

  it('opens no movement form for a viewer who cannot file movements, and still tidies the param', () => {
    const { open } = renderToolbar('file=request_back_to_duty', true, false)
    expect(open).not.toHaveBeenCalled()
    expect(new URLSearchParams(window.location.search).has('file')).toBe(false)
  })

  it('pins a linked request form to requests for a viewer who cannot file movements', () => {
    const { open } = renderToolbar('file=swap_day_off', true, false)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true, prefillRequestType: 'swap_day_off' })
  })

  it('does nothing without the param', () => {
    const { open } = renderToolbar('det=d1')
    expect(open).not.toHaveBeenCalled()
    expect(window.location.search).toBe('?det=d1')
  })
})
