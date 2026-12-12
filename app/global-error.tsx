'use client'

import { isSignedOutRejection, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { useChunkRecovery, retryAfterChunkError } from '@/lib/use-chunk-recovery'

// Inline styles throughout: global-error replaces the entire document, so the
// root layout — and with it Tailwind's stylesheet — is never rendered. The
// nested boundaries can use classes (ConnectionErrorCard); this one cannot.
const BODY: React.CSSProperties = {
  fontFamily: 'system-ui, sans-serif',
  padding: '2rem',
  maxWidth: 720,
  margin: '0 auto',
}
const HEADING: React.CSSProperties = {
  fontSize: '1.25rem',
  fontWeight: 600,
  marginBottom: '0.5rem',
}
// Both BUTTON and LINK carry a real inline `minHeight: 44` (see each use
// site's own tap-ok comment below) instead of a TAP_* class constant — this
// file IS the root layout replacement (see the note at the top of the file),
// so `./globals.css` (Tailwind) never ships to it. A TAP_ALWAYS className
// would compile and pass review but emit no CSS here.
const BUTTON: React.CSSProperties = {
  padding: '0.5rem 0.875rem',
  minHeight: 44,
  color: 'white',
  border: 'none',
  borderRadius: 8,
  fontSize: '0.875rem',
  cursor: 'pointer',
}
// LINK also sets display:inline-flex + alignItems:center (see each use
// site's tap-ok comment below) because an <a> is a non-replaced inline box
// and minHeight has no effect on it otherwise.
const LINK: React.CSSProperties = {
  padding: '0.5rem 0.875rem',
  minHeight: 44,
  display: 'inline-flex',
  alignItems: 'center',
  background: '#f3f4f6',
  color: '#111',
  border: '1px solid #e5e7eb',
  borderRadius: 8,
  fontSize: '0.875rem',
  textDecoration: 'none',
}
const ACTIONS: React.CSSProperties = { display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const mode = useChunkRecovery(error, '[GlobalError]')

  // A server action rejected because the session ended (the middleware's 401): not a crash, and not reported (the hook skips
  // it). Same note as every other boundary; this file has no stylesheet, so inline styles. /login does not read a return path.
  if (isSignedOutRejection(error)) {
    return (
      <html>
        <body style={BODY}>
          <h1 style={HEADING}>You&apos;re signed out</h1>
          <p style={{ color: '#555', marginBottom: '1rem' }} role="alert">{SIGNED_OUT_NOTE}</p>
          <div style={ACTIONS}>
            {/* tap-ok: inline minHeight:44 + inline-flex on LINK above, not a TAP_* class — this file has no Tailwind stylesheet */}
            <a href="/login" target="_blank" rel="noopener noreferrer" style={LINK}>
              Sign in
            </a>
            {/* tap-ok: inline minHeight:44 on BUTTON above, not a TAP_* class — this file has no Tailwind stylesheet */}
            <button onClick={() => reset()} style={{ ...BUTTON, background: '#2563eb' }}>
              Try again
            </button>
          </div>
        </body>
      </html>
    )
  }

  // Connectivity failure — the app couldn't finish downloading. Showing a red
  // stack trace here was the actual complaint (EWIAPP-C, 41 users): nothing is
  // broken, the phone just lost signal mid-fetch.
  if (mode !== 'surface') {
    const offline = mode === 'offline'
    return (
      <html>
        <body style={BODY}>
          <h1 style={HEADING}>{offline ? "You're offline" : "The page didn't finish loading"}</h1>
          <p style={{ color: '#555', marginBottom: '1rem' }}>
            {offline
              ? 'This page still needs part of the app downloaded. Reconnect and it will retry on its own — or tap Try again.'
              : "Part of the app didn't download, usually a weak signal rather than a fault. Try again in a moment."}
          </p>
          <div style={ACTIONS}>
            {/* tap-ok: inline minHeight:44 on BUTTON above, not a TAP_*
                class — this file has no Tailwind stylesheet, see the note
                above BUTTON/LINK */}
            <button onClick={retryAfterChunkError} style={{ ...BUTTON, background: '#d97706' }}>
              ↻ Try again
            </button>
            {/* tap-ok: inline minHeight:44 + inline-flex on LINK above, not
                a TAP_* class — this file has no Tailwind stylesheet */}
            <a href="/dashboard" style={LINK}>
              Go to dashboard
            </a>
          </div>
        </body>
      </html>
    )
  }

  return (
    <html>
      <body style={BODY}>
        <h1 style={HEADING}>Something went wrong</h1>
        <p style={{ color: '#555', marginBottom: '1rem' }}>
          The page hit an unexpected error. The details below help us fix it — please screenshot this and send it over.
        </p>
        <pre
          style={{
            background: '#fafafa',
            border: '1px solid #e5e5e5',
            borderRadius: 8,
            padding: '0.75rem 1rem',
            fontSize: '0.8rem',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: '#b91c1c',
            marginBottom: '1rem',
          }}
        >
          {error.message || 'Unknown error'}
          {error.digest ? `\n\ndigest: ${error.digest}` : ''}
        </pre>
        <div style={ACTIONS}>
          {/* tap-ok: inline minHeight:44 on BUTTON above, not a TAP_* class
              — this file has no Tailwind stylesheet, see the note above
              BUTTON/LINK */}
          <button onClick={() => reset()} style={{ ...BUTTON, background: '#2563eb' }}>
            Try again
          </button>
          {/* tap-ok: inline minHeight:44 + inline-flex on LINK above, not a
              TAP_* class — this file has no Tailwind stylesheet */}
          <a href="/dashboard" style={LINK}>
            Go to dashboard
          </a>
        </div>
      </body>
    </html>
  )
}
