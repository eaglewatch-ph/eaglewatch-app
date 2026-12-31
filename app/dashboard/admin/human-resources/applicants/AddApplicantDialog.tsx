'use client'

// app/dashboard/admin/human-resources/applicants/AddApplicantDialog.tsx
//
// HR adds someone who has no phone. Mounted per opening, so each opening has its own request id: a retry after a lost
// answer reuses it and gets the first answer back instead of a second number. The database compares what was sent, so
// until it answers, the retry sends exactly the same and the form is locked, as it is while a request is on its way.

import { useState } from 'react'
import { toast } from 'sonner'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { COPY, formatLineNumber } from '@/lib/applicants/copy'
import type { AddMatch } from '@/lib/applicants/refusals'
import { POSITION_KEYS, type PositionKey } from '@/lib/applicants/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addApplicant, type AddApplicantInput } from './actions'
import type { RunWrite } from './ApplicantsDesk'
import { POSITION_LABELS } from './applicants-config'

export default function AddApplicantDialog({
  run, busy, onClose, returnFocus,
}: {
  run: RunWrite
  busy: boolean
  onClose: () => void
  returnFocus: (event: Event) => void
}) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [person, setPerson] = useState({ firstName: '', lastName: '', cell: '', position: 'security_guard' as PositionKey })
  const [adult, setAdult] = useState(false)
  const [consent, setConsent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [matches, setMatches] = useState<{ list: AddMatch[]; canAddNew: boolean } | null>(null)
  /** What was sent when an answer was lost: it may have been added. */
  const [pending, setPending] = useState<AddApplicantInput | null>(null)

  // an edited name or number is a different question: the old list no longer answers it
  const edit = (patch: Partial<typeof person>) => {
    setPerson((current) => ({ ...current, ...patch }))
    setMatches(null)
  }
  const ready = !!person.firstName.trim() && !!person.lastName.trim() && adult && consent

  async function add(existingId: string | null, forceNew = false) {
    const input = pending ?? { requestId, existingId, forceNew, ...person, adult, consent }
    const answer = await run({ verb: 'Add', done: 'added' }, () => addApplicant(input))
    if (!answer) return
    if (answer.ok) {
      toast.success(`Added. Number ${formatLineNumber(answer.data.number)}.`)
      onClose()
      return
    }
    // only the database's own answer settles a lost one: a refusal here says nothing was added
    if (answer.refusal) setPending(null)
    else if (answer.uncertain) setPending(input)
    setError(answer.text)
    setMatches(answer.refusal?.result === 'exists' ? { list: answer.refusal.matches, canAddNew: answer.refusal.canAddNew } : null)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Add applicant</DialogTitle>
          <DialogDescription>They get the next number in today&apos;s line.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (pending || ready) void add(null)
          }}
        >
          <fieldset disabled={busy || !!pending} className="min-w-0 space-y-3">
            <label className="flex flex-col gap-1 text-sm font-medium">
              First name
              <Input value={person.firstName} maxLength={60} autoComplete="off" className={TAP_MD} onChange={(e) => edit({ firstName: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Last name
              <Input value={person.lastName} maxLength={60} autoComplete="off" className={TAP_MD} onChange={(e) => edit({ lastName: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Cell number (may be empty)
              <Input value={person.cell} type="tel" inputMode="numeric" autoComplete="off" className={TAP_MD} onChange={(e) => edit({ cell: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Position
              <select
                value={person.position}
                onChange={(e) => edit({ position: e.target.value as PositionKey })}
                className={cn('rounded-md border bg-background px-3 text-base md:text-sm', TAP_SELECT_MD)}
              >
                {POSITION_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {POSITION_LABELS[key]}
                  </option>
                ))}
              </select>
            </label>
            <div className="space-y-2 rounded-lg bg-muted p-3 text-sm">
              <p>{COPY.en.consent}</p>
              <p lang="fil">{COPY.fil.consent}</p>
            </div>
            <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
              {/* tap-ok: the wrapping <label> carries TAP_MD, so the whole row is the target */}
              <input type="checkbox" className="size-4" checked={adult} onChange={(e) => setAdult(e.target.checked)} />
              18 or older
            </label>
            <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
              {/* tap-ok: the wrapping <label> carries TAP_MD, so the whole row is the target */}
              <input type="checkbox" className="size-4" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              Read and agreed to the privacy notice
            </label>
          </fieldset>
          {error && (
            <p role="alert" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          {matches && (
            <ul className="space-y-2">
              {matches.list.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
                  <span className="min-w-0 break-words">
                    {m.name} · {POSITION_LABELS[m.position]}
                    {m.lastVisitDate && (
                      <>
                        {' '}
                        · last visit <PhtDate ymd={m.lastVisitDate} />
                      </>
                    )}
                  </span>
                  <Button type="button" variant="outline" className={TAP_MD} disabled={busy || !ready} onClick={() => void add(m.id)}>
                    Use this person
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            {matches?.canAddNew ? (
              <Button type="button" className={TAP_MD} disabled={busy || !ready} onClick={() => void add(null, true)}>
                Add as a new person
              </Button>
            ) : (
              !matches && (
                <Button type="submit" className={TAP_MD} disabled={busy || !(pending || ready)}>
                  {pending ? 'Try again' : 'Add to the line'}
                </Button>
              )
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
