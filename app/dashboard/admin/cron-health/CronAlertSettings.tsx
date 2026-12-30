'use client'

import { useEffect, useState, useTransition } from 'react'
import { saveCronHealthSettings, sendTestCronAlert, snoozeCronAlert } from './actions'
import { MAX_STALE_HOURS, minStaleHours, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, MIN_ESCALATION_HOURS, MAX_ESCALATION_HOURS } from '@/lib/cron-health/settings'
import { CRON_AUDIENCE_PRESET_KEYS, CRON_AUDIENCE_PRESET_LABELS } from '@/lib/cron-health/audiences'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export type CronSettingRow = {
  key: string
  label: string
  mode: 'heartbeat' | 'pg_cron'
  staleHours: number
  defaultStaleHours: number
  failStreak: number
  enabled: boolean
  channels: string
  audience: string
  snoozedUntil: string
}

// Internal editable row: thresholds held as strings so partial typing works.
type EditRow = Omit<CronSettingRow, 'staleHours' | 'failStreak'> & { staleHours: string; failStreak: string }

function SnoozeCell({
  row,
  mounted,
  disabled,
  onSnooze,
}: {
  row: EditRow
  mounted: boolean
  disabled: boolean
  onSnooze: (row: EditRow, hours: number) => void
}) {
  // `mounted` gate: this comparison uses Date.now(), so if a snooze lapses
  // between server render and client hydration (or clocks differ) SSR and the
  // first client render would disagree → React hydration error #418. Both
  // renders show the un-snoozed appearance; the snoozed subtext appears after mount.
  const snoozed = mounted && row.snoozedUntil !== '' && Date.parse(row.snoozedUntil) > Date.now()
  return (
    <div>
      <select
        value="" disabled={disabled}
        onChange={(e) => { if (e.target.value !== '') onSnooze(row, Number(e.target.value)) }}
        className={cn(TAP_SELECT_MD, "rounded border border-gray-300 px-2 py-1 text-base md:text-sm")}
        aria-label={`${row.label} snooze alerts`}
      >
        <option value="">{snoozed ? 'Snoozed…' : 'Snooze…'}</option>
        <option value="1">1 hour</option>
        <option value="4">4 hours</option>
        <option value="8">8 hours</option>
        <option value="24">24 hours</option>
        <option value="72">3 days</option>
        {snoozed && <option value="0">Clear snooze</option>}
      </select>
      {snoozed && (
        <div className="mt-1 text-[11px] text-amber-700">Until <PhtDateTime value={row.snoozedUntil} preset="monthDay" /></div>
      )}
    </div>
  )
}

