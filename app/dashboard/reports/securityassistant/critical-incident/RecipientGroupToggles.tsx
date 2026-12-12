'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  buildIncidentRecipients,
  FIXED_CHANNEL,
  GROUP_DISPLAY_ORDER,
  type AutoGroupKey,
  type RecipientChannel,
  type RecipientPrefs,
  type FixLinkKey,
} from '@/lib/reports/incident-recipients'
import BounceCheckFailedNote from '@/components/reports/BounceCheckFailedNote'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

export interface RecipientGroupData {
  detachmentEmail: string | null
  clientRecipients: string[]
  clientCc: string[]
  clientBcc: string[]
  saOps: string[]
  invalid: { key: AutoGroupKey; email: string }[]
  bounced: { email: string; occurredAt: string; reason: string | null }[]
  /** The bounce lookup errored: `bounced` is empty because it could not be checked. */
  bounceCheckFailed?: boolean
}

/** Short en-PH / Asia/Manila date, for the "hard-bounced <date>" badge. */
function fmtWarnDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
}

const ROW_LABELS: Record<AutoGroupKey, string> = {
  sa_ops: 'Reporting SA + ops mailbox',
  client_recipients: 'Client recipients (site / inherited)',
  client_cc: 'Client CC (standing)',
  client_bcc: 'Client BCC (standing)',
  detachment_email: 'Detachment email',
}

// Ordering comes from the shared GROUP_DISPLAY_ORDER so this modal and the
// bulk send modal (IncidentDashboard.tsx) can't drift apart again.
const ROWS: { key: AutoGroupKey; label: string }[] = GROUP_DISPLAY_ORDER.map((key) => ({
  key,
  label: ROW_LABELS[key],
}))

