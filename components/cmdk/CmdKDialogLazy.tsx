'use client'
// components/cmdk/CmdKDialogLazy.tsx — PR7. Defers the cmdk command-palette
// chunk (CmdKDialog + Input/Results/Item + components/ui/command) until the
// first time the palette opens (⌘K / Ctrl+K / mobile Search). CmdKProvider
// holds the keyboard listener + open state and stays eager, so the shortcut
// works before the chunk loads; LazyDialog keeps the dialog mounted after
// first open so reopening is instant and palette state is preserved, shows a
// modal "Loading…" shell while the chunk is fetched, and handles a failed fetch.
//
// Focus stays the provider's job. Once CmdKDialog is loaded it restores focus
// through the provider's onCloseAutoFocus (returnFocusRef + the suppress /
// to-main flags) exactly as before. Only when the SHELL or error UI is
// dismissed (Escape / Cancel before the dialog exists) does LazyDialog restore
// focus, and it asks the provider for the same return target (takeReturnFocus).
// Do NOT import CmdKDialog statically here — a test guards it.
import { LazyDialog } from '@/components/ui/lazy-dialog'
import { useCmdK } from './CmdKProvider'

// Module-level so the lazy component keeps a stable identity across renders.
const loadDialog = () => import('./CmdKDialog').then((m) => ({ default: m.CmdKDialog }))
const NO_PROPS: Record<string, never> = {}

export function CmdKDialogLazy() {
  const { open, setOpen, takeReturnFocus } = useCmdK()
  return (
    <LazyDialog<Record<string, never>>
      open={open}
      load={loadDialog}
      role="dialog"
      label="Command palette"
      onDismiss={() => setOpen(false)}
      returnFocusTo={takeReturnFocus}
      renderProps={() => NO_PROPS}
    />
  )
}
