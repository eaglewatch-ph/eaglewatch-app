'use client'

import { useState, useTransition } from 'react'
import { saveIdofAccountingExtraEmails } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function countEmails(raw: string): number {
  return raw
    .split(/[,;\n]+/)
    .map((e) => e.trim())
    .filter(Boolean).length
}

export function AccountingRecipientsEditor({ initialValue }: { initialValue: string }) {
  const [value, setValue] = useState(initialValue)
  const [count, setCount] = useState(() => countEmails(initialValue))
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null)
  const [isPending, startTransition] = useTransition()

  function handleSave() {
    setStatus(null)
    startTransition(async () => {
      const result = await saveIdofAccountingExtraEmails(value)
      if (result.error) {
        setStatus({ kind: 'error', message: result.error })
        return
      }
      setCount(result.savedCount ?? countEmails(value))
      setStatus({ kind: 'ok', message: 'Saved ✓' })
    })
  }

  return (
    <details className="rounded-lg border border-gray-300 bg-white text-sm">
      <summary className="cursor-pointer select-none px-3 py-1.5 font-medium text-gray-700 hover:bg-gray-50 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
        Accounting recipients ({count})
      </summary>
      <div className="border-t border-gray-200 p-3 flex flex-col gap-2 w-full sm:w-96">
        <label htmlFor="idof-accounting-extra-emails" className="text-xs text-gray-500">
          Extra email addresses (comma-separated) for accounting staff without an app account —
          they get a copy of every IDOF accounting notice.
        </label>
        <textarea
          id="idof-accounting-extra-emails"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          rows={3}
          placeholder="accounting1@example.com, accounting2@example.com"
          className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={isPending}
            className={cn(TAP_MD, 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          >
            {isPending ? 'Saving…' : 'Save'}
          </button>
          <span
            aria-live="polite"
            className={`text-xs ${status?.kind === 'error' ? 'text-rose-600' : 'text-emerald-600'}`}
          >
            {status?.message ?? ''}
          </span>
        </div>
      </div>
    </details>
  )
}
