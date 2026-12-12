// app/dashboard/admin/notifications/settings/SettingRow.tsx
'use client'
import { useId, useState, useTransition } from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { Switch } from '@/components/ui/switch'
import { audienceLabel, targetId } from '@/lib/notifications/audience-labels'
import type { NotificationMetaRow } from '@/lib/notifications/registry-types'
import { AudienceEditor } from './AudienceEditor'
import { AudiencePreview } from './AudiencePreview'
import { updateNotificationRegistry, sendTestNotificationEmail } from './actions'
import { EmailSwitch } from './EmailSwitch'
import { VolumeEditor, humanThrottle } from './VolumeEditor'
import { getEmailControlMeta, DIGEST_KEYS } from '@/lib/notifications/email-controls-meta'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const PRIORITY_TONE: Record<string, StatusTone> = {
  critical: 'danger',
  high: 'warning',
  medium: 'info',
  low: 'neutral',
}

function priorityLabel(severity: string): string {
  return `${severity.charAt(0).toUpperCase()}${severity.slice(1)} priority`
}

/** A quiet outlined chip for a fact that is not a status (volume limits, delivery). */
function FactChip({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span className="inline-flex items-center rounded-full border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground" title={title}>
      {children}
    </span>
  )
}

export function SettingRow({ row, lastSentIso, paused, failedCount = 0, suppressedCount = 0, sent7dCount, reachesNobody = false }: { row: NotificationMetaRow; lastSentIso?: string | null; paused?: boolean; failedCount?: number; suppressedCount?: number; sent7dCount?: number; reachesNobody?: boolean }) {
  const [enablePending, startEnable] = useTransition()
  const [routePending, startRoute] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  // Send test lives here, not in the collapsible panel, so a send in flight (and its result) survives collapsing it.
  const [testMsg, setTestMsg] = useState<string | null>(null)
  const [testPending, startTest] = useTransition()
  const panelId = useId()
  const pending = enablePending || routePending
  const descriptor = getEmailControlMeta(row.source, row.key)
  const isDigest = DIGEST_KEYS.has(`${row.source}:${row.key}`)

  const addedDate = row.added_on
    ? new Date(row.added_on + 'T12:00:00Z').toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
      })
    : null

  const disabledSince = !row.enabled && row.disabled_at
    ? new Date(row.disabled_at).toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
      })
    : null

  function handleToggleEnabled() {
    setErr(null)
    startEnable(async () => {
      const r = await updateNotificationRegistry(row.source, row.key, { enabled: !row.enabled })
      if (r.error) setErr(r.error)
    })
  }

  function sendTest() {
    setTestMsg(null)
    startTest(async () => {
      const r = await sendTestNotificationEmail(row.source, row.key)
      setTestMsg(r.error ? r.error : `Test sent to ${r.sentTo}`)
    })
  }

  function handleToggleRouting() {
    setErr(null)
    startRoute(async () => {
      const r = await updateNotificationRegistry(row.source, row.key, { route_via_registry: !row.route_via_registry })
      if (r.error) setErr(r.error)
    })
  }

  const hasVolume = row.email_throttle_seconds != null || row.email_fanout_cap != null
  const Chevron = open ? ChevronDown : ChevronRight

  return (
    <div className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">

        {/* Compact row, left: name, chips, description, warnings */}
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-sm font-medium leading-tight">{row.label}</span>
            <StatusChip tone={PRIORITY_TONE[row.severity] ?? 'neutral'}>{priorityLabel(row.severity)}</StatusChip>
            <StatusChip tone="neutral">{row.action_required ? 'Action needed' : 'Info only'}</StatusChip>
            {row.mandatory && <StatusChip tone="neutral">Required</StatusChip>}
            {!row.enabled && <StatusChip tone="neutral">Off</StatusChip>}
          </div>

          {row.description && (
            <p className="break-words text-sm text-muted-foreground">{row.description}</p>
          )}

          {(failedCount > 0 || suppressedCount > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {failedCount > 0 && (
                <Link
                  href={`/dashboard/admin/notifications/email-log?status=failed&source=${encodeURIComponent(row.source)}&kind=${encodeURIComponent(row.key)}`}
                  title="Recent failed sends — click to view in the Email Activity Log"
                  className={cn(TAP_MD, 'inline-flex items-center hover:opacity-80')}
                >
                  <StatusChip tone="danger">{failedCount} failed in 24h</StatusChip>
                </Link>
              )}
              {suppressedCount > 0 && (
                <Link
                  href={`/dashboard/admin/notifications/email-log?status=suppressed&reason=${encodeURIComponent('throttled,fanout_cap,daily_reserve')}&source=${encodeURIComponent(row.source)}&kind=${encodeURIComponent(row.key)}`}
                  title="Emails held back by the volume controls in the last 24h — click to view"
                  className={cn(TAP_MD, 'inline-flex items-center hover:opacity-80')}
                >
                  <StatusChip tone="warning">{suppressedCount} held in 24h</StatusChip>
                </Link>
              )}
            </div>
          )}

          {/* Passive dead-audience warning. AudiencePreview says the same thing
              but only once expanded, which is how four training kinds stayed
              pointed at departments that do not exist for weeks. */}
          {reachesNobody && (
            <p className="flex items-start gap-1.5 text-xs font-medium text-warning-fg">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">No recipients — nobody currently matches this audience, so this notice reaches no one.</span>
            </p>
          )}

          {err && <p className="text-xs text-destructive">{err}</p>}
        </div>

        {/* Compact row, right: the two switches */}
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2 md:shrink-0 md:justify-end">
          <label className={cn(TAP_MD, 'flex items-center gap-2')}>
            <span className="text-xs text-muted-foreground">On</span>
            <Switch
              size="sm"
              className={TAP_SLOP_FIXED_MD}
              checked={row.enabled}
              disabled={pending}
              onCheckedChange={handleToggleEnabled}
              aria-label={`${row.enabled ? 'Turn off' : 'Turn on'} ${row.label}`}
            />
          </label>
          {/* Email is a first-class labeled switch with critical-confirm */}
          <EmailSwitch part="switch" row={row} descriptor={descriptor} lastSentIso={lastSentIso} paused={paused} sent7dCount={sent7dCount} />
        </div>
      </div>

      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={panelId}
        className={cn(TAP_MD, 'mt-2 inline-flex items-center gap-1 text-sm font-medium text-link hover:underline')}
      >
        <Chevron className="size-4" aria-hidden="true" />
        Edit recipients &amp; limits
      </button>

      {open && (
        <div id={panelId} className="mt-2 space-y-4 border-t pt-4">
          {/* Recipients */}
          <section className="space-y-2" aria-label="Recipients">
            <h3 className="text-xs font-medium text-muted-foreground">Recipients</h3>
            {row.audience.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {!row.route_via_registry && !row.audience.some(t => t.t === 'retain') && (
                  <span className="text-xs italic text-muted-foreground">Preview — not active:</span>
                )}
                {row.audience.map(t => (
                  <span
                    key={targetId(t)}
                    className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
                  >
                    {audienceLabel(t)}
                  </span>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <AudienceEditor source={row.source} notifKey={row.key} value={row.audience} />
              {/* Routing mode: legacy default vs registry audience */}
              <button
                disabled={pending || !row.enabled}
                onClick={handleToggleRouting}
                title={row.route_via_registry ? 'Using custom routing — click to use default recipients' : 'Using default recipients — click to apply custom routing'}
                aria-pressed={row.route_via_registry}
                className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                  row.route_via_registry ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-muted text-muted-foreground hover:border-muted-foreground')}
              >
                {row.route_via_registry ? 'Custom routing' : 'Default recipients'}
              </button>
            </div>
            <AudiencePreview source={row.source} notifKey={row.key} />
          </section>

          {/* Email limits */}
          <section className="space-y-2" aria-label="Email limits">
            <h3 className="text-xs font-medium text-muted-foreground">Email limits</h3>
            <div className="flex flex-wrap items-center gap-2">
              {/* Editor first, as in Recipients: its popover opens from the left edge, so it must not start mid-row on a phone. */}
              <VolumeEditor
                source={row.source} notifKey={row.key}
                throttleSeconds={row.email_throttle_seconds ?? null}
                fanoutCap={row.email_fanout_cap ?? null}
                emailChannelOn={row.channels.includes('email')}
                isDigest={isDigest}
                digestCadence={row.email_digest_cadence ?? null}
                cadenceOptions={descriptor?.cadenceOptions}
              />
              {hasVolume && (
                <FactChip title="Email volume controls are set for this kind">
                  {row.email_throttle_seconds != null && `≤1/${humanThrottle(row.email_throttle_seconds)} each`}
                  {row.email_throttle_seconds != null && row.email_fanout_cap != null && ' · '}
                  {row.email_fanout_cap != null && `cap ${row.email_fanout_cap}`}
                </FactChip>
              )}
              {isDigest && row.email_digest_cadence && (
                <FactChip title="Digest cadence override is set for this kind">digest: {row.email_digest_cadence}</FactChip>
              )}
            </div>
          </section>

          {/* Delivery details and dates */}
          <section className="space-y-2" aria-label="Delivery">
            <h3 className="text-xs font-medium text-muted-foreground">Delivery</h3>
            <div className="flex flex-wrap items-center gap-2">
              {/* In-app is always on — shown as a static baseline chip */}
              {row.channels.includes('in_app') && <FactChip title="In-app is always on">In-app</FactChip>}
              {disabledSince && <FactChip>Turned off since {disabledSince}</FactChip>}
              {addedDate && <span className="text-xs text-muted-foreground">Added {addedDate}</span>}
            </div>
            <EmailSwitch part="details" row={row} descriptor={descriptor} lastSentIso={lastSentIso} paused={paused} sent7dCount={sent7dCount} test={{ pending: testPending, message: testMsg, send: sendTest }} />
          </section>
        </div>
      )}
    </div>
  )
}
