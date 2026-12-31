'use client'

// app/dashboard/admin/human-resources/applicants/LineSettingsDialog.tsx
//
// Table count, the room screen's address and key, today's room code. Only for the edit right: it is never opened without it.
// Every save sends the `rev` read last; another answers `changed` and the settings are read again.

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { refusalText } from '@/lib/applicants/refusals'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { readLineSettings, saveLineSettings, type LineSettings } from './actions'
import type { RunWrite } from './ApplicantsDesk'

export default function LineSettingsDialog({
  run, busy, onClose, returnFocus,
}: {
  run: RunWrite
  busy: boolean
  onClose: () => void
  returnFocus: (event: Event) => void
}) {
  const [settings, setSettings] = useState<LineSettings | null>(null)
  const [tables, setTables] = useState(1)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<'key' | 'code' | null>(null)
  const [origin, setOrigin] = useState('')

  const read = useCallback(async () => {
    try {
      const res = await readLineSettings()
      if ('error' in res) return setError(res.error)
      if (res.data.result !== 'ok') return setError(refusalText(res.data))
      setSettings(res.data)
      setTables(res.data.tableCount)
    } catch (e) {
      setError(actionFailureText(e, loadFailedText('the line settings')))
    }
  }, [])

  useEffect(() => {
    setOrigin(window.location.origin)
    void read()
  }, [read])

  async function save(change: { tableCount?: number; newScreenKey?: boolean; newCode?: boolean }) {
    if (!settings) return
    const answer = await run({ verb: 'Save', done: 'saved' }, () =>
      saveLineSettings({ rev: settings.rev, tableCount: settings.tableCount, newScreenKey: false, newCode: false, ...change }),
    )
    setConfirming(null)
    if (!answer) return
    if (!answer.ok) {
      setError(answer.text)
      // another person saved, or the save may have landed: show what is stored now
      if (answer.refusal?.result === 'changed' || answer.uncertain) await read()
      return
    }
    setError(null)
    setSettings(answer.data)
    setTables(answer.data.tableCount)
    toast.success('Line settings saved.')
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" onCloseAutoFocus={returnFocus}>
        <DialogHeader className="px-12">
          <DialogTitle>Line settings</DialogTitle>
          <DialogDescription>For the tables and the screen in the HR room.</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        {!settings && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
        {settings && (
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 font-medium">
                Number of tables
                <select
                  value={tables}
                  onChange={(e) => setTables(Number(e.target.value))}
                  className={cn('rounded-md border bg-background px-3 text-base md:text-sm', TAP_SELECT_MD)}
                >
                  {Array.from({ length: 20 }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="button" className={TAP_MD} disabled={busy || tables === settings.tableCount} onClick={() => void save({ tableCount: tables })}>
                Save
              </Button>
            </div>
            <dl className="space-y-3">
              <div>
                <dt className="font-medium">Room screen address</dt>
                <dd className="break-all">{`${origin}/apply/screen`}</dd>
              </div>
              <div>
                <dt className="font-medium">Screen key</dt>
                <dd className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-lg">{settings.screenKey}</span>
                  <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setConfirming('key')}>
                    Make a new key
                  </Button>
                </dd>
              </div>
              <div>
                <dt className="font-medium">Room code today</dt>
                <dd className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-lg">{settings.code}</span>
                  <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setConfirming('code')}>
                    Make a new code
                  </Button>
                </dd>
              </div>
            </dl>
          </div>
        )}
        <ConfirmActionDialog
          open={confirming !== null}
          onOpenChange={(open) => !open && setConfirming(null)}
          title={confirming === 'key' ? 'Make a new screen key?' : 'Make a new room code?'}
          description={
            confirming === 'key'
              ? 'The room screen stops until someone types the new key on it.'
              : "Today's old code stops working for new sign-ups."
          }
          confirmLabel="Make a new one"
          pending={busy}
          onConfirm={() => void save(confirming === 'key' ? { newScreenKey: true } : { newCode: true })}
        />
      </DialogContent>
    </Dialog>
  )
}
