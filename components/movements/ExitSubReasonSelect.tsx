'use client'

// components/movements/ExitSubReasonSelect.tsx
//
// Shared "Exit sub-reason" select for terminal-exit movements — rendered by
// the quick-file generic branch (resigned / dismissed / backout) and by the
// detail-page editor (those three + awol_permanent, whose auto-filed row only
// ever gets a sub-reason here). Optional on purpose: filing must never block
// on information the admin doesn't have yet — the exit interview usually
// happens after the movement is filed.

import { useId } from 'react'
import { EXIT_SUB_REASON_GROUPS, EXIT_SUB_REASON_LABEL } from '@/lib/movements/labels'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

export default function ExitSubReasonSelect({
  value,
  onChange,
  disabled,
}: {
  /** Canonical sub-reason key, or '' for "not captured". */
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const selectId = useId()
  return (
    <div>
      <label htmlFor={selectId} className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
        Exit Sub-Reason
      </label>
      <select
        id={selectId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className={`w-full rounded border-gray-300 text-base md:text-sm disabled:opacity-60 ${TAP_SELECT_MD}`}
      >
        <option value="">— Not captured —</option>
        {EXIT_SUB_REASON_GROUPS.map(g => (
          <optgroup key={g.label} label={g.label}>
            {g.keys.map(k => (
              <option key={k} value={k}>{EXIT_SUB_REASON_LABEL[k]}</option>
            ))}
          </optgroup>
        ))}
      </select>
      <p className="mt-1 text-[11px] text-gray-400">
        Optional — feeds the Experience page&rsquo;s exit analytics. Pick &ldquo;Other&rdquo; and
        describe in Notes if nothing fits; it can be added or corrected later from the
        movement&rsquo;s detail page.
      </p>
    </div>
  )
}
