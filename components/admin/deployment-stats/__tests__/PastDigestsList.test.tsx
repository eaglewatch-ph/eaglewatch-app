import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const h = vi.hoisted(() => ({ sendMyDigestNow: vi.fn(), breadcrumb: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }))
vi.mock('@/app/dashboard/admin/deployment/statistics/digests/actions', () => ({ sendMyDigestNow: h.sendMyDigestNow }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))

const writeParams = vi.fn()
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams, readParams: () => new URLSearchParams(), hrefWith: () => '' }) }))

import { PastDigestsList, SendDigestNowButton } from '../PastDigestsList'
import { DigestEmailFrame } from '../DigestEmailFrame'
import { DigestPreviewPicker } from '../DigestPreviewPicker'

const row = (weekStart: string, scope: 'owner' | 'hr', extra = {}) => ({
  weekStart, scope, builtAt: '2026-11-09T00:30:00Z', subject: `Subject ${weekStart}`, html: '<p>stored <b>body</b></p>',
  provisional: false, coveredThrough: weekStart, hasAttachment: false, ...extra,
})

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); writeParams.mockReset(); h.sendMyDigestNow.mockReset(); h.breadcrumb.mockReset(); h.refresh.mockReset(); vi.mocked(toast.error).mockClear() })

describe('SendDigestNowButton', () => {
  const click = () => fireEvent.click(screen.getByRole('button', { name: /email me last week's digest now/i }))

  it('takes no argument, shows Sending… while busy, then lists the scopes that went out', async () => {
    let resolve!: (v: unknown) => void
    h.sendMyDigestNow.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<SendDigestNowButton />)
    click()
    expect(h.sendMyDigestNow).toHaveBeenCalledWith()
    const busy = screen.getByRole('button', { name: /sending/i }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    await act(async () => { resolve({ ok: true, data: { sent: ['hr', 'accounting'] } }) })
    expect(screen.getByRole('status').textContent).toBe('Sent to your email: HR, Accounting.')
    expect(h.refresh).toHaveBeenCalledTimes(1) // R1-F2: the page re-reads, so rows the action just froze appear
    expect((screen.getByRole('button', { name: /email me last week's digest now/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("shows the action's error text", async () => {
    h.sendMyDigestNow.mockResolvedValue({ error: 'You asked for a copy a moment ago. Try again in a few minutes.' })
    render(<SendDigestNowButton />)
    await act(async () => { click() })
    expect(screen.getByRole('alert').textContent).toBe('You asked for a copy a moment ago. Try again in a few minutes.')
    expect(h.refresh).toHaveBeenCalledTimes(1) // a freeze can precede a send failure
  })

  it('a rejected action shows fixed retry text (not the exception) and leaves a breadcrumb', async () => {
    h.sendMyDigestNow.mockRejectedValue(new Error('internal stack detail'))
    render(<SendDigestNowButton />)
    await act(async () => { click() })
    expect(screen.getByRole('alert').textContent).toBe("Couldn't send the digest. Try again in a minute.")
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'deployment-stats:digest-send-now')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected action with the server unreachable: no refresh, connection toast, fixed text stays', async () => {
    ping.setReachable(false)
    h.sendMyDigestNow.mockRejectedValue(new Error('internal stack detail'))
    render(<SendDigestNowButton />)
    await act(async () => { click() })
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toBe("Couldn't send the digest. Try again in a minute.")
  })
})

describe('DigestEmailFrame', () => {
  it('is sandbox="" with no allow-* token, the HTML in srcdoc and a title', () => {
    render(<DigestEmailFrame html="<script>alert(1)</script><p>x</p>" title="Email for 2026-11-02" />)
    const frame = screen.getByTitle('Email for 2026-11-02')
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.getAttribute('srcdoc')).toBe('<script>alert(1)</script><p>x</p>')
    expect(frame.outerHTML).not.toContain('allow-')
  })
})

describe('PastDigestsList', () => {
  it('labels the timestamp "Prepared" (the row proves the freeze, not a delivery), never "Sent"', () => {
    render(<PastDigestsList rows={[row('2026-11-02', 'owner')]} show="all" hasMine={false} olderHref={null} />)
    const stamp = screen.getByTestId('past-digest-row').textContent ?? ''
    expect(stamp).toContain('Prepared')
    expect(stamp).not.toMatch(/\bSent\b/)
  })

  it('"View email" toggles the sandboxed frame for that row only', () => {
    render(<PastDigestsList rows={[row('2026-11-02', 'owner'), row('2026-10-26', 'owner')]} show="all" hasMine={false} olderHref={null} />)
    expect(screen.queryByTitle(/Email for/)).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'View email' })[0])
    const frame = screen.getByTitle('Email for 2026-11-02 (Owner (all departments))')
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.outerHTML).not.toContain('allow-scripts')
    expect(screen.getAllByTitle(/Email for/)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Hide email' }))
    expect(screen.queryByTitle(/Email for/)).toBeNull()
  })

  it('the PDF link appears only for a week that carried one, in a new tab', () => {
    render(<PastDigestsList rows={[row('2026-11-02', 'hr', { hasAttachment: true }), row('2026-10-26', 'hr')]} show="all" hasMine={false} olderHref={null} />)
    const links = screen.getAllByRole('link', { name: /download attached pdf/i })
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/digests/2026-11-02/hr/attachment')
    expect(links[0].getAttribute('target')).toBe('_blank')
  })

  it('Mine / All writes the URL by navigation (the server reads it) and resets the page cursor', () => {
    render(<PastDigestsList rows={[]} show="mine" hasMine olderHref={null} />)
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(writeParams).toHaveBeenCalledTimes(1)
    expect(writeParams.mock.calls[0][1]).toBeUndefined() // not { shallow: true }
    const sp = new URLSearchParams('before=2026-11-02:hr')
    writeParams.mock.calls[0][0](sp)
    expect(sp.get('show')).toBe('all')
    expect(sp.has('before')).toBe(false)
  })

  it('no Mine / All control when the viewer has no scopes of their own; an empty list explains itself; the older link shows when there is one', () => {
    const { rerender } = render(<PastDigestsList rows={[]} show="mine" hasMine={false} olderHref="/x?before=1" />)
    expect(screen.queryByRole('button', { name: 'Mine' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Older digests' }).getAttribute('href')).toBe('/x?before=1')
    rerender(<PastDigestsList rows={[]} show="mine" hasMine olderHref={null} />)
    expect(screen.getByText(/No digests for your scope yet/)).toBeTruthy()
  })
})

describe('DigestPreviewPicker', () => {
  it('lists No preview + the allowed scopes and writes ?preview= by navigation; "No preview" clears it', () => {
    render(<DigestPreviewPicker options={[{ value: 'hr', label: 'HR' }]} value="" />)
    const select = screen.getByLabelText('Scope') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['No preview', 'HR'])
    fireEvent.change(select, { target: { value: 'hr' } })
    const sp = new URLSearchParams('before=x')
    writeParams.mock.calls[0][0](sp)
    expect(sp.get('preview')).toBe('hr')
    expect(writeParams.mock.calls[0][1]).toBeUndefined()
    cleanup()
    render(<DigestPreviewPicker options={[{ value: 'hr', label: 'HR' }]} value="hr" />)
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: '' } })
    const sp2 = new URLSearchParams('preview=hr')
    writeParams.mock.calls[1][0](sp2)
    expect(sp2.has('preview')).toBe(false)
  })
})
