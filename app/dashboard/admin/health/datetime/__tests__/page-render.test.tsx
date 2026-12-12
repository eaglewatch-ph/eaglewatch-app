// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/headers', () => ({ headers: async () => new Map([['host', 'localhost:4000']]) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn(async () => {}) }))
import Page from '../page'

describe('/dashboard/admin/health/datetime page', () => {
  it('hides the QR figure below the sm breakpoint (the phone is already the device under test)', async () => {
    const html = renderToString(await Page())
    const figure = html.match(/<figure class="([^"]*)"/)
    expect(figure, 'QR figure is rendered for a real host').not.toBeNull()
    const classes = figure![1].split(/\s+/)
    expect(classes).toContain('hidden')
    expect(classes).toContain('sm:flex')
    expect(classes).not.toContain('flex')
  })
})
