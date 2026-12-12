// lib/offline/responder-script.ts
// The page side of the SW version handshake, as the text of a tiny inline <script> for the root
// layout's <head>. It must run before hydration: a hello the SW posts before the page's listener
// exists is lost (spike S2). The app sends no Content-Security-Policy, so an inline script needs
// no nonce. `components/pwa/SwHandshakeResponder.tsx` is only a client-side fallback.
// ZERO runtime dependencies beyond ./protocol; no cookie, URL or storage access.

import { HELLO, OFFLINE_PROTOCOL } from './protocol'

export const RESPONDER_INLINE_SCRIPT =
  '(function(){try{var sw=navigator.serviceWorker;if(!sw)return;' +
  "sw.addEventListener('message',function(e){try{var d=e.data;" +
  `if(d&&d.type==='${HELLO}'&&e.ports&&e.ports[0]){e.ports[0].postMessage({protocol:${OFFLINE_PROTOCOL}})}` +
  // Messages to a client are queued until DOMContentLoaded unless startMessages() is called: on a slow
  // load the hello would wait past the SW's timeout and the page be reloaded as "old".
  "}catch(_){}});if(sw.startMessages)sw.startMessages()}catch(_){}})();"
