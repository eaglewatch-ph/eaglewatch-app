'use client'
// components/admin/deployment-stats/PastDigestsList.tsx
// The stored Monday emails, newest first (P18). "Mine / All" is a SERVER-read filter (it changes which rows load), so it writes the URL by
// navigation, not shallow. Each row opens its stored HTML in the sandboxed DigestEmailFrame; a week that carried the monthly PDF links to the
// attachment route (new tab: the route's own 401/403/404 text needs a tab to show in). No clock reads: every date is a prop or a stored value.
import { useState } from 'react'
import Link from 'next/link'
import { Download, Mail } from 'lucide-react'
import { sendMyDigestNow } from '@/app/dashboard/admin/deployment/statistics/digests/actions'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { addDaysPHT } from '@/lib/datetime/pht'
import { formatDayRange } from '@/lib/deployment-stats/import-explain'
import { PAST_DIGESTS_HREF, scopeLabel, type PastDigestRow } from '@/lib/deployment-stats/past-digests'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { DigestEmailFrame } from './DigestEmailFrame'
import { SegmentedControl } from './SegmentedControl'

export type PastDigestsShow = 'mine' | 'all'

const SEND_FAILED = "Couldn't send the digest. Try again in a minute."

/**
 * "Email me last week's digest now": the server action mails only the caller, so there is no argument; its answer is the result line.
 * The page renders this only for a viewer the action admits (a super admin, or a manager with a department), and also when the list is
 * empty or the tables are missing (the action answers those in words). A rejected action shows the fixed retry text, never the
 * exception (h34). The page is force-dynamic and the action may have just frozen last week's rows, so ONE refresh follows every
 * outcome (no revalidatePath alongside, h21): the list below shows what the action wrote without a manual reload. It goes through
 * useSafeRefresh after a returned answer and after a REJECTION alike (the freeze may have landed with only the reply lost); the button stays
 * locked until the refresh is decided.
 */
export function SendDigestNowButton() {
  const safeRefresh = useSafeRefresh()
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const onSend = async () => {
    if (sending) return
    setSending(true)
    setResult(null)
    let repaint: 'answered' | 'rejected' | null = null
    try {
      const res = await sendMyDigestNow()
      noteServerReached() // the safe refresh below repaints, so an owed refresh from an earlier rejection is covered
      repaint = 'answered'
      setResult(
        'error' in res
          ? { kind: 'error', text: res.error }
          : { kind: 'ok', text: `Sent to your email: ${res.data.sent.map(scopeLabel).join(', ')}.` },
      )
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      addBreadcrumbLazy('action.rejected', 'deployment-stats:digest-send-now')
      setResult({ kind: 'error', text: actionFailureText(e, SEND_FAILED) })
      // A signed-out rejection wrote nothing: no repaint (a re-read would redirect to /login), and the finally's refresh is skipped.
      repaint = isSignedOutRejection(e) ? null : 'rejected'
    } finally {
      if (repaint) await safeRefresh()
      setSending(false)
    }
  }

  return (
    <div className="flex flex-col gap-1" data-testid="send-digest-now">
      <div>
        <Button type="button" variant="outline" onClick={onSend} disabled={sending} className={TAP_MD}>
          <Mail aria-hidden="true" />
          {sending ? 'Sending…' : "Email me last week's digest now"}
        </Button>
      </div>
      {result && (
        <p role={result.kind === 'error' ? 'alert' : 'status'} className={`text-sm ${result.kind === 'error' ? 'text-danger-fg' : 'text-success-fg'}`}>
          {result.text}
        </p>
      )}
    </div>
  )
}

const rowKey = (r: Pick<PastDigestRow, 'weekStart' | 'scope'>) => `${r.weekStart}:${r.scope}`

export function PastDigestsList({
  rows,
  show,
  hasMine,
  olderHref,
}: {
  rows: PastDigestRow[]
  show: PastDigestsShow
  /** The viewer has scopes of their own: only then is "Mine" a choice. */
  hasMine: boolean
  /** The link to the next (older) page, or null on the last page. */
  olderHref: string | null
}) {
  const { writeParams } = useUrlParams()
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <section className="space-y-3" aria-label="Past digests">
      {hasMine && (
        <SegmentedControl
          label="Scopes shown"
          options={[{ value: 'mine', label: 'Mine' }, { value: 'all', label: 'All' }]}
          value={show}
          onChange={(v) =>
            writeParams((sp) => {
              sp.delete('before')
              if (v === 'all') sp.set('show', 'all')
              else sp.delete('show')
            })
          }
        />
      )}

      {rows.length === 0 ? (
        <Panel>
          <EmptyState
            kind="nothing-yet"
            message={show === 'mine' ? 'No digests for your scope yet. Choose All to see every scope.' : 'No digests in this list.'}
          />
        </Panel>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => {
            const key = rowKey(r)
            const isOpen = open.has(key)
            const panelId = `digest-${r.weekStart}-${r.scope}`
            return (
              <li key={key} data-testid="past-digest-row">
                <Panel as="div">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-sm font-semibold text-foreground">{formatDayRange(r.weekStart, addDaysPHT(r.weekStart, 6))}</span>
                    <StatusChip tone="neutral">{scopeLabel(r.scope)}</StatusChip>
                    {r.provisional && <StatusChip tone="warning">provisional</StatusChip>}
                    <span className="text-xs text-muted-foreground">
                      Prepared <PhtDateTime value={r.builtAt} preset="medium" />
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{r.subject}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => toggle(key)}
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      className={TAP_MD}
                    >
                      {isOpen ? 'Hide email' : 'View email'}
                    </Button>
                    {r.hasAttachment && (
                      <Button asChild variant="outline" className={TAP_MD}>
                        <a href={`${PAST_DIGESTS_HREF}/${r.weekStart}/${r.scope}/attachment`} target="_blank" rel="noopener" className={TAP_MD}>
                          <Download aria-hidden="true" />
                          Download attached PDF
                        </a>
                      </Button>
                    )}
                  </div>
                  {isOpen && (
                    <div id={panelId} className="mt-3">
                      <DigestEmailFrame html={r.html} title={`Email for ${r.weekStart} (${scopeLabel(r.scope)})`} />
                    </div>
                  )}
                </Panel>
              </li>
            )
          })}
        </ul>
      )}

      {olderHref && (
        <Link href={olderHref} className={`inline-flex items-center text-sm font-medium text-link hover:underline ${TAP_MD}`}>
          Older digests
        </Link>
      )}
    </section>
  )
}
