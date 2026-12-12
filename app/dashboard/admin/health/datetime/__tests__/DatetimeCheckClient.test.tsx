// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import { dedupeIntegration } from '@sentry/core'
import { DatetimeCheckClient } from '../DatetimeCheckClient'
import { serverRows } from '@/lib/datetime/check-cases'

// A Sentry client double that mirrors @sentry/core 10.52.0: `on('afterSendEvent', cb)` returns an
// unsubscribe fn; the SDK emits it for EVERY send (client.js:491), incl. offline-queued/rejected ({}).
const sentry = vi.hoisted(() => ({
  loadSentry: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(),
  getClient: vi.fn(),
  getDsn: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  listeners: [] as Array<(event: { event_id?: string }, resp: { statusCode?: number }) => void>,
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ loadSentry: sentry.loadSentry }))

const ID = 'abcd1234ef567890'
const FAILED = "Couldn't reach Sentry — check the connection and tap again."
const UNCONFIGURED = "Sentry isn't configured on this site."
const UNCONFIRMED = "Couldn't confirm delivery — it may still arrive later. Tap to send again."
const client = () => ({ getDsn: sentry.getDsn, on: sentry.on })
const sdk = () => ({ captureException: sentry.captureException, flush: sentry.flush, getClient: sentry.getClient })
/** Deliver the SDK's afterSendEvent to every live listener (what client.js:491 does). */
const emit = (event_id: string | undefined, resp: { statusCode?: number }) => act(async () => { for (const l of [...sentry.listeners]) l({ event_id }, resp) })

beforeEach(() => {
  sentry.listeners.length = 0
  sentry.off.mockReset()
  sentry.on.mockReset().mockImplementation((_hook: string, cb: (typeof sentry.listeners)[number]) => {
    sentry.listeners.push(cb)
    return () => { sentry.off(); const i = sentry.listeners.indexOf(cb); if (i >= 0) sentry.listeners.splice(i, 1) }
  })
  sentry.getDsn.mockReset().mockReturnValue({ host: 'ingest.example' })
  sentry.getClient.mockReset().mockImplementation(client)
  sentry.loadSentry.mockReset().mockImplementation(async () => sdk())
  sentry.captureException.mockReset().mockReturnValue(ID)
  sentry.flush.mockReset().mockResolvedValue(true)
})
afterEach(() => { vi.useRealTimers() })

async function ready() {
  render(<DatetimeCheckClient rows={serverRows()} />)
  await waitFor(() => expect(screen.getByTestId('dt-summary').textContent).toMatch(/^All \d+ match/))
  return screen.getByRole('button') as HTMLButtonElement
}

