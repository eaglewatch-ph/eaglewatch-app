'use client'

// components/offline/ShellOwnerGate.tsx
// A8.1: wraps the form a cold-open page renders. A cached shell is stamped with the user it was
// rendered for (`userId`); the form is shown only while the session cookie, read now, still names
// that user (admission rule A0, `useSessionOwnerState`).
//
//   pending  server render and the first client render: a neutral skeleton carrying
//            `data-shell-owner` (the OD8 warmer reads it) and NO children, so the HTML of a
//            cached shell holds no form markup (Fable F5);
//   open     children;
//   covered  only after `open`: children stay MOUNTED but hidden + `inert` (typed text and photos
//            survive a mid-rewrite read) with the refusal text over them;
//   closed   children unmounted, refusal text.
//
// RSC boundary: pages pass only a string `userId` and plain children.

import type { ReactNode } from 'react'
import { useSessionOwnerState } from '@/lib/offline/use-session-owner'

const REFUSAL =
  'This saved form belongs to another account, or this phone could not confirm who is signed in. Connect to the internet and open it again.'

// The sibling for a page that is not a form: SessionExpiryGuard shows it over the previous user's dashboard page when a
// different user's session turns up. Like the form copy it never tells the reader to reload.
export const PAGE_REFUSAL = 'This page belongs to another account, so it is hidden. Sign in again to carry on.'

export function Refusal({ text = REFUSAL }: { text?: string }) {
  return (
    <div role="alert" className="p-6">
      <p className="max-w-md rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        {text}
      </p>
    </div>
  )
}

export default function ShellOwnerGate({ userId, children }: { userId: string; children: ReactNode }) {
  const state = useSessionOwnerState(userId)
  if (state === 'pending') {
    return (
      <div data-shell-owner={userId} aria-busy="true" className="p-6">
        <div className="h-6 w-48 animate-pulse rounded bg-gray-200" />
        <div className="mt-4 h-40 max-w-md animate-pulse rounded-xl bg-gray-100" />
      </div>
    )
  }
  if (state === 'closed') return <Refusal />
  const covered = state === 'covered'
  // One wrapper in both `open` and `covered`, so the children keep their identity (and state).
  return (
    <>
      <div data-shell-owner={userId} hidden={covered} inert={covered}>
        {children}
      </div>
      {covered && <Refusal />}
    </>
  )
}
