'use client'

// One AlertDialog confirm for irreversible / consequential buttons (replaces
// window.confirm). The parent owns `open` and runs the action in onConfirm;
// nothing happens until the user confirms.
//
// The Radix alert-dialog code lives in ConfirmActionDialogInner and is fetched
// the first time a confirm opens, so ~30 pages stop shipping it in First Load
// JS. Do NOT import the inner (or ui/alert-dialog) statically here — a test
// guards it. LazyDialog stands in with a modal "Loading…" shell until it lands.

import type { ReactNode } from 'react'
import { LazyDialog } from '@/components/ui/lazy-dialog'

// Module-level so the lazy component keeps a stable identity across renders.
const loadInner = () => import('./ConfirmActionDialogInner')

export type ConfirmActionDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: ReactNode
  confirmLabel: string
  /** The confirm button's look. 'destructive' (red) for a delete / archive / revoke; omitted or 'default' = the navy button every caller has today. */
  confirmVariant?: 'default' | 'destructive'
  pendingLabel?: string
  pending?: boolean
  /** Both buttons look disabled and ignore activation / Escape, but stay FOCUSABLE (aria-disabled, not `disabled`), so Radix can
   *  land focus on Cancel at mount and the modal keeps its keyboard. For a short, known window (StoreClosedRevertDialog's queue-advance
   *  settle); a request in flight is `pending`. Default off. */
  softDisabled?: boolean
  /** The confirm button is genuinely disabled (Cancel and Escape still work) while the dialog explains why it cannot proceed yet.
   *  For a dialog that must show something first (a dry-run diff) or refuses with reasons. Default off. */
  confirmDisabled?: boolean
  /** Ignore keyboard AUTO-REPEAT (`event.repeat`) for exactly Escape (also on the loading shell), Enter and Space: a held Escape never dismisses
   *  and a held Enter / Space never activates a button. Every other repeated key (Tab, arrows) is untouched.
   *  Opt-in (default off, other callers unchanged) for a dialog that can be replaced by another while a key is still held down
   *  (StoreClosedRevertDialog's queue): only a fresh key press may act on the dialog that is now on screen. */
  ignoreKeyRepeat?: boolean
  /** A third button between Cancel and the confirm (e.g. "Reassign to an open store" next to "Restore without a store"). It never closes the
   *  dialog by itself: `onSelect` decides what happens. Disabled while `pending`; aria-disabled with `softDisabled`, like the others. Default none. */
  secondary?: { label: string; onSelect: () => void }
  /** Extra content under the description (a picker). Default none. */
  children?: ReactNode
  /** The dismiss button's text. Default "Cancel". */
  cancelLabel?: string
  /** No dismiss button: the confirm is the only button (an acknowledge-only notice). Escape and an outside click still dismiss. Default off. */
  hideCancel?: boolean
  /** `children` holds a store picker, whose list drops past the dialog's edge: the dialog does not scroll, so the list is not cut off. Default off. */
  hasDropdown?: boolean
  onConfirm: () => void
}

type InnerProps = ConfirmActionDialogProps & { onCloseAutoFocus: (e: Event) => void }

export default function ConfirmActionDialog({
  open, onOpenChange, title, description, confirmLabel, confirmVariant, pendingLabel, pending = false, softDisabled = false, confirmDisabled = false, ignoreKeyRepeat = false, secondary, children, cancelLabel, hideCancel, hasDropdown, onConfirm,
}: ConfirmActionDialogProps) {
  return (
    <LazyDialog<InnerProps>
      open={open}
      load={loadInner}
      role="alertdialog"
      label={title}
      onDismiss={() => onOpenChange(false)}
      dismissDisabled={pending || softDisabled}
      ignoreKeyRepeat={ignoreKeyRepeat}
      renderProps={({ restoreFocus }) => ({
        open, onOpenChange, title, description, confirmLabel, confirmVariant, pendingLabel, pending, softDisabled, confirmDisabled, ignoreKeyRepeat, secondary, children, cancelLabel, hideCancel, hasDropdown, onConfirm,
        // Radix restores focus only to a registered DialogTrigger and there is
        // none here, so without this every close left focus on <body>.
        onCloseAutoFocus: (e) => { e.preventDefault(); restoreFocus() },
      })}
    />
  )
}
