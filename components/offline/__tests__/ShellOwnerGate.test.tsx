/**
 * @vitest-environment jsdom
 */
// components/offline/__tests__/ShellOwnerGate.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { useEffect, useState } from 'react'
import type { LocalSession } from '@/lib/offline/local-session'

const session = vi.hoisted(() => ({ current: { kind: 'unknown' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import ShellOwnerGate from '../ShellOwnerGate'
import { CONFIRM_DELAY_MS } from '@/lib/offline/use-session-owner'
import { resetSignedOutLatchForTests, sendNotice } from '@/lib/offline/notices'

const REFUSAL =
  'This saved form belongs to another account, or this phone could not confirm who is signed in. Connect to the internet and open it again.'
const A: LocalSession = { kind: 'user', id: 'u-a' }
const B: LocalSession = { kind: 'user', id: 'u-b' }

const probe = { mounts: 0, readDraft: vi.fn(), enqueue: vi.fn() }
function Probe() {
  const [text, setText] = useState('')
  useEffect(() => {
    probe.mounts += 1
    probe.readDraft() // what a real form does on mount
  }, [])
  return (
    <input data-testid="probe" aria-label="probe" value={text} onChange={(e) => setText(e.target.value)} />
  )
}

async function recheck() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
}
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  session.current = A
  probe.mounts = 0
  probe.readDraft.mockReset()
  probe.enqueue.mockReset()
})
afterEach(() => {
  cleanup()
  resetSignedOutLatchForTests()
  vi.useRealTimers()
})

describe('ShellOwnerGate', () => {
  it('AT1 baked A, cookie B on the INITIAL mount: form never mounted, zero readDraft, zero enqueue, even within the confirm delay', async () => {
    session.current = B
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    expect(screen.queryByTestId('probe')).toBeNull()
    await advance(CONFIRM_DELAY_MS - 1)
    expect(screen.queryByTestId('probe')).toBeNull()
    await advance(5_000)
    expect(probe.mounts).toBe(0)
    expect(probe.readDraft).not.toHaveBeenCalled()
    expect(probe.enqueue).not.toHaveBeenCalled()
    expect(screen.getByText(REFUSAL)).toBeTruthy()
  })

  it('AT2 baked A, corrupt (unknown) cookie: not mounted', () => {
    session.current = { kind: 'unknown' }
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    expect(probe.mounts).toBe(0)
    expect(screen.queryByTestId('probe')).toBeNull()
    expect(screen.getByText(REFUSAL)).toBeTruthy()
  })

  it('AT3 no cookie: closed', () => {
    session.current = { kind: 'signed-out' }
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    expect(probe.mounts).toBe(0)
    expect(screen.getByText(REFUSAL)).toBeTruthy()
  })

  it('F5 renderToString: no probe markup, no refusal text, carries data-shell-owner', () => {
    const html = renderToString(
      <ShellOwnerGate userId="a">
        <Probe />
      </ShellOwnerGate>,
    )
    expect(html).not.toContain('probe')
    expect(html).not.toContain('belongs to another account')
    expect(html).toContain('data-shell-owner="a"')
  })

  it('fresh load, same user: skeleton then form, never the refusal text', () => {
    const seen: string[] = []
    const observer = new MutationObserver(() => seen.push(document.body.textContent ?? ''))
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    const { container } = render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    observer.takeRecords()
    observer.disconnect()
    expect(seen.every((t) => !t.includes('belongs to another account'))).toBe(true)
    expect(screen.getByTestId('probe')).toBeTruthy()
    expect(container.textContent).not.toContain('belongs to another account')
    expect(probe.mounts).toBe(1)
  })

  it('open, then one unknown read then a matching read: covered (mounted, hidden, inert, refusal text) then restored, same instance', async () => {
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    fireEvent.change(screen.getByTestId('probe'), { target: { value: 'typed text' } })
    session.current = { kind: 'unknown' }
    await recheck()
    const input = screen.getByTestId('probe') as HTMLInputElement
    expect(input.value).toBe('typed text')
    const wrap = input.closest('[inert]') as HTMLElement
    expect(wrap).toBeTruthy()
    expect(wrap.hasAttribute('hidden')).toBe(true)
    expect(screen.getByText(REFUSAL)).toBeTruthy()
    session.current = A
    await recheck()
    const after = screen.getByTestId('probe') as HTMLInputElement
    expect(after).toBe(input)
    expect(after.value).toBe('typed text')
    expect(after.closest('[inert]')).toBeNull()
    expect(screen.queryByText(REFUSAL)).toBeNull()
    expect(probe.mounts).toBe(1)
  })

  it('open, then two non-matching reads: unmounted with the refusal text', async () => {
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    session.current = B
    await recheck()
    expect(screen.getByTestId('probe')).toBeTruthy()
    await advance(CONFIRM_DELAY_MS + 1)
    expect(screen.queryByTestId('probe')).toBeNull()
    expect(screen.getByText(REFUSAL)).toBeTruthy()
  })

  it('AT9 unsaved text survives deny/revision notices and ten unchanged re-checks (same instance)', async () => {
    render(
      <ShellOwnerGate userId="u-a">
        <Probe />
      </ShellOwnerGate>,
    )
    const input = screen.getByTestId('probe') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'half-typed' } })
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        sendNotice({ kind: 'deny', resource: 'identity', etag: `e${i}` })
        sendNotice({ kind: 'revision', resource: 'identity', n: i })
      })
      await recheck()
    }
    const after = screen.getByTestId('probe') as HTMLInputElement
    expect(after).toBe(input)
    expect(after.value).toBe('half-typed')
    expect(probe.mounts).toBe(1)
  })
})