export default function CronAlertSettings({
  initial,
  canEdit,
}: {
  initial: { crons: CronSettingRow[]; masterEnabled: boolean; retentionDays: number; escalationHours: number }
  canEdit: boolean
}) {
  const [masterEnabled, setMasterEnabled] = useState(initial.masterEnabled)
  const [retentionDays, setRetentionDays] = useState(String(initial.retentionDays))
  const [escalationHours, setEscalationHours] = useState(String(initial.escalationHours))
  const [rows, setRows] = useState<EditRow[]>(
    initial.crons.map((c) => ({ ...c, staleHours: String(c.staleHours), failStreak: String(c.failStreak) })),
  )
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [pending, start] = useTransition()
  // SSR/hydration determinism: snooze state depends on Date.now(); render it
  // only after mount so server + first client render always match (see SnoozeCell).
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  function patch(key: string, next: Partial<EditRow>) {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...next } : r)))
  }

  function onSave() {
    setMsg(null)
    start(async () => {
      const res = await saveCronHealthSettings({
        masterEnabled,
        // Blank field ⇒ NaN sentinel so the server's parseRetentionDays falls back
        // to the default (30), not the clamp floor (Number('') is 0 ⇒ would clamp to 8).
        retentionDays: retentionDays.trim() === '' ? NaN : Number(retentionDays),
        // Same NaN-sentinel rationale as retentionDays above: blank field ⇒ NaN
        // so the server's parseEscalationHours falls back to the default (6),
        // not the clamp floor (Number('') is 0 ⇒ would clamp to 1).
        escalationHours: escalationHours.trim() === '' ? NaN : Number(escalationHours),
        crons: rows.map((r) => ({
          key: r.key,
          staleHours: Number(r.staleHours),
          failStreak: Number(r.failStreak),
          enabled: r.enabled,
          channels: r.channels,
          audience: r.audience,
        })),
      })
      if ('error' in res) {
        setMsg({ kind: 'err', text: res.error })
      } else {
        // Reflect the normalized (clamped) values the server actually stored.
        const echo = new Map(res.crons.map((c) => [c.key, c]))
        setRows((rs) =>
          rs.map((r) => {
            const e = echo.get(r.key)
            return e
              ? { ...r, staleHours: String(e.staleHours), failStreak: String(e.failStreak), enabled: e.enabled, channels: e.channels, audience: e.audience }
              : r
          }),
        )
        setRetentionDays(String(res.retentionDays))
        setEscalationHours(String(res.escalationHours))
        setMsg({ kind: 'ok', text: 'Saved.' })
      }
    })
  }

  function onTest(row: EditRow) {
    setMsg(null)
    start(async () => {
      const res = await sendTestCronAlert({ key: row.key, channels: row.channels, audience: row.audience })
      setMsg(
        'error' in res
          ? { kind: 'err', text: res.error }
          : { kind: 'ok', text: `Test alert sent for ${row.label}. Check the admin inbox (and email, if that channel is on).` },
      )
    })
  }

  function onSnooze(row: EditRow, hours: number) {
    setMsg(null)
    start(async () => {
      const res = await snoozeCronAlert({ key: row.key, hours })
      if ('error' in res) {
        setMsg({ kind: 'err', text: res.error })
      } else {
        patch(row.key, { snoozedUntil: res.snoozedUntil ?? '' })
        setMsg({
          kind: 'ok',
          text: hours > 0
            ? `${row.label} alerts snoozed until ${res.snoozedUntil ? formatPhtDateTime(res.snoozedUntil, 'monthDay') : ''}.`
            : `${row.label} snooze cleared.`,
        })
      }
    })
  }

  const th = 'text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500'

  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-800">Alert settings</h2>
        <label className={cn(TAP_MD, "flex items-center gap-2 text-sm text-gray-700")}>
          {/* tap-ok: native checkbox, wrapping <label> above already carries TAP_MD */}
          <input
            type="checkbox"
            checked={masterEnabled}
            disabled={!canEdit || pending}
            onChange={(e) => setMasterEnabled(e.target.checked)}
            className="h-4 w-4 rounded border-gray-300"
          />
          Cron health alerts {masterEnabled ? 'on' : 'off'}
        </label>
      </div>
      <p className="text-xs text-gray-500">
        When a monitored job stalls, its runs keep failing, or it stops running entirely, admins get an
        inbox notification + email. The master switch silences everything; each job also has its own stale
        window, failure threshold, mute, alert channels, and email audience. <strong>Note:</strong> the
        email audience narrows who is <em>emailed</em> — the in-app alert is always visible to all admins.
        Choosing a department audience emails that department's admins plus the owner only — a manager
        outside that department (including you) won't be emailed for that job.
      </p>

      <div className="flex items-center gap-2 text-sm text-gray-700">
        <label htmlFor="cron-retention" className="font-medium">Run-history retention</label>
        <input
          id="cron-retention" type="number" min={MIN_RETENTION_DAYS} max={MAX_RETENTION_DAYS}
          value={retentionDays} disabled={!canEdit || pending}
          onChange={(e) => setRetentionDays(e.target.value)}
          className={cn(TAP_MD, "w-20 rounded border border-gray-300 px-2 py-1 text-base md:text-sm tabular-nums")}
        />
        <span className="text-gray-500">days</span>
        <span className="text-[11px] text-gray-400">(how long pg_cron run history is kept; minimum {MIN_RETENTION_DAYS} days)</span>
      </div>

      <div className="flex items-center gap-2 text-sm text-gray-700">
        <label htmlFor="cron-escalation-hours" className="font-medium">Escalate unacknowledged alerts after</label>
        <input
          id="cron-escalation-hours" type="number" min={MIN_ESCALATION_HOURS} max={MAX_ESCALATION_HOURS}
          value={escalationHours} disabled={!canEdit || pending}
          onChange={(e) => setEscalationHours(e.target.value)}
          className={cn(TAP_MD, "w-20 rounded border border-gray-300 px-2 py-1 text-base md:text-sm tabular-nums")}
        />
        <span className="text-gray-500">hours</span>
        <span className="text-[11px] text-gray-400">
          (if a cron alert sits unacknowledged in the admin inbox this long, a louder escalation goes to the owner + department managers)
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-[1100px] w-full text-sm">
          <thead className="bg-gray-50 border-y border-gray-200">
            <tr>
              <th className={th}>Job</th>
              <th className={th}>Stale window (hours)</th>
              <th className={th}>Consecutive failures</th>
              <th className={th}>Channels</th>
              <th className={th}>Email audience</th>
              <th className={th}>Alerts</th>
              <th className={th}>Snooze</th>
              <th className={th}>Test</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((r) => {
              const minStale = minStaleHours(r.defaultStaleHours)
              const staleTooLow = minStale > 1 && r.staleHours.trim() !== '' && Math.round(Number(r.staleHours)) < minStale
              const staleNoteId = `cron-stale-note-${r.key}`
              return (
              <tr key={r.key} className="align-middle">
                <td className="px-3 py-2">
                  <div className="text-sm text-gray-800">{r.label}</div>
                  <div className="text-[11px] text-gray-400">{r.mode === 'pg_cron' ? 'pg_cron' : 'Vercel cron'}</div>
                </td>
                <td className="px-3 py-2">
                  <input
                    type="number" min={minStale} max={MAX_STALE_HOURS} value={r.staleHours} disabled={!canEdit || pending}
                    onChange={(e) => patch(r.key, { staleHours: e.target.value })}
                    className={cn(TAP_MD, "w-24 rounded border border-gray-300 px-2 py-1 text-base md:text-sm tabular-nums")}
                    aria-label={`${r.label} stale window in hours`}
                    aria-describedby={staleTooLow ? staleNoteId : undefined}
                  />
                  {staleTooLow && (
                    <div id={staleNoteId} className="mt-1 text-xs text-amber-700">
                      This job runs monthly, so the window must be {minStale} to {MAX_STALE_HOURS} hours. A lower number is saved as {r.defaultStaleHours}.
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">
                  <input
                    type="number" min={1} max={10} value={r.failStreak} disabled={!canEdit || pending}
                    onChange={(e) => patch(r.key, { failStreak: e.target.value })}
                    className={cn(TAP_MD, "w-24 rounded border border-gray-300 px-2 py-1 text-base md:text-sm tabular-nums")}
                    aria-label={`${r.label} consecutive-failure threshold`}
                  />
                </td>
                <td className="px-3 py-2">
                  <select
                    value={r.channels} disabled={!canEdit || pending}
                    onChange={(e) => patch(r.key, { channels: e.target.value })}
                    className={cn(TAP_SELECT_MD, "rounded border border-gray-300 px-2 py-1 text-base md:text-sm")}
                    aria-label={`${r.label} alert channels`}
                  >
                    <option value="">Default (in-app + email)</option>
                    <option value="in_app">In-app only</option>
                    <option value="email">Email only</option>
                    <option value="in_app,email">In-app + email</option>
                  </select>
                </td>
                <td className="px-3 py-2">
                  <select
                    value={r.audience} disabled={!canEdit || pending}
                    onChange={(e) => patch(r.key, { audience: e.target.value })}
                    className={cn(TAP_SELECT_MD, "rounded border border-gray-300 px-2 py-1 text-base md:text-sm")}
                    aria-label={`${r.label} email audience`}
                  >
                    <option value="">Default (owner + dept managers)</option>
                    {CRON_AUDIENCE_PRESET_KEYS.map((k) => (
                      <option key={k} value={k}>{CRON_AUDIENCE_PRESET_LABELS[k]}</option>
                    ))}
                  </select>
                  {r.audience !== '' && (
                    <div className="mt-1 text-[11px] text-amber-700">
                      {r.audience === 'owner_only'
                        ? 'Only the owner is emailed.'
                        : 'Only these admins + owner are emailed — other managers won’t be.'}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">
                  <label className={cn(TAP_MD, "flex items-center gap-2 text-xs text-gray-700")}>
                  {/* tap-ok: native checkbox, wrapping <label> above already carries TAP_MD */}
                    <input
                      type="checkbox" checked={r.enabled} disabled={!canEdit || pending}
                      onChange={(e) => patch(r.key, { enabled: e.target.checked })}
                      className="h-4 w-4 rounded border-gray-300"
                    />
                    {r.enabled ? 'On' : 'Muted'}
                  </label>
                </td>
                <td className="px-3 py-2">
                  <SnoozeCell row={r} mounted={mounted} disabled={!canEdit || pending} onSnooze={onSnooze} />
                </td>
                <td className="px-3 py-2">
                  {canEdit && (
                    <button
                      type="button" onClick={() => onTest(r)} disabled={pending}
                      className={cn(TAP_MD, "rounded border border-gray-300 text-gray-700 text-xs px-2 py-1 hover:bg-gray-50 disabled:opacity-50")}
                      title="Send a test alert routed through this job's currently-selected channels/audience (uses what's shown here, save not required)"
                    >
                      Send test
                    </button>
                  )}
                </td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="flex items-center gap-4">
        {canEdit && (
          <button
            type="button" onClick={onSave} disabled={pending}
            className={cn(TAP_MD, "rounded bg-gray-900 text-white text-sm px-3 py-1.5 disabled:opacity-50")}
          >
            {pending ? 'Saving…' : 'Save'}
          </button>
        )}
        {msg && (
          <span className={`text-xs ${msg.kind === 'ok' ? 'text-emerald-700' : 'text-rose-700'}`}>{msg.text}</span>
        )}
      </div>
      {!canEdit && (
        <p className="text-[11px] text-gray-400">Only Super Admins and Department Managers can change these.</p>
      )}
    </div>
  )
}
