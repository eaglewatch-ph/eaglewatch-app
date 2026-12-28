// components/reports/ai-grammar/useFilingFormAction.ts
'use client'
// The submit handler for forms driven by `useActionState` (guard UIR revise, inspection edit): runs the
// filing step between "the writer pressed Save" and "dispatch the action". The FormData is built from the
// form SYNCHRONOUSLY (before any await — currentTarget is gone afterwards, and a chosen photo File must be
// kept), the decided text + hidden fields are written into that same FormData, and the action is dispatched
// exactly the way the revise form already did: startTransition(() => formAction(fd)).
import { startTransition, useCallback, useState } from 'react'
import type { FilingContext } from '@/lib/ai-grammar/filing'
import type { FilingHostSegment } from '@/lib/ai-grammar/filing-normalise'
import { fileWithReview, type FilingReview } from './useFilingReview'

export function useFilingFormAction({ filing, formAction, pending, buildInput, beforeReview }: {
  filing: FilingReview
  formAction: (fd: FormData) => void
  pending: boolean
  buildInput: (fd: FormData) => { context: FilingContext; segments: FilingHostSegment[] }
  /** A host's own question, asked on the captured `fd` before the wording review; it may rewrite `fd`. 'cancelled' stops the
   *  submit, 'busy' means an earlier submit still owns it. A throw counts as 'proceed': it never blocks a save. */
  beforeReview?: (fd: FormData) => Promise<Awaited<ReturnType<typeof fileWithReview>>>
}): {
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => Promise<void>
  busy: boolean
  /** True from the moment the FormData is captured until the action is dispatched (kinds read, check, review). While it is
   *  true the form is still on screen unless `filing.active`, so a host must lock its fields (read-only / disabled): anything
   *  typed after the capture would be silently lost when the save succeeds. Word any label for it neutrally — Off users pass here. */
  filingBusy: boolean
} {
  const [filingBusy, setFilingBusy] = useState(false)
  const busy = pending || filingBusy || filing.active

  const onSubmit = useCallback(async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busy) return
    const fd = new FormData(e.currentTarget)
    setFilingBusy(true)
    if (beforeReview) {
      let before: Awaited<ReturnType<typeof fileWithReview>> = 'proceed'
      try { before = await beforeReview(fd) } catch { /* never blocks a save */ }
      if (before === 'busy') return
      if (before === 'cancelled') { setFilingBusy(false); return }
    }
    let status: Awaited<ReturnType<typeof fileWithReview>>
    try {
      const input = buildInput(fd)
      status = await fileWithReview(filing, { fd, context: input.context, segments: () => input.segments })
    } catch {
      // The step must never block a save: anything that throws (a host's buildInput, the hook) means "no review" —
      // file the form as the writer typed it, with no grammar fields.
      fd.delete('__grammar_token'); fd.delete('__grammar_decisions')
      status = 'proceed'
    }
    if (status === 'busy') return                 // a duplicate submit: the first one still owns filingBusy
    try {
      if (status === 'proceed') startTransition(() => formAction(fd))
    } finally {
      setFilingBusy(false)                        // after the dispatch, so `pending` takes over without a gap; never left stuck
    }
  }, [busy, filing, formAction, buildInput, beforeReview])

  return { onSubmit, busy, filingBusy }
}
