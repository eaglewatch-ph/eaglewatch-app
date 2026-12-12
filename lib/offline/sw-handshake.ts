// lib/offline/sw-handshake.ts
// The service worker's activate-time handshake, as a pure function over injected clients and
// dependencies so it can be unit-tested (the SW itself cannot be imported under vitest).
// Imports ONLY ./protocol: the SW bundles this file with esbuild (no "@/" alias).
//
// For every open window: post a hello with a MessageChannel port and wait for a
// `{ protocol: OFFLINE_PROTOCOL }` reply. A page that stays silent (or answers another protocol)
// is an old page running pre-v2 code against this worker: reload it. S2 findings honoured:
//   - `client.navigate()` settles only AFTER activation finishes, so it is never awaited here
//     (awaiting it inside activate's waitUntil deadlocks): it is fired and its rejection swallowed;
//   - log lines are constants: never a client URL or an error message (h14, Fable F16).

import { HANDSHAKE_TIMEOUT_MS, HELLO, OFFLINE_PROTOCOL } from './protocol'

export interface HandshakePort {
  onmessage: ((event: { data: unknown }) => void) | null
  close?: () => void
}

export interface HandshakeClient {
  url: string
  postMessage(message: unknown, transfer: unknown[]): void
  navigate(url: string): Promise<unknown> | null
}

/** The only things the handshake ever logs: constants, never a URL or an error message. */
export type HandshakeLog =
  | 'sw handshake: could not ask a client'
  | 'sw handshake: reload of an old page was refused'
  | 'sw handshake: reload of an old page threw'

export interface HandshakeDeps {
  /** A fresh MessageChannel: `port1` stays here, `port2` is transferred to the page. */
  createChannel(): { port1: HandshakePort; port2: unknown }
  /** Resolves after `ms` milliseconds. */
  wait(ms: number): Promise<void>
  log(message: HandshakeLog): void
}

async function answered(client: HandshakeClient, deps: HandshakeDeps): Promise<boolean> {
  try {
    const channel = deps.createChannel()
    const reply = new Promise<boolean>((resolve) => {
      channel.port1.onmessage = (event) => {
        const data = event.data as { protocol?: unknown } | null
        resolve(data?.protocol === OFFLINE_PROTOCOL)
      }
    })
    client.postMessage({ type: HELLO }, [channel.port2])
    const ok = await Promise.race([reply, deps.wait(HANDSHAKE_TIMEOUT_MS).then(() => false)])
    try {
      channel.port1.close?.()
    } catch {
      /* closing is best effort */
    }
    return ok
  } catch {
    deps.log('sw handshake: could not ask a client')
    return false
  }
}

export async function handshake(clients: readonly HandshakeClient[], deps: HandshakeDeps): Promise<void> {
  await Promise.all(
    clients.map(async (client) => {
      if (await answered(client, deps)) return
      // Fire and forget: awaiting navigate() inside waitUntil never settles (S2).
      try {
        const nav = client.navigate(client.url)
        if (nav && typeof nav.catch === 'function') {
          nav.catch(() => deps.log('sw handshake: reload of an old page was refused'))
        }
      } catch {
        deps.log('sw handshake: reload of an old page threw')
      }
    }),
  )
}
