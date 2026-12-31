'use client'

// Filing the reasons of several cases, from "Same reason" or from the form. What the answer means is read against what was sent, and nothing
// is called sent without an answer that says so. Nothing retries by itself.
import { useCallback, useRef, useState } from 'react'
import { submitSevenDayCases } from '@/lib/seven-day/actions'
import type { SevenDayCaseResult, SevenDayDay, SevenDayWriteRow } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { SEVEN_DAY_ALREADY_SENT } from '@/lib/seven-day/errors'
import { noteServerReached, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { guardLabel, type WriteDone } from '../helpers'
import { useWriteOutcome } from '../use-write-outcome'
import { countWords, type ToDoCase } from './model'

/** One case to send: the case as the person saw it, the days of it they are filing, and the reason. */
export type FileItem = { case: ToDoCase; days: SevenDayDay[]; preset: string; text: string; asked: boolean | null }

export type FileVia = 'confirm' | 'form'

/** What the last send did. Names are kept here, so they stay readable after their rows left the list. */
export type FileOutcome = {
  /** "3 guards", or '' when nothing was filed. */
  sent: string
  refused: { key: string; name: string; error: string }[]
  unknown: string[]
  notTried: string[]
  /** Set instead of the groups when nothing came back to count. */
  failure: string | null
}

/** Null = nothing was started (a send is already under way). */
export type FileResult = { ok: true } | { error: string } | null

const NOTHING: FileOutcome = { sent: '', refused: [], unknown: [], notTried: [], failure: null }
const LOST_TEXT = 'We could not confirm. Check the list before trying again.'

function readResults(items: readonly FileItem[], results: readonly SevenDayCaseResult<'filed'>[]): { outcome: FileOutcome; rows: SevenDayWriteRow[] } {
  const outcome: FileOutcome = { ...NOTHING, refused: [], unknown: [], notTried: [] }
  const rows: SevenDayWriteRow[] = []
  const filed: ToDoCase[] = []
  items.forEach((item, i) => {
    const result = results[i] ?? { outcome: 'unknown' as const }
    const name = guardLabel(item.case.group)
    if (result.outcome === 'filed') {
      filed.push(item.case)
      rows.push(...result.rows)
    } else if (result.outcome === 'refused') outcome.refused.push({ key: item.case.key, name, error: result.error })
    else if (result.outcome === 'not_tried') outcome.notTried.push(name)
    else outcome.unknown.push(name)
  })
  if (filed.length) outcome.sent = countWords(filed)
  return { outcome, rows }
}

/** What the form shows when it must stay open with the typed words: nothing was filed, and not only because the cases moved on. */
function formError(o: FileOutcome): string | null {
  if (o.sent) return null
  if (o.unknown.length) return LOST_TEXT
  const refused = o.refused.find((r) => r.error !== SEVEN_DAY_ALREADY_SENT)
  return refused ? refused.error : null
}

export function useFileReasons({ onDone }: { onDone: (done: WriteDone) => void }) {
  const { onReturnedError, safeRefresh } = useWriteOutcome()
  // A ref, not state: a double tap comes before the re-render.
  const busy = useRef(false)
  const [running, setRunning] = useState<FileVia | null>(null)
  const [outcome, setOutcome] = useState<FileOutcome | null>(null)

  const file = useCallback(async (items: readonly FileItem[], via: FileVia): Promise<FileResult> => {
    if (busy.current || items.length === 0) return null
    busy.current = true
    setRunning(via)
    setOutcome(null)
    try {
      const r = await submitSevenDayCases(items.map((item) => ({
        ids: item.days.map((d) => d.id), versions: item.days.map((d) => d.version), preset: item.preset, text: item.text, asked: item.asked,
      })))
      if ('error' in r) {
        onReturnedError(r.error)
        // The form stays open and shows it itself.
        if (via === 'confirm') setOutcome({ ...NOTHING, failure: r.error })
        return { error: r.error }
      }
      noteServerReached()
      const read = readResults(items, r.data)
      if (read.rows.length) onDone({ kind: 'days', rows: read.rows, filing: true })
      setOutcome(read.outcome)
      const error = via === 'form' ? formError(read.outcome) : null
      return error ? { error } : { ok: true }
    } catch (e) {
      if (isNextRedirect(e)) return null
      addBreadcrumbLazy('action.rejected', 'seven-day:submit-cases')
      // Any of the sent cases may have been saved: one probed refresh shows which.
      const text = actionFailureText(e, LOST_TEXT)
      if (via === 'confirm') setOutcome({ ...NOTHING, failure: text })
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return { error: text }
    } finally {
      busy.current = false
      setRunning(null)
    }
  }, [onDone, onReturnedError, safeRefresh])

  const dismiss = useCallback(() => setOutcome(null), [])
  return { running, outcome, dismiss, file }
}
