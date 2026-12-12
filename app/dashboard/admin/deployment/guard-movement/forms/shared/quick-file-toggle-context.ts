'use client'

import { createContext, useContext, type ReactNode } from 'react'

// Lets the shared FormShell render the quick-file Movement⇄Request tablist at
// the top of a typed movement form WITHOUT every per-type form having to thread
// it through. The quick-file orchestrator (MovementPanel) wraps the typed form
// in this provider; FormShell consumes it. Mirrors ChangeGuardContext /
// GuardHeaderContext. Absent (null) in the admin "+ New Movement" flow, the
// supervisor portal, and inline edit → FormShell renders no toggle, unchanged.
//
//   node       — the <QuickFileKindToggle/> element (built once by the
//                orchestrator, already wired to its own kind state).
//   panelProps — ARIA attributes the shell spreads onto its scrolling body so
//                the tablist's aria-controls resolves to a real tabpanel
//                (parity with the generic/AO branch panel in MovementPanel and
//                the RequestPanel body).
//   doc201Banner — the 201 lapsed-file callout (<Doc201FilingCallout/>, built
//                once by QuickFileModal from the confirmed guard). Rides the
//                same context as `node` for the same reason: the typed forms
//                (FormShell) and the request forms (RequestFormShell) never
//                see the toggle as a prop, only via this context, so a sibling
//                prop on the panels alone would reach the picker/generic/AO
//                branches but stay invisible on every real typed movement
//                form and every real request form — i.e. almost everywhere
//                filing actually happens. Named for its content rather than
//                its shape because FormShell has its own unrelated `banner`
//                prop (per-type "restored draft" notice, set by each
//                individual form) and the two render two lines apart; both
//                show when present, this one first.
export type QuickFileToggleValue = {
  node: ReactNode
  // role + aria-labelledby only while the Movement⇄Request tablist is shown: a
  // kind-locked modal (lockKind) has no tab for the panel to point at.
  panelProps: { id: string; role?: 'tabpanel'; 'aria-labelledby'?: string }
  doc201Banner?: ReactNode
  // True while the panel is kept open through a confirmed sign-out, or after another account signed in: any control that
  // would mount a DIFFERENT form (the movement/request type selectors) renders disabled, because a new form would key its
  // drafts on the old account's id.
  formSwitchLocked?: boolean
  // True only while ANOTHER account is signed in on this phone: nothing may be sent from the panel (the action would run on
  // the new account's cookie and file the first account's entries as the new account). The shells disable their submit
  // buttons and refuse a submit invoked anyway; the nested save actions (3rd-day update, IAS) read it too. Signed out (no
  // account) is NOT locked: the notice tells them to sign in again in another tab, then submit. Autosave pauses with it
  // (lib/forms/draft-pause-context).
  submitLocked?: boolean
}

export const QuickFileToggleContext = createContext<QuickFileToggleValue | null>(null)

export function useQuickFileToggle(): QuickFileToggleValue | null {
  return useContext(QuickFileToggleContext)
}
