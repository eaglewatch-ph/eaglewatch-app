// Cross-component "the detachment form now differs from what was saved" signal.
// DetachmentForm notices edits through a bubbling `change` on its <form>, but the
// Supervisors table reaches it only as a server-rendered slot (no callback prop)
// and changes what is submitted without a change event (remove / assign / pick a
// person write React state + hidden inputs). Those operations announce it with
// this window event; the form listens via useDetachmentFormDirtyListener.
// Same pattern as ./focus-field.
import { useEffect, useRef } from 'react'

export const DETACHMENT_FORM_DIRTY_EVENT = 'detachment:form-dirty'

export function requestDetachmentFormDirty(): void {
  window.dispatchEvent(new Event(DETACHMENT_FORM_DIRTY_EVENT))
}

/** For the component that owns the form: run `onDirty` whenever a slot reports a change. */
export function useDetachmentFormDirtyListener(onDirty: () => void): void {
  const latest = useRef(onDirty)
  useEffect(() => { latest.current = onDirty }, [onDirty])
  useEffect(() => {
    const h = () => latest.current()
    window.addEventListener(DETACHMENT_FORM_DIRTY_EVENT, h)
    return () => window.removeEventListener(DETACHMENT_FORM_DIRTY_EVENT, h)
  }, [])
}

// The opposite direction: a successful Save Detachment tells the slots. The Supervisors tab loads its data on demand and the save
// deliberately does not revalidate the page (actions.ts), so without this its "other stores are in group N" hint keeps describing the
// assignment as it was before the save.
export const DETACHMENT_FORM_SAVED_EVENT = 'detachment:form-saved'

export function announceDetachmentFormSaved(): void {
  window.dispatchEvent(new Event(DETACHMENT_FORM_SAVED_EVENT))
}

/** For a slot that shows data derived from what the form saves: run `onSaved` after each successful save. */
export function useDetachmentFormSavedListener(onSaved: () => void): void {
  const latest = useRef(onSaved)
  useEffect(() => { latest.current = onSaved }, [onSaved])
  useEffect(() => {
    const h = () => latest.current()
    window.addEventListener(DETACHMENT_FORM_SAVED_EVENT, h)
    return () => window.removeEventListener(DETACHMENT_FORM_SAVED_EVENT, h)
  }, [])
}
