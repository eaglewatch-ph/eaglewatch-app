'use client'

// Test send (plan Task 13): runs the classifier and the AI pre-send for the chosen reports, then posts them to the EagleWatch TEST
// form only. A test send never changes a report's delivery state and never touches McDo's form.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { testSend } from './actions'
import { HOLD_LABELS } from './hold-labels'
import { useRunner } from './useRunner'
import { MAX_TEST_ROWS_UI } from './validate'
import type { TestSendData, TestSendStatus } from './types'

const STATUS_TEXT: Record<TestSendStatus, string> = {
  sent: 'Received by the test form',
  rejected: 'Test form rejected it',
  form_closed: 'Test form is closed',
  throttled: 'Test form asked us to slow down',
  network: 'Could not reach the test form',
  uncertain: 'No clear answer from the test form',
  held: 'Not sendable (held)',
  skipped_repeat: 'Would be skipped as a repeat',
  skipped_franchise: 'Franchise store: never sent',
  not_eligible: 'Not eligible',
  not_found: 'Not in the sending list',
  refused: 'The database refused the test attempt',
  not_run: 'Not run (an earlier one failed)',
}

export default function TestSendPanel({ testReady, canEdit }: { testReady: boolean; canEdit: boolean }) {
  const { busy, run } = useRunner('Test send', 'sent to the test form', 'mcdo-uir-stats:test-send')
  const [mode, setMode] = useState<'next' | 'ids'>('next')
  const [nextN, setNextN] = useState('3')
  const [idsText, setIdsText] = useState('')
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<TestSendData | null>(null)

  const ids = idsText.split(/[\s,]+/).filter(Boolean)
  const count = mode === 'next' ? Number(nextN) : ids.length
  const valid = Number.isInteger(count) && count >= 1 && count <= MAX_TEST_ROWS_UI

  async function go() {
    const res = await run('test', () => (mode === 'next' ? testSend({ nextN: Number(nextN) }) : testSend({ uirIds: ids })), 'Test send finished.', { revalidates: false })
    setOpen(false)
    if (res) setResult(res.data)
  }

  return (
    <section aria-labelledby="mcdo-test-h" className="rounded-lg border border-gray-200 bg-white p-4">
      <h2 id="mcdo-test-h" className="text-base font-semibold text-gray-900">Test send</h2>
      <p className="mt-1 text-sm text-gray-600">
        Sends the chosen reports to the EagleWatch test form, never to McDo. Test sends are labelled &quot;Test send - not in McDo&apos;s form&quot;, are not counted anywhere and do not change a report&apos;s status.
        The AI fixes apply to the real UIR text, and the test responses should be deleted from the test form after checking.
      </p>
      {!testReady ? (
        <p role="note" className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">Save a test form address, read it and approve its definition first (Form definition card).</p>
      ) : null}
      <fieldset className="mt-3 flex flex-wrap items-end gap-4" disabled={!canEdit || !testReady || busy !== null}>
        <legend className="sr-only">Which reports to test</legend>
        <label className="flex items-center gap-1 text-sm"><input type="radio" name="mcdo-test-mode" checked={mode === 'next'} onChange={() => setMode('next')} /> The next</label>
        <input aria-label="How many of the next reports" className="w-16 rounded-md border border-gray-300 px-2 py-1 text-sm" inputMode="numeric" value={nextN} onChange={(e) => setNextN(e.target.value)} disabled={mode !== 'next'} />
        <label className="flex items-center gap-1 text-sm"><input type="radio" name="mcdo-test-mode" checked={mode === 'ids'} onChange={() => setMode('ids')} /> These report ids</label>
        <textarea aria-label="Report ids, one per line" className="min-h-16 min-w-[20rem] flex-1 rounded-md border border-gray-300 px-2 py-1 font-mono text-xs" value={idsText} onChange={(e) => setIdsText(e.target.value)} disabled={mode !== 'ids'} />
        <Button type="button" disabled={!valid} onClick={() => setOpen(true)}>{busy ? 'Testing…' : 'Run test send'}</Button>
      </fieldset>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} pending={busy !== null} title="Run the test send?" confirmLabel="Run test send" pendingLabel="Testing…"
        description={`This posts ${valid ? count : 'the chosen'} report${count === 1 ? '' : 's'} to the test form only. The AI may tidy their text, and that fix is kept on the real report.`}
        onConfirm={() => void go()}
      />
      {result ? (
        <div className="mt-4" aria-live="polite">
          <p className="text-sm font-medium text-gray-800">{result.note}</p>
          {result.prepNotes.map((n) => <p key={n} className="mt-1 text-sm text-gray-600">{n}</p>)}
          <ul className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200">
            {result.results.map((r) => (
              <li key={r.uirId} className="px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-x-3">
                  <a className="font-mono text-xs text-blue-700 hover:underline" href={`/dashboard/reports/securityassistant/uir/${r.uirId}`}>{r.uirId.slice(0, 8)}</a>
                  <span className="font-medium">{STATUS_TEXT[r.status]}</span>
                  {r.receiptId ? <span className="text-gray-600">Test receipt {r.receiptId}</span> : null}
                  {r.holds?.length ? <span className="text-amber-800">{r.holds.map((h) => HOLD_LABELS[h]).join(', ')}</span> : null}
                </div>
                {r.payload ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs text-gray-600">Answers sent to the test form ({r.payload.length})</summary>
                    <dl className="mt-1 grid grid-cols-[minmax(10rem,16rem)_1fr] gap-x-3 gap-y-0.5 text-xs">
                      {r.payload.map((p) => (<div key={p.question} className="contents"><dt className="text-gray-500">{p.question}</dt><dd className="whitespace-pre-wrap break-words text-gray-900">{p.answer}</dd></div>))}
                    </dl>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
