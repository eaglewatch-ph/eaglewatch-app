'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

interface ConfirmDeleteFormProps {
  /** Server action to invoke when the user confirms. */
  action: () => void | Promise<void>
  /**
   * Confirmation prompt. Defaults to a generic warning. Split at the first "?":
   * the question (through the "?") is the dialog title, the rest its description.
   */
  message?: string
  /** Button label. Defaults to "Delete". */
  label?: string
  /** Optional Tailwind class override for the button. */
  className?: string
  /** Optional aria-label for icon-only buttons. */
  ariaLabel?: string
}

const DEFAULT_CLASSNAME = 'text-xs text-red-600 hover:text-red-800 font-medium disabled:opacity-50'

/** "Delete this? It moves to Trash." → question + consequence. No "?" → all title. */
function splitMessage(message: string): { title: string; description: string | undefined } {
  const q = message.indexOf('?')
  if (q === -1) return { title: message.trim(), description: undefined }
  const rest = message.slice(q + 1).trim()
  return { title: message.slice(0, q + 1).trim(), description: rest || undefined }
}

/**
 * Wraps a server action in an in-app confirmation dialog so a stray click
 * doesn't destroy data. Use everywhere a delete (or other irreversible) form
 * lives. The action is awaited inside a transition, so the dialog's Confirm
 * button stays disabled ("Deleting…") until it settles.
 */
export default function ConfirmDeleteForm({
  action,
  message = 'Are you sure? This cannot be undone.',
  label = 'Delete',
  className,
  ariaLabel,
}: ConfirmDeleteFormProps) {
  const [open, setOpen] = useState(false)
  const [isPending, startTransition] = useTransition()
  const { title, description } = splitMessage(message)

  function run() {
    startTransition(async () => {
      try {
        // A redirecting action (success or a refusal page) never returns: it rejects
        // with NEXT_REDIRECT once the router has already navigated.
        await action()
      } catch (e) {
        // Navigation is already under way — nothing to report.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'confirm-delete-form:action')
        // A thrown server error is redacted in production: it keeps a `digest` and a
        // boilerplate message, so show our own wording instead of that. Anything else is a
        // client-side failure ("Failed to fetch", a stale action id): fixed text, never e.message.
        const redacted = typeof (e as { digest?: unknown })?.digest === 'string'
        toast.error(redacted ? 'Could not delete — reload and try again' : 'Delete failed — check your connection and try again.')
      } finally {
        setOpen(false)
      }
    })
  }

  return (
    <>
      <button
        type="button"
        disabled={isPending}
        onClick={() => setOpen(true)}
        aria-label={ariaLabel}
        className={className ?? DEFAULT_CLASSNAME}
      >
        {isPending ? 'Deleting…' : label}
      </button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={description}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isPending}
        onConfirm={run}
      />
    </>
  )
}