describe('DatetimeCheckClient', () => {
  it('never formats during SSR: every row\'s browser cell is "…"', () => {
    const rows = serverRows()
    const html = renderToString(<DatetimeCheckClient rows={rows} />)
    // toContain('…') alone is satisfied by the "Checking…" summary — count the per-row cells instead
    expect(html.match(/<td>…<\/td>/g)?.length).toBe(rows.length)
    expect(html).not.toContain('✓')
    expect(html).not.toContain('✗')
  })
  it('a11y (matches peers): scoped column headers, a polite status summary, glyphs with accessible text', async () => {
    const { container } = render(<DatetimeCheckClient rows={serverRows()} />)
    // peers: PostsVsIdofTable.tsx:289 / SaWorkloadTable.tsx:95 — <th scope="col">, empty header carries sr-only text
    const ths = [...container.querySelectorAll('th')]
    expect(ths.length).toBe(4)
    for (const th of ths) expect(th.getAttribute('scope')).toBe('col')
    expect(ths[3].querySelector('.sr-only')?.textContent).toBe('Match')
    // peers: IdofMatchPreview.tsx:16 / DetachmentForm.tsx:882 — role="status" aria-live="polite"
    const summary = screen.getByTestId('dt-summary')
    expect(summary.getAttribute('role')).toBe('status')
    expect(summary.getAttribute('aria-live')).toBe('polite')
    await waitFor(() => expect(summary.textContent).toMatch(/^All \d+ match/))
    // peers: DriftBadge.tsx:23 (aria-hidden glyph) + MissingByDetachmentTable.tsx:149 (sr-only text)
    const cell = container.querySelector('tbody tr td:last-child')!
    expect(cell.querySelector('[aria-hidden="true"]')?.textContent).toBe('✓')
    expect(cell.querySelector('.sr-only')?.textContent).toBe('Match')
  })
  it('the key/value list uses a valid Tailwind 4 grid template (underscore, not comma)', () => {
    const src = readFileSync(join(__dirname, '..', 'DatetimeCheckClient.tsx'), 'utf8')
    expect(src).toContain('grid-cols-[auto_1fr]')
    expect(src).not.toContain('grid-cols-[auto,1fr]')
  })
  it('after mount: every row ✓ in this (Node/jsdom) engine, plus UA and zone', async () => {
    render(<DatetimeCheckClient rows={serverRows()} />)
    await waitFor(() => expect(screen.getByTestId('dt-summary').textContent).toMatch(/^All \d+ match/))
    expect(screen.getByTestId('dt-ua').textContent).not.toBe('')
  })
  it('a server string the browser does not reproduce shows ✗ with both strings', async () => {
    const rows = serverRows().slice(0, 1).map((r) => ({ ...r, server: r.server + ' (tampered)' }))
    render(<DatetimeCheckClient rows={rows} />)
    await waitFor(() => expect(screen.getByTestId('dt-summary').textContent).toMatch(/1 of 1 differ/))
    expect(screen.getByText(/\(tampered\)/)).toBeTruthy()
  })

  describe('Send result to Sentry: sent only on a 2xx for THIS event', () => {
    const clickAndWaitForCapture = async (btn: HTMLButtonElement) => {
      fireEvent.click(btn)
      await waitFor(() => expect(sentry.captureException).toHaveBeenCalled())
    }
    it('(a) a 200 for this event → sent: label with the event id, button disabled, tags/extra captured, listener removed', async () => {
      const btn = await ready()
      await clickAndWaitForCapture(btn)
      expect(btn.textContent).toBe('Sending…')
      expect(sentry.on).toHaveBeenCalledWith('afterSendEvent', expect.any(Function))
      await emit(ID, { statusCode: 200 })
      await waitFor(() => expect(btn.textContent).toBe('Sent to Sentry — event abcd1234'))
      expect(btn.disabled).toBe(true)
      const [err, ctx] = sentry.captureException.mock.calls[0]
      expect((err as Error).name).toBe('DatetimeCheck')
      expect(ctx.tags).toMatchObject({ datetime_check: 'pass', datetime_mismatches: '0' })
      expect(ctx.extra.ua).toBe(navigator.userAgent)
      expect(sentry.off).toHaveBeenCalledTimes(1)
    })
    it('a 200 for a DIFFERENT event is ignored', async () => {
      const btn = await ready()
      await clickAndWaitForCapture(btn)
      await emit('some-other-event-id-0000', { statusCode: 200 })
      expect(btn.textContent).toBe('Sending…')
    })
    it('(b) 429 → unconfirmed (status message, button re-enabled); a retry with 200 → sent', async () => {
      const btn = await ready()
      await clickAndWaitForCapture(btn)
      await emit(ID, { statusCode: 429 })
      const msg = await screen.findByText(UNCONFIRMED)
      expect(msg.getAttribute('role')).toBe('status')
      expect(btn.disabled).toBe(false)
      expect(btn.textContent).not.toMatch(/Sent to Sentry/)
      fireEvent.click(btn)
      await waitFor(() => expect(sentry.captureException).toHaveBeenCalledTimes(2))
      await emit(ID, { statusCode: 200 })
      await waitFor(() => expect(btn.textContent).toBe('Sent to Sentry — event abcd1234'))
      expect(screen.queryByText(UNCONFIRMED)).toBeNull()
    })
    it('an offline-queued or rejected send (response without a statusCode) → unconfirmed', async () => {
      const btn = await ready()
      await clickAndWaitForCapture(btn)
      await emit(ID, {})
      await screen.findByText(UNCONFIRMED)
      expect(btn.disabled).toBe(false)
    })
    it('(c) no response within ~8 s → unconfirmed, button re-enabled, listener removed', async () => {
      const btn = await ready()
      vi.useFakeTimers()
      fireEvent.click(btn)
      await act(async () => { await vi.advanceTimersByTimeAsync(7_900) })
      expect(btn.textContent).toBe('Sending…')
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy()
      expect(btn.disabled).toBe(false)
      expect(sentry.off).toHaveBeenCalledTimes(1)
    })
    it('(d) flush() resolving true is NOT a receipt: without a 2xx for this event it is never sent', async () => {
      sentry.flush.mockResolvedValue(true)
      const btn = await ready()
      vi.useFakeTimers()
      fireEvent.click(btn)
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000) })
      expect(btn.textContent).not.toMatch(/Sent to Sentry/)
      expect(screen.getByText(UNCONFIRMED)).toBeTruthy()
    })
    it('(e) no DSN, or no client → "isn\'t configured", nothing captured, button stays enabled', async () => {
      sentry.getDsn.mockReturnValue(undefined)
      const btn = await ready()
      fireEvent.click(btn)
      await screen.findByText(UNCONFIGURED)
      expect(sentry.captureException).not.toHaveBeenCalled()
      expect(btn.disabled).toBe(false)
      sentry.getDsn.mockReturnValue({ host: 'x' })
      sentry.getClient.mockReturnValue(undefined)
      fireEvent.click(btn)
      await waitFor(() => expect(sentry.getClient.mock.results.length).toBeGreaterThan(1))
      await screen.findByText(UNCONFIGURED)
      expect(sentry.captureException).not.toHaveBeenCalled()
    })
    it('(f) loadSentry rejects → failed message, button re-enabled, retry works', async () => {
      sentry.loadSentry.mockRejectedValueOnce(new Error('chunk blocked'))
      const btn = await ready()
      fireEvent.click(btn)
      const msg = await screen.findByText(FAILED)
      expect(msg.getAttribute('role')).toBe('status')
      expect(btn.disabled).toBe(false)
      await clickAndWaitForCapture(btn)
      await emit(ID, { statusCode: 200 })
      await waitFor(() => expect(btn.textContent).toBe('Sent to Sentry — event abcd1234'))
      expect(screen.queryByText(FAILED)).toBeNull()
    })
    it('(g) a double click while sending captures once and shows Sending…', async () => {
      const btn = await ready()
      fireEvent.click(btn)
      fireEvent.click(btn)
      await waitFor(() => expect(sentry.captureException).toHaveBeenCalled())
      expect(btn.textContent).toBe('Sending…')
      expect(btn.disabled).toBe(true)
      await emit(ID, { statusCode: 200 })
      await waitFor(() => expect(btn.textContent).toBe('Sent to Sentry — event abcd1234'))
      fireEvent.click(btn)
      expect(sentry.captureException).toHaveBeenCalledTimes(1)
      expect(sentry.loadSentry).toHaveBeenCalledTimes(1)
    })
    it('(h) a retry carries a different fingerprint, so the SDK Dedupe integration cannot drop it', async () => {
      const btn = await ready()
      await clickAndWaitForCapture(btn)
      await emit(ID, { statusCode: 429 })
      await screen.findByText(UNCONFIRMED)
      fireEvent.click(btn)
      await waitFor(() => expect(sentry.captureException).toHaveBeenCalledTimes(2))
      const [first, second] = sentry.captureException.mock.calls.map((c) => c[1].fingerprint as string[])
      expect(first).toBeTruthy()
      expect(second).toBeTruthy()
      expect(second.join('')).not.toBe(first.join(''))
      // The REAL Dedupe integration (@sentry/core integrations/dedupe.js:15-31, fingerprint compare :150-173)
      // over the two events as the SDK would build them: same type/value/frames, only the fingerprint differs.
      const ev = (fingerprint: string[]) => ({
        fingerprint,
        exception: { values: [{ type: 'DatetimeCheck', value: 'Datetime check result', stacktrace: { frames: [{ filename: 'DatetimeCheckClient.tsx', lineno: 60, colno: 7, function: 'send' }] } }] },
      })
      const dedupe = dedupeIntegration()
      expect(dedupe.processEvent!(ev(first) as never, {} as never, {} as never)).not.toBeNull()
      expect(dedupe.processEvent!(ev(second) as never, {} as never, {} as never)).not.toBeNull()
      // control: the harness bites — an identical fingerprint IS dropped
      const control = dedupeIntegration()
      control.processEvent!(ev(first) as never, {} as never, {} as never)
      expect(control.processEvent!(ev(first) as never, {} as never, {} as never)).toBeNull()
    })
    it('(i) a hung SDK chunk load gives up after 15 s: failed message, button re-enabled', async () => {
      sentry.loadSentry.mockImplementationOnce(() => new Promise(() => {}))
      const btn = await ready()
      vi.useFakeTimers()
      fireEvent.click(btn)
      await act(async () => { await vi.advanceTimersByTimeAsync(14_900) })
      expect(btn.textContent).toBe('Sending…')
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(screen.getByText(FAILED)).toBeTruthy()
      expect(btn.disabled).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})
