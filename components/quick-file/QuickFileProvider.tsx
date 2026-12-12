'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { QuickFileContext } from './use-quick-file'
import type { QuickFileRequestInput } from './types'
import { LazyDialog } from '@/components/ui/lazy-dialog'
import { localSessionUser } from '@/lib/offline/local-session'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'

// The modal tree (movement/request forms, form registry, ui/dialog + ui/sheet) is
// fetched the first time something calls open(), instead of riding in the First
// Load JS of every /dashboard route. Do NOT import QuickFileModal statically here
// — a test guards it. Module-level so the lazy component keeps a stable identity.
const loadModal = () => import('./QuickFileModal')

type ModalProps = { req: QuickFileRequestInput | null; userId?: string; signedOut?: boolean; onClose: () => void }

// auth-js maps the two real sign-out answers (no local session, server session_not_found) to AuthSessionMissingError. Any
// other failure, including a plain 401/403 (bad_jwt on an expired access token with a good refresh token, a slow device
// clock), is not proof of a sign-out.
function isSignedOutError(error: { name?: string }): boolean {
  return error.name === 'AuthSessionMissingError'
}

export default function QuickFileProvider({ children }: { children: React.ReactNode }) {
  const [req, setReq] = useState<QuickFileRequestInput | null>(null)
  const [userId, setUserId] = useState<string | undefined>(undefined)
  const [signedOut, setSignedOut] = useState(false)
  // The mount effect's confirm(), for the signed-out re-checks below (tab return, open()).
  const confirmRef = useRef<(() => void) | null>(null)
  const signedOutRef = useRef(false)
  useEffect(() => { signedOutRef.current = signedOut }, [signedOut])

  useEffect(() => {
    let cancelled = false
    let confirming = false
    // The cookie id is instant and needs no auth lock (a stuck lock would leave getUser() pending and the forms unmounted).
    // It is the ACCOUNT id (localSessionUser), never localSessionId(), which is the token's session_id claim.
    const local = localSessionUser()
    if (local.kind === 'user') setUserId(local.id)
    const supabase = createClient()
    // getUser() then confirms it. Only a confirmed sign-out (AuthSessionMissingError) clears the id; any other failure
    // (network, lock, a plain 401/403) never downgrades a known id and is retried when the phone is back online. A kept id is
    // only an expectation: the upload stack checks it against the real token, so a stale one fails closed as an account mismatch.
    const confirm = () => {
      if (confirming) return
      confirming = true
      supabase.auth.getUser().then(({ data, error }) => {
        confirming = false
        if (cancelled) return
        if (data.user) { setUserId(data.user.id); setSignedOut(false) }
        else if (error && isSignedOutError(error)) { setUserId(undefined); setSignedOut(true) }
      }, () => { confirming = false })
    }
    confirm()
    confirmRef.current = confirm
    window.addEventListener('online', confirm)
    return () => { cancelled = true; confirmRef.current = null; window.removeEventListener('online', confirm) }
  }, [])

  // Once signed out, the user signs in again in ANOTHER tab and comes back: re-check on the tab becoming visible (and on
  // open(), below) so the signed-out state lifts. Only while signed out: a signed-in user costs no extra getUser() traffic.
  useEffect(() => {
    if (!signedOut) return
    return onPageVisibilityChange((state) => { if (state === 'visible') confirmRef.current?.() })
  }, [signedOut])

  const open = useCallback((next: QuickFileRequestInput) => {
    if (signedOutRef.current) confirmRef.current?.()
    setReq(next)
  }, [])
  const close = useCallback(() => setReq(null), [])
  const value = useMemo(() => ({ open }), [open])

  return (
    <QuickFileContext.Provider value={value}>
      {children}
      <LazyDialog<ModalProps>
        open={req !== null}
        load={loadModal}
        role="dialog"
        label="File for guard"
        onDismiss={close}
        // FileForGuardModal's own focus trap records its autofocused first field as
        // the opener (children autofocus before the trap's effect runs), so on close
        // it has nothing to return to and focus fell to <body>.
        restoreFocusOnClose
        renderProps={() => ({ req, userId, signedOut, onClose: close })}
      />
    </QuickFileContext.Provider>
  )
}
