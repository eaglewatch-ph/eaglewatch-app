// lib/offline/protocol.ts
// The SW <-> page version handshake's shared constants (A8.3). ZERO imports: the service worker
// bundles this file with esbuild (scripts/pwa/build-sw.mjs), which has no "@/" alias.

/** Bumped when a page and a service worker can no longer work together (cache shape, message shape). */
export const OFFLINE_PROTOCOL = 1

/** The message a newly activated SW posts to every window, with a MessageChannel port to reply on. */
export const HELLO = 'ew-hello'

/** How long the SW waits for a page's reply before treating it as an old page and reloading it.
 *  Spike S2 (e): a slow-hydrating NEW tab answered after 3 s; 2 s would have reloaded it. */
export const HANDSHAKE_TIMEOUT_MS = 5000
