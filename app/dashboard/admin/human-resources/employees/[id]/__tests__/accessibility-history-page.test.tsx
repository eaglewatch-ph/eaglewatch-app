import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const state = vi.hoisted(() => ({ reports: { data: [] as unknown[], error: null as unknown, status: 200 } }))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/page-titles', () => ({ employeeNameForTitle: async () => 'Sample Guard' }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order']) chain[m] = () => chain
      chain.maybeSingle = async () => ({ data: { id: 'e1', full_name: 'Sample Guard', guard_code: 'G1' }, error: null })
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(table === 'accessibility_reports' ? state.reports : { data: null, error: null }).then(ok)
      return chain
    },
  }),
}))

import Page from '../accessibility/page'

afterEach(() => { cleanup(); state.reports = { data: [], error: null, status: 200 } })

const renderPage = async () => render(await Page({ params: Promise.resolve({ id: 'e1' }) }))

// Failure caught: the read's error was ignored (`rows ?? []`), so a failed read said "No Accessibility Reports submitted yet."
describe('accessibility history page', () => {
  it('deny: a failed read shows the alert, not the empty sentence', async () => {
    state.reports = { data: null as never, error: { message: 'down' }, status: 500 }
    await renderPage()
    expect(screen.getByText("Couldn't load the accessibility reports")).toBeTruthy()
    expect(screen.queryByText('No Accessibility Reports submitted yet.')).toBeNull()
  })
  it('deny: a network failure with no error object is also a failed read', async () => {
    state.reports = { data: null as never, error: null, status: 0 }
    await renderPage()
    expect(screen.getByText("Couldn't load the accessibility reports")).toBeTruthy()
  })
  it('allow: an empty good read says nothing submitted yet; a report is listed with its status word', async () => {
    await renderPage()
    expect(screen.getByText('No Accessibility Reports submitted yet.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    cleanup()
    state.reports = { data: [{ id: 'r1', submitted_at: '2026-11-03T02:00:00Z', had_changes: true, changed_fields: ['home_address'] }], error: null, status: 200 }
    await renderPage()
    expect(screen.getAllByText('Confirmed changes').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Home address').length).toBeGreaterThan(0)
  })
})
