/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import SwHandshakeResponder from '../SwHandshakeResponder'
import { HELLO, OFFLINE_PROTOCOL } from '@/lib/offline/protocol'
import { RESPONDER_INLINE_SCRIPT } from '@/lib/offline/responder-script'

// Page side of the SW version handshake (A8.3). The inline head script is the real responder
// (S2: a hello posted before the listener exists is lost); the component is a client fallback.

type Listener = (e: { data: unknown; ports: unknown[] }) => void
let listeners: Listener[]
let startMessages: ReturnType<typeof vi.fn>
beforeEach(() => {
  listeners = []
  startMessages = vi.fn()
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      startMessages,
      addEventListener: (_t: string, fn: Listener) => listeners.push(fn),
      removeEventListener: (_t: string, fn: Listener) => {
        listeners = listeners.filter((l) => l !== fn)
      },
    },
  })
})
afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

const hello = (data: unknown, ports: unknown[]) => listeners.forEach((l) => l({ data, ports }))

describe('SwHandshakeResponder (client fallback)', () => {
  it('replies {protocol:1} on the transferred port to a hello', () => {
    render(<SwHandshakeResponder />)
    const port = { postMessage: vi.fn() }
    hello({ type: HELLO }, [port])
    expect(port.postMessage).toHaveBeenCalledWith({ protocol: OFFLINE_PROTOCOL })
    expect(OFFLINE_PROTOCOL).toBe(1)
  })

  it('ignores other messages and hellos with no port', () => {
    render(<SwHandshakeResponder />)
    const port = { postMessage: vi.fn() }
    hello({ type: 'something-else' }, [port])
    hello({ type: HELLO }, [])
    hello(null, [port])
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it('removes its listener on unmount', () => {
    const { unmount } = render(<SwHandshakeResponder />)
    expect(listeners).toHaveLength(1)
    unmount()
    expect(listeners).toHaveLength(0)
  })

  it('does not throw without a service worker container', () => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    expect(() => render(<SwHandshakeResponder />)).not.toThrow()
  })

  it('starts the message queue after adding its listener, so a hello is not held until DOMContentLoaded (R5-F2)', () => {
    const order: string[] = []
    const sw = navigator.serviceWorker as unknown as { addEventListener: (...a: unknown[]) => void; startMessages: () => void }
    const add = sw.addEventListener
    sw.addEventListener = (...a) => { order.push('listen'); add(...a) }
    sw.startMessages = () => order.push('start')
    render(<SwHandshakeResponder />)
    expect(order).toEqual(['listen', 'start'])
  })

  it('tolerates a container without startMessages', () => {
    Reflect.deleteProperty(navigator.serviceWorker, 'startMessages')
    expect(() => render(<SwHandshakeResponder />)).not.toThrow()
    expect(listeners).toHaveLength(1)
  })
})

describe('inline head responder script', () => {
  it('registers a message listener that replies {protocol:1} on the port', () => {
    new Function(RESPONDER_INLINE_SCRIPT)()
    expect(listeners).toHaveLength(1)
    const port = { postMessage: vi.fn() }
    hello({ type: HELLO }, [port])
    expect(port.postMessage).toHaveBeenCalledWith({ protocol: OFFLINE_PROTOCOL })
  })

  it('calls startMessages() after adding its listener, and tolerates a container without it (R5-F2)', () => {
    new Function(RESPONDER_INLINE_SCRIPT)()
    expect(startMessages).toHaveBeenCalledTimes(1)
    expect(listeners).toHaveLength(1)
    Reflect.deleteProperty(navigator.serviceWorker, 'startMessages')
    expect(() => new Function(RESPONDER_INLINE_SCRIPT)()).not.toThrow()
    expect(listeners).toHaveLength(2)
  })

  it('ignores non-hello messages and never throws without a service worker', () => {
    new Function(RESPONDER_INLINE_SCRIPT)()
    const port = { postMessage: vi.fn() }
    hello({ type: 'x' }, [port])
    expect(port.postMessage).not.toHaveBeenCalled()
    Reflect.deleteProperty(navigator, 'serviceWorker')
    expect(() => new Function(RESPONDER_INLINE_SCRIPT)()).not.toThrow()
  })
})

describe('root layout', () => {
  it('the responder is in the server HTML head, not only in a client effect', async () => {
    vi.resetModules()
    vi.doMock('next/font/google', () => ({
      Geist: () => ({ variable: 'f1' }),
      Geist_Mono: () => ({ variable: 'f2' }),
    }))
    for (const m of [
      '@vercel/speed-insights/next',
      '@vercel/analytics/next',
      '@/components/ProgressBar',
      '@/components/ChunkErrorReloader',
      '@/components/StaleDeployNotice',
      '@/components/pwa/InstallPrompt',
      '@/components/RootWidgetBoundary',
      '@/components/pwa/RegisterServiceWorker',
      '@/components/pwa/SwHandshakeResponder',
    ]) {
      vi.doMock(m, () => ({
        default: () => null,
        RootWidgetBoundary: () => null,
        SpeedInsights: () => null,
        Analytics: () => null,
      }))
    }
    vi.doMock('@/lib/build-marker', () => ({ buildMarker: () => 'x' }))
    vi.doMock('../../../app/globals.css', () => ({}))
    const { default: RootLayout } = await import('../../../app/layout')
    const html = renderToStaticMarkup(RootLayout({ children: null }))
    const head = html.slice(html.indexOf('<head'), html.indexOf('</head>'))
    expect(head).toContain('<script')
    expect(head).toContain(RESPONDER_INLINE_SCRIPT)
    // and it is not inside the body
    expect(html.slice(html.indexOf('<body'))).not.toContain('ew-hello')
  })
})
