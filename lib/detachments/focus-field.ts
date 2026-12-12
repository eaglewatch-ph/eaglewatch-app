// Cross-component "jump to this form field" request for the detachment page.
// The "N% complete" list lives outside DetachmentForm, which owns the active tab,
// so it asks via a cancelable window event. A mounted listener (DetachmentForm,
// via useDetachmentFocusFieldListener) switches the tab and focuses the field;
// with no listener the field is focused directly (works when its tab is showing).
import { useEffect, useRef } from 'react'
import type { DetachmentFormTab } from './remediation-targets'

export const DETACHMENT_FOCUS_FIELD_EVENT = 'detachment:focus-field'

export interface DetachmentFocusFieldDetail {
  tab: DetachmentFormTab
  field: string
}

const SAFE_NAME = /^[A-Za-z0-9_]+$/

/** Focus the first non-hidden control with this `name`. Returns whether it took focus. */
export function focusFormFieldByName(field: string, root: ParentNode = document): boolean {
  if (!SAFE_NAME.test(field)) return false
  const el = root.querySelector<HTMLElement>(`[name="${field}"]:not([type="hidden"])`)
  if (!el) return false
  el.focus({ preventScroll: true })
  if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' })
  return document.activeElement === el
}

export function requestFocusField(detail: DetachmentFocusFieldDetail): void {
  const ev = new CustomEvent<DetachmentFocusFieldDetail>(DETACHMENT_FOCUS_FIELD_EVENT, { detail, cancelable: true })
  const claimed = !window.dispatchEvent(ev) // a listener claims the request with preventDefault()
  if (!claimed) focusFormFieldByName(detail.field)
}

/** For the component that owns the tab state: claim and handle focus requests. */
export function useDetachmentFocusFieldListener(onRequest: (d: DetachmentFocusFieldDetail) => void): void {
  const latest = useRef(onRequest)
  useEffect(() => { latest.current = onRequest }, [onRequest])
  useEffect(() => {
    const h = (e: Event) => {
      e.preventDefault()
      latest.current((e as CustomEvent<DetachmentFocusFieldDetail>).detail)
    }
    window.addEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
    return () => window.removeEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
  }, [])
}
