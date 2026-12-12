'use client'
import { useEffect, useState, useTransition } from 'react'
import { Switch } from '@/components/ui/switch'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import type { Channel, NotificationMetaRow } from '@/lib/notifications/registry-types'
import type { EmailControlDescriptor } from '@/lib/notifications/email-controls-meta'
import { formatLastSent } from '@/lib/notifications/format-last-sent'
import { updateNotificationRegistry } from './actions'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** Critical email kinds get a confirm step before being switched off (spec §4 / §7a). */
function isCritical(row: NotificationMetaRow): boolean {
  return row.mandatory || row.severity === 'critical'
}

export function EmailSwitch({
  part, row, descriptor, lastSentIso, paused, sent7dCount, test,
}: {
  /** 'switch' = the Email switch with its status lines (the compact row); 'details' = schedule, recipients and Send test (the row's "Edit recipients & limits" panel). */
  part: 'switch' | 'details'
  row: NotificationMetaRow
  descriptor?: EmailControlDescriptor
  lastSentIso?: string | null
  paused?: boolean
  /** Emails of this kind sent in the last 7 days (email log). Omitted = not shown. */
  sent7dCount?: number
  /** Send test state, owned by the row so a send in flight survives collapsing the panel ('details' only). */
  test?: { pending: boolean; message: string | null; send: () => void }
}) {
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // Relative "last sent" uses Date.now(), so it is client-only — see lastSent below.
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const emailOn = row.channels.includes('email')
  const masterOff = !row.enabled

  function applyEmail(next: boolean) {
    // Turning email off can empty an email-only kind's channels (e.g. the website
    // leads digest); that is a valid "no delivery" state — the registry treats an
    // empty channels array as disabled. In-app is a static always-on baseline shown
    // separately, so it is never removed here.
    const channels: Channel[] = next
      ? Array.from(new Set<Channel>([...row.channels, 'email']))
      : (row.channels.filter((c) => c !== 'email') as Channel[])
    setErr(null)
    start(async () => {
      const res = await updateNotificationRegistry(row.source, row.key, { channels })
      if (res?.error) setErr(res.error)
    })
  }

  function onToggle(next: boolean) {
    // Turning a critical email OFF requires confirmation; turning ON never does.
    if (!next && isCritical(row)) { setConfirmOpen(true); return }
    applyEmail(next)
  }

  const lastSentTitle = lastSentIso
    ? formatPhtDateTime(new Date(lastSentIso), 'numeric')
    : undefined
  // SSR + first client paint render the deterministic absolute PHT date (or "Not yet
  // sent"); the relative "N days ago" label fills in after mount so the markup matches
  // server↔client and avoids a React #418 boundary-flip on Date.now().
  const lastSent = !lastSentIso
    ? null
    : mounted
      ? formatLastSent(lastSentIso, Date.now())
      : lastSentTitle

  if (part === 'details') {
    return (
      <div className="flex flex-col items-start gap-1">
        {sent7dCount !== undefined && (
          <span className="text-xs text-muted-foreground">{sent7dCount} sent in 7 days</span>
        )}
        {descriptor && (
          <div className="max-w-prose text-xs leading-tight text-muted-foreground">
            <div>{descriptor.schedule}</div>
            {!lastSentIso && descriptor.cadenceNote && <div>{descriptor.cadenceNote}</div>}
            <div>To: {descriptor.recipients}</div>
          </div>
        )}
        <button
          type="button"
          onClick={test?.send}
          disabled={test?.pending}
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-link underline underline-offset-2 disabled:opacity-50')}
        >
          {test?.pending ? 'Sending…' : 'Send test'}
        </button>
        {test?.message && <span className="max-w-prose text-xs text-muted-foreground">{test.message}</span>}
      </div>
    )
  }

  return (
    <div className="flex flex-col items-start gap-1 md:items-end">
      <label className={cn(TAP_MD, 'flex items-center gap-2')}>
        <span className="text-xs text-muted-foreground">Email</span>
        <Switch
          size="sm"
          className={TAP_SLOP_FIXED_MD}
          checked={emailOn}
          disabled={pending || masterOff || paused}
          onCheckedChange={onToggle}
          aria-label={`Email for ${row.label}`}
        />
      </label>
      {masterOff && <span className="text-xs text-muted-foreground">Turned off entirely</span>}
      {paused && !masterOff && <span className="text-xs text-warning-fg">Paused agency-wide</span>}
      {err && <span className="text-xs text-danger-fg">{err}</span>}
      {lastSent && (
        <span className="text-xs text-muted-foreground" title={lastSentTitle}>Last sent: {lastSent}</span>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={(o) => { if (!pending) setConfirmOpen(o) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Stop emailing &quot;{row.label}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>
              This is a critical alert. You&apos;ll still see it in the app, but no email will be
              sent to anyone who currently receives it. This affects everyone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={TAP_MD} disabled={pending}>Keep emailing</AlertDialogCancel>
            <AlertDialogAction
              className={TAP_MD}
              variant="destructive"
              disabled={pending}
              onClick={(e) => { e.preventDefault(); setConfirmOpen(false); applyEmail(false) }}
            >
              Stop email
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
