'use client'

import { useEffect } from 'react'
import { HELLO, OFFLINE_PROTOCOL } from '@/lib/offline/protocol'

/**
 * Client-side FALLBACK for the SW version handshake (A8.3). The real responder is the inline
 * script in the root layout's <head> (`RESPONDER_INLINE_SCRIPT`): it is registered before
 * hydration, so a hello posted early is not lost. This effect only covers a page whose inline
 * script did not run. Replying twice is harmless: the SW reads the first reply per port.
 */
export default function SwHandshakeResponder() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return
    const sw = navigator.serviceWorker
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null
      const port = event.ports?.[0]
      if (data?.type !== HELLO || !port) return
      try {
        port.postMessage({ protocol: OFFLINE_PROTOCOL })
      } catch {
        /* the SW stops waiting after its timeout */
      }
    }
    sw.addEventListener('message', onMessage)
    // Without this a hello is held in the client message queue until DOMContentLoaded.
    sw.startMessages?.()
    return () => sw.removeEventListener('message', onMessage)
  }, [])
  return null
}
