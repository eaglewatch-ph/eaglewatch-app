import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, screen } from '@testing-library/react'
import ExportCsvButton from '../ExportCsvButton'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams, __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// `url` is what useSearchParams() returns: it stays old until a navigation lands, which here it never does.
let url = ''

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/list',
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))

function Page() {
  const { writeParams } = useUrlParams()
  const field = useUrlDraft('', (v) => writeParams((sp) => sp.set('q', v)), { debounceMs: 300 })
  return (
    <>
      <input aria-label="Search" value={field.draft} onChange={(e) => field.setDraft(e.target.value)} />
      <button type="button" onClick={() => writeParams((sp) => sp.set('status', 'open'))}>Open only</button>
      <ExportCsvButton exportPath="/list/export" />
    </>
  )
}

// The href the browser would follow: read after React's own click handler has run.
let followed = ''
function follow(e: Event) {
  const a = (e.target as HTMLElement).closest('a')
  if (!a) return
  followed = a.getAttribute('href') ?? ''
  e.preventDefault()
}

describe('ExportCsvButton: the download matches what the person just asked for', () => {
  beforeEach(() => {
    url = ''
    followed = ''
    window.history.replaceState(null, '', '/list')
    __resetUrlParamsOptimistic()
    document.addEventListener('click', follow)
    vi.useFakeTimers()
  })
  afterEach(() => {
    document.removeEventListener('click', follow)
    vi.useRealTimers()
    cleanup()
  })

  it('carries a search typed inside the debounce window', () => {
    render(<Page />)
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'sample' } })
    fireEvent.click(screen.getByRole('link', { name: /Export CSV/ }))
    expect(followed).toBe('/list/export?q=sample')
  })

  it('carries a filter that was written but has not landed yet', () => {
    render(<Page />)
    fireEvent.click(screen.getByRole('button', { name: 'Open only' }))
    fireEvent.click(screen.getByRole('link', { name: /Export CSV/ }))
    expect(followed).toBe('/list/export?status=open')
  })
})
