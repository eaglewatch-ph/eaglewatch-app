'use client'

// The generated text message of a Beyond 12 / Unmanned Post report, ready to copy or open in the phone's messaging app addressed to
// Post Deployment or Manhour. Opens by itself right after a save (?sent=1). The text is the guide's template, built on the server.

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { smsHref } from '@/lib/guard-guide/template-engine'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export type SendTextRecipient = { label: string; e164: string }

export default function SendTextCard({
  text, recipients, initiallyOpen = false,
}: {
  text: string
  recipients: SendTextRecipient[]
  initiallyOpen?: boolean
}) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  // iPhone and Android read the body separator differently; the phone's user agent is only known after mount, so the first paint
  // (and the server render) use the helper's default and the link is corrected once mounted.
  const [userAgent, setUserAgent] = useState('')
  useEffect(() => { setUserAgent(navigator.userAgent) }, [])

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied('yes')
    } catch {
      setCopied('failed')
    }
  }

  return (
    <details open={initiallyOpen} className="rounded-xl border border-gray-200 bg-white p-5" data-testid="send-text-card">
      <summary className="-my-3 cursor-pointer py-3 text-sm font-semibold text-gray-900">Text message to send</summary>
      <p className="mt-2 text-xs text-gray-500">
        Send this text to Post Deployment and Manhour within 2 hours from when the extension begins. Write &quot;To follow&quot; for anything not yet known.
      </p>
      <pre className="mt-3 whitespace-pre-wrap break-words rounded-lg bg-gray-50 p-3 text-sm text-gray-900 select-all">{text}</pre>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className={TAP_ALWAYS} onClick={() => void copy()}>
          Copy
        </Button>
        {recipients.map((r) => (
          <a
            key={r.e164}
            href={smsHref(r.e164, text, userAgent)}
            className={`inline-flex items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 ${TAP_ALWAYS}`}
          >
            Send as text to {r.label}
          </a>
        ))}
      </div>
      <p role="status" aria-live="polite" className={`mt-2 text-xs ${copied === 'failed' ? 'text-amber-700' : 'text-green-700'}`}>
        {copied === 'yes' ? 'Copied.' : copied === 'failed' ? 'Select and copy the text above.' : ''}
      </p>
    </details>
  )
}
