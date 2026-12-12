/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const posted: unknown[] = []
const listeners = new Set<(e: MessageEvent) => void>()
class FakeChannel {
  constructor(public name: string) {}
  postMessage(m: unknown) { posted.push([this.name, m]) }
  addEventListener(_t: string, l: (e: MessageEvent) => void) { listeners.add(l) }
  removeEventListener(_t: string, l: (e: MessageEvent) => void) { listeners.delete(l) }
}
beforeEach(() => { vi.resetModules(); posted.length = 0; listeners.clear(); vi.stubGlobal('BroadcastChannel', FakeChannel) })

describe('supervisor bell events', () => {
  it('emit fires same-tab subscribers once and posts to other tabs', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); const off = m.subscribeSupervisorBellChange(cb)
    m.emitSupervisorBellChange()
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith({ remote: false, navigating: false })
    expect(posted).toEqual([['ew-supervisor-notifications', { type: 'change', navigating: false }]])
    off()
  })
  it('a message from another tab fires the subscriber', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)
    for (const l of listeners) l(new MessageEvent('message', { data: 'change' }))
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith({ remote: true, navigating: false })   // bare 'change' string = pre-deploy tab
  })
  it('unsubscribe stops both paths', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)()
    m.emitSupervisorBellChange(); for (const l of listeners) l(new MessageEvent('message'))
    expect(cb).not.toHaveBeenCalled()
  })
  it('no BroadcastChannel → emit and subscribe still work in-tab, never throw', async () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)
    expect(() => m.emitSupervisorBellChange()).not.toThrow()
    expect(cb).toHaveBeenCalledTimes(1)
  })
  it('navigating:true reaches the same-tab subscriber AND is posted to other tabs', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)
    m.emitSupervisorBellChange({ navigating: true })
    expect(cb).toHaveBeenCalledWith({ remote: false, navigating: true })
    expect(posted).toEqual([['ew-supervisor-notifications', { type: 'change', navigating: true }]])
  })
  it('a remote message carries its navigating flag through to the subscriber', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)
    for (const l of listeners) l(new MessageEvent('message', { data: { type: 'change', navigating: true } }))
    expect(cb).toHaveBeenCalledWith({ remote: true, navigating: true })
  })
  it('a plain Event (no detail) and a malformed message both read as navigating:false', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb)
    window.dispatchEvent(new Event('ew:supervisor-notifications-change'))
    for (const l of listeners) l(new MessageEvent('message', { data: { navigating: 'yes' } }))
    expect(cb.mock.calls).toEqual([[{ remote: false, navigating: false }], [{ remote: true, navigating: false }]])
  })
  it('emit() with no argument still means navigating:false', async () => {
    const m = await import('../supervisor-bell-events')
    const cb = vi.fn(); m.subscribeSupervisorBellChange(cb); m.emitSupervisorBellChange()
    expect(cb).toHaveBeenCalledWith({ remote: false, navigating: false })
  })
})
