'use client'

// Copying a checked store's hours to the McDonald's sheet. The box is openCopy's answer; every press asks the server again (takeCopy), and
// the text reaches the clipboard only on its yes. "Mark as copied" always sends the store print of this box, never a fresh one: a store
// that changed between two lines is then turned down. Closing the box forgets what was copied.
import { useState } from 'react'
import { Check } from 'lucide-react'
import {
  markCopied, openCopy, takeCopy, type CopyBoxData,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { copyFromServer } from '@/lib/timesheet/clipboard'
import type { FullView } from '@/lib/timesheet/view'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PressError, usePress, type Paint } from './press'

const NOT_COPIED = 'Nothing was copied. Check your connection and try again.'
const NOT_ALLOWED = 'Your browser did not allow the copy. Nothing was copied. Press the button again.'
const NO_MORE = 'This store changed since you opened this box. Nothing more can be copied from it. Close it and look again.'

/** The rate limiter's `error` is a code; its sentence is `message`. */
const said = (answer: { error: string; message?: string }): string => answer.message ?? answer.error

function Sheet({ view, box, mayCopy, onStore, onClose }: {
  view: FullView
  box: CopyBoxData
  /** No: the store turned while the box was open. Its message stays, its Copy buttons go. */
  mayCopy: boolean
  onStore: Paint
  /** `stale`: something was turned down, so the store has to be read again. */
  onClose: (stale: boolean) => void
}) {
  const safeRefresh = useSafeRefresh()
  const mark = usePress(onStore)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [copied, setCopied] = useState<string[]>([])
  const [whole, setWhole] = useState(false)
  const [marked, setMarked] = useState(false)
  const all = copied.length === box.lines.length

  const markStore = () =>
    mark.run('mark-copied', () => markCopied(view.id, view.halfStart, box.print), () => setMarked(true))

  /** `guardId` null is the whole store. */
  async function copy(guardId: string | null, print: string) {
    setBusy(true)
    setError(null)
    // How far the press got, to word what stopped it.
    const got: { refusal?: string; text?: boolean } = {}
    try {
      await copyFromServer(async () => {
        const answer = await takeCopy(view.id, view.halfStart, guardId, print)
        if ('error' in answer) {
          got.refusal = said(answer)
          throw new Error(got.refusal)
        }
        got.text = true
        return answer.data.text
      })
    } catch (e) {
      setBusy(false)
      if (got.refusal) {
        setStale(true)
        setError(got.refusal)
      } else if (got.text) {
        // signed-out-ok: the server had answered with the text, so this is the clipboard's own refusal
        setError(NOT_ALLOWED)
      } else {
        addBreadcrumbLazy('action.rejected', 'timesheet:take-copy')
        setError(actionFailureText(e, NOT_COPIED))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
      return
    }
    setBusy(false)
    if (guardId !== null) {
      setCopied((done) => (done.includes(guardId) ? done : [...done, guardId]))
      return
    }
    setCopied(box.lines.map((l) => l.guardId))
    setWhole(true)
    await markStore()
  }

  const working = busy || mark.busy

  return (
    <Panel
      title="Copy to the sheet"
      titleAs="h3"
      actions={<Button type="button" variant="ghost" className={TAP_MD} disabled={working} onClick={() => onClose(stale)}>Close</Button>}
    >
      <div className="space-y-3 text-sm">
        <p>
          <PhtDate ymd={box.dates[0]} /> to <PhtDate ymd={box.dates[box.dates.length - 1]} />
        </p>
        <p className="break-words rounded-md bg-warning-bg p-2 text-warning-fg">
          Paste only into empty lines of the sheet. Correct a line that is already typed by hand. Pasting clears UIR and Remarks on that line.
          The sheet still decides pay.
        </p>
        {mayCopy ? (
          <Button type="button" variant="outline" className={TAP_MD} disabled={working} onClick={() => void copy(null, box.print)}>
            Copy the whole store
          </Button>
        ) : (
          !error && !mark.error && <p role="alert" className="break-words">{NO_MORE}</p>
        )}
        <ol className="divide-y">
          {box.lines.map((line, i) => {
            const name = line.name || 'Name not on file'
            return (
              <li key={line.guardId} className="flex flex-wrap items-center gap-2 py-2">
                <span className="min-w-0 flex-1 break-words">{i + 1}. {name}</span>
                {copied.includes(line.guardId) && (
                  <span className="inline-flex items-center gap-1 text-success-fg">
                    <Check aria-hidden="true" className="size-4 shrink-0" />
                    Copied
                  </span>
                )}
                {mayCopy && (
                  <Button
                    type="button"
                    variant="outline"
                    className={TAP_MD}
                    disabled={working}
                    aria-label={`Copy the line of ${name}`}
                    onClick={() => void copy(line.guardId, line.print)}
                  >
                    Copy line
                  </Button>
                )}
              </li>
            )
          })}
        </ol>
        <p role="status" className="text-muted-foreground">{copied.length} of {box.lines.length} lines copied</p>
        {mayCopy && all && !whole && !marked && (
          <Button type="button" variant="outline" className={TAP_MD} disabled={working} onClick={() => void markStore()}>
            Mark this store as copied
          </Button>
        )}
        {mayCopy && whole && !marked && !mark.busy && (
          <div className="flex flex-wrap items-center gap-2">
            <p>Copied, but not marked yet.</p>
            <Button type="button" variant="outline" className={TAP_MD} disabled={working} onClick={() => void markStore()}>
              Try again
            </Button>
          </div>
        )}
        <PressError error={error} />
        <PressError error={mark.error} />
      </div>
    </Panel>
  )
}

export default function CopyBox({ view, onStore }: { view: FullView; onStore: Paint }) {
  const safeRefresh = useSafeRefresh()
  const [box, setBox] = useState<CopyBoxData | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mayCopy = view.canWrite && view.status === 'checked' && !view.compare
  if (!mayCopy && !view.copied && !box) return null

  async function open() {
    setBusy(true)
    setError(null)
    try {
      const answer = await openCopy(view.id, view.halfStart)
      if ('error' in answer) setError(said(answer))
      else setBox(answer.data)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'timesheet:open-copy')
      setError(actionFailureText(e, 'The store did not load. Try again.'))
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
    setBusy(false)
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {mayCopy && !box && (
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => void open()}>
            Copy
          </Button>
        )}
        {view.copied && (
          <p className="text-sm text-muted-foreground">
            Copied <PhtDateTime value={view.copied.at} preset="monthDay" />
          </p>
        )}
        {view.copied?.changed && <StatusChip tone="warning" icon="attention">Changed since copied</StatusChip>}
      </div>
      <PressError error={error} />
      {box && (
        <Sheet
          view={view}
          box={box}
          mayCopy={mayCopy}
          onStore={onStore}
          onClose={(stale) => {
            setBox(null)
            if (stale) onStore(null)
          }}
        />
      )}
    </div>
  )
}
