'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import type { AutoPairRef, PairingActions } from './pairing-types'

/**
 * The busy flag, the status line and the five pairing writes the tabs share (pair / skip / unpair / add site, "Looks right" with its Undo toast, "Send back
 * to review"). `rowId` (optional) names the sheet row a write is about, so its card can show the result under itself: `messageRow` is the row of the last
 * write, `busyRow` the row being written right now.
 */
export function usePairingActions(actions: PairingActions, onDone?: () => void) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [rowId, setRowId] = useState<string | null>(null)

  // A write that answers already re-rendered the page in its own response (every pairing action revalidates it: house rule h21), so success never
  // refreshes again (#2916). Only a write whose answer was lost (it may have been saved) re-reads the page, once, through `onDone`.
  async function run(fn: () => Promise<{ ok: true; paired?: number; skipped?: string[] } | { error: string }>, doneText?: string, forRow?: string) {
    setBusy(true)
    setMessage(null)
    setRowId(forRow ?? null)
    try {
      const res = await fn()
      if ('error' in res) setMessage(res.error)
      else {
        setMessage(doneText ?? (res.skipped?.length ? `Paired ${res.paired}. ${res.skipped.length} no longer an exact match — pick by hand.` : res.paired !== undefined ? `Paired ${res.paired}.` : 'Saved.'))
      }
    } catch (e) {
      setMessage(actionFailureText(e, maybeDoneText('Saving the pairing', 'saved')))
      if (!isSignedOutRejection(e)) onDone?.()
    } finally {
      setBusy(false)
    }
  }

  // "Looks right" / "Mark all as checked": the success toast offers Undo, which sends back exactly the checks this call made (the links and the timestamp the database returned).
  async function markChecked(pairs: AutoPairRef[]) {
    setBusy(true)
    setMessage(null)
    setRowId(null)
    try {
      const res = await actions.markAutoPairsChecked(pairs)
      if ('error' in res) setMessage(res.error)
      else if (res.marked === 0) setMessage('Nothing new to mark: the list has changed.')
      else {
        const { links, checkedAt } = res
        toast.success(res.marked === 1 ? 'Marked 1 pair as checked.' : `Marked ${res.marked} pairs as checked.`, { duration: 10000, ...(checkedAt && links.length > 0 ? { action: { label: 'Undo', onClick: () => { void undoMarked(links, checkedAt) } } } : {}) })
      }
    } catch (e) {
      setMessage(actionFailureText(e, maybeDoneText('Saving the pairing', 'saved')))
      if (!isSignedOutRejection(e)) onDone?.()
    } finally {
      setBusy(false)
    }
  }
  // "Send back to review" on one pair: names the check the page showed, so a pair re-checked by someone else since is left alone (0 = the list has changed).
  async function sendBack(pair: AutoPairRef, checkedAt: string) {
    setBusy(true)
    setMessage(null)
    setRowId(null)
    try {
      const res = await actions.unmarkAutoPairsChecked([pair], checkedAt)
      if ('error' in res) setMessage(res.error)
      else if (res.unmarked === 0) setMessage('Nothing new to send back: the list has changed.')
      else {
        setMessage('Sent back to review.')
      }
    } catch (e) {
      setMessage(actionFailureText(e, maybeDoneText('Sending it back', 'done')))
      if (!isSignedOutRejection(e)) onDone?.()
    } finally {
      setBusy(false)
    }
  }
  async function undoMarked(links: AutoPairRef[], checkedAt: string) {
    try {
      const res = await actions.unmarkAutoPairsChecked(links, checkedAt, true)
      if ('error' in res) toast.error(res.error)
      else {
        toast.success(res.unmarked === 0 ? 'Nothing to undo: the list has changed.' : 'Sent back to review.')
      }
    } catch (e) {
      toast.error(actionFailureText(e, maybeDoneText('Undo', 'done')))
      if (!isSignedOutRejection(e)) onDone?.()
    }
  }

  return { busy, message, messageRow: rowId, busyRow: busy ? rowId : null, run, markChecked, sendBack, undoMarked }
}
