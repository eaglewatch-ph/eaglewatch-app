/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { ModKey } from '../ModKey'

function setNavigator(props: { platform?: string; userAgent?: string; userAgentData?: { platform: string } | undefined }) {
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(window.navigator, k, { value: v, configurable: true })
  }
}
afterEach(() => {
  cleanup()
  for (const k of ['platform', 'userAgent', 'userAgentData']) delete (window.navigator as unknown as Record<string, unknown>)[k]
  vi.restoreAllMocks()
})

describe('<ModKey />', () => {
  it('prints ⌘ on a Mac and Ctrl on Windows', () => {
    setNavigator({ platform: 'MacIntel' })
    expect(render(<ModKey />).container.textContent).toBe('⌘')
    cleanup()
    setNavigator({ platform: 'Win32' })
    expect(render(<ModKey />).container.textContent).toBe('Ctrl')
  })

  it('with `then` prints the whole chord', () => {
    setNavigator({ platform: 'Win32' })
    expect(render(<ModKey then="P" />).container.textContent).toBe('Ctrl+P')
  })

  it('renders Ctrl on the server, whatever the device is', () => {
    setNavigator({ platform: 'MacIntel' })
    expect(renderToString(<ModKey />)).toBe('Ctrl')
    expect(renderToString(<ModKey then="K" />)).toBe('Ctrl+K')
  })

  it.each([
    ['MacIntel', '⌘'],
    ['Win32', 'Ctrl'],
  ])('hydrating the server HTML on %s: no mismatch, first paint matches the server, then the right key', async (platform, expected) => {
    setNavigator({ platform })
    const serverHtml = renderToString(<ModKey />)
    const host = document.body.appendChild(document.createElement('div'))
    host.innerHTML = serverHtml
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onRecoverable = vi.fn()
    await act(async () => { hydrateRoot(host, <ModKey />, { onRecoverableError: onRecoverable }) })
    expect(onRecoverable).not.toHaveBeenCalled()
    expect(errors).not.toHaveBeenCalled()
    expect(host.textContent).toBe(expected)
    host.remove()
  })
})