export default function RecipientGroupToggles({
  data,
  initialPrefs,
  manualTo,
  manualCc,
  manualBcc,
  fixLinks,
  onPreviewChange,
  onPrefsChange,
}: {
  data: RecipientGroupData
  initialPrefs: RecipientPrefs
  /** live value of the manual To textarea (raw string), for the preview */
  manualTo: string
  /** live value of the manual CC textarea (raw string), for the preview */
  manualCc: string
  /** live value of the manual BCC textarea (raw string), for the preview */
  manualBcc: string
  /** deep-links to fix a wrong/missing address, per category */
  fixLinks: Partial<Record<FixLinkKey, string>>
  /** notifies the parent of the current final-To count (for disabling the submit button) */
  onPreviewChange?: (finalToCount: number) => void
  /** notifies the parent of the current group toggles, so the "Preview email"
   *  dialog renders what is toggled RIGHT NOW rather than the saved defaults.
   *  Pass a stable callback (a setState setter) — it is an effect dependency. */
  onPrefsChange?: (prefs: RecipientPrefs) => void
}) {
  const [prefs, setPrefs] = useState<RecipientPrefs>(initialPrefs)

  const emailsFor = (key: AutoGroupKey): string[] =>
    key === 'sa_ops' ? data.saOps
    : key === 'client_recipients' ? data.clientRecipients
    : key === 'client_cc' ? data.clientCc
    : key === 'client_bcc' ? data.clientBcc
    : data.detachmentEmail ? [data.detachmentEmail] : []

  const invalidFor = (key: AutoGroupKey) => data.invalid.filter((i) => i.key === key)

  const bouncedFor = (emails: string[]) => {
    const set = new Set(emails.map((e) => e.toLowerCase()))
    return data.bounced.filter((b) => set.has(b.email))
  }

  const preview = useMemo(() => {
    return buildIncidentRecipients({
      toRaw: manualTo,
      ccRaw: manualCc,
      bccRaw: manualBcc,
      autoGroups: ROWS.map((r) => ({
        key: r.key,
        emails: emailsFor(r.key),
        include: prefs[r.key].include,
        channel: prefs[r.key].channel,
      })),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualTo, manualCc, manualBcc, prefs, data])

  useEffect(() => {
    onPreviewChange?.(preview.to.length)
  }, [preview.to.length, onPreviewChange])

  useEffect(() => {
    onPrefsChange?.(prefs)
  }, [prefs, onPrefsChange])

  const set = (key: AutoGroupKey, patch: Partial<{ include: boolean; channel: RecipientChannel }>) =>
    setPrefs((p) => ({ ...p, [key]: { ...p[key], ...patch } }))

  return (
    <div className="space-y-2">
      {ROWS.map(({ key, label }) => {
        const emails = emailsFor(key)
        const invalid = invalidFor(key)
        const bounced = bouncedFor(emails)
        const empty = emails.length === 0 && invalid.length === 0
        const checked = prefs[key].include && !empty
        return (
          <div key={key} className="rounded-md border border-gray-200 bg-gray-50 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <label className={`flex items-center gap-2 text-sm cursor-pointer ${TAP_ALWAYS} ${empty ? 'opacity-50 cursor-not-allowed' : ''}`}>
                <input
                  type="checkbox"
                  className="sr-only peer"
                  checked={checked}
                  disabled={empty}
                  onChange={(e) => set(key, { include: e.target.checked })}
                />
                <span aria-hidden="true" className={`flex-shrink-0 w-4 h-4 rounded border flex items-center justify-center transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-1 ${
                  checked ? 'bg-blue-600 border-blue-600' : 'border-gray-300 bg-white'
                }`}>
                  {checked && (
                    <svg className="w-2.5 h-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </span>
                <span className="font-medium text-gray-800">{label}</span>
              </label>
              {(() => {
                const fixed = FIXED_CHANNEL[key]
                if (!fixed) {
                  return (
                    <select
                      className={`text-base border-gray-300 rounded disabled:opacity-50 ${TAP_SELECT_ALWAYS}`}
                      value={prefs[key].channel}
                      disabled={empty || !prefs[key].include}
                      onChange={(e) => set(key, { channel: e.target.value as RecipientChannel })}
                      aria-label={`${label} channel`}
                    >
                      <option value="to">To</option>
                      <option value="cc">CC</option>
                    </select>
                  )
                }
                return (
                  <span
                    className={`text-xs font-medium uppercase tracking-wide text-gray-500 border border-gray-300 rounded px-1.5 py-0.5${empty || !prefs[key].include ? ' opacity-50' : ''}`}
                    aria-label={`${label} channel: ${fixed.toUpperCase()}`}
                    title={key === 'client_bcc'
                      ? 'Blind-copied — hidden from everyone else on the email'
                      : 'Copied — visible to all recipients'}
                  >
                    {fixed}
                  </span>
                )
              })()}
            </div>
            <div className="mt-1 pl-6 text-xs text-gray-600">
              {empty && (
                <span className="text-gray-400">
                  none on file
                  {fixLinks[key as FixLinkKey] && (
                    <>
                      {' — '}
                      {/* tap-ok: bare inline prose link mid-sentence — growing it breaks the line box */}
                      <a
                        className="text-blue-600 underline"
                        href={fixLinks[key as FixLinkKey]}
                      >
                        {key === 'detachment_email' ? 'add email' : 'add recipients'}
                      </a>
                    </>
                  )}
                </span>
              )}
              {emails.length > 0 && <span>{emails.join(', ')}</span>}
              {invalid.map((iv) => (
                <span key={iv.email} className="ml-1 inline-flex items-center gap-1 text-amber-700">
                  ⚠ {iv.email} (invalid — excluded)
                  {/* tap-ok: bare inline prose link mid-sentence — growing it breaks the line box */}
                  {fixLinks[key as FixLinkKey] && (
                    <a className="underline" href={fixLinks[key as FixLinkKey]}>
                      fix
                    </a>
                  )}
                </span>
              ))}
              {bounced.map((b) => (
                <span key={b.email} className="ml-1 inline-flex items-center gap-1 text-red-700">
                  ⚠ {b.email} hard-bounced {fmtWarnDate(b.occurredAt)}
                  {/* tap-ok: bare inline prose link mid-sentence — growing it breaks the line box */}
                  {fixLinks[key as FixLinkKey] && (
                    <a className="underline" href={fixLinks[key as FixLinkKey]}>
                      fix
                    </a>
                  )}
                </span>
              ))}
            </div>
            {/* Hidden mirror inputs so the server always receives explicit values.
                Emit the user's INTENT (prefs.include), not the effective checkbox state —
                an empty group ("none on file") still persists include:true so it re-seeds
                checked on the next incident that does have addresses. */}
            <input type="hidden" name={`include_${key}`} value={String(prefs[key].include)} />
            <input type="hidden" name={`${key}_channel`} value={prefs[key].channel} />
          </div>
        )
      })}

      <div className="rounded-md bg-blue-50 border border-blue-200 px-2.5 py-2 text-xs text-blue-900">
        <div>
          <span className="font-semibold">This email will go to (To):</span>{' '}
          {preview.to.length > 0 ? preview.to.join(', ') : <span className="text-blue-700">— nobody yet —</span>}
        </div>
        {preview.cc.length > 0 && (
          <div className="mt-0.5">
            <span className="font-semibold">CC:</span> {preview.cc.join(', ')}
          </div>
        )}
        {preview.bcc.length > 0 && (
          <div className="mt-0.5">
            <span className="font-semibold">BCC:</span> {preview.bcc.join(', ')}
          </div>
        )}
      </div>
      {data.bounceCheckFailed && <BounceCheckFailedNote />}
    </div>
  )
}
