import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useState } from 'react'
import { ShortcutsProvider, useHasPageShortcuts, useOpenShortcutsHelp, useShortcutSection } from '../ShortcutsContext'
import { BreadcrumbProvider, SetBreadcrumbs, useBreadcrumbRegistrations } from '@/components/nav/breadcrumbs/BreadcrumbContext'

afterEach(cleanup)

// The providers wrap every dashboard page. If a page registering a section or
// a breadcrumb changed the context value, React would push that change into
// every Suspense boundary still streaming below the provider and render it on
// the client — the server's copy then stays parked in <div hidden id="S:N">
// and every id in it exists twice. So: registering must re-render only the
// components that READ the registry, never a plain consumer of the context.

let consumerRenders = 0
function PlainConsumer() {
  useOpenShortcutsHelp()
  consumerRenders++
  return null
}

let chip = false
function ChipReader() {
  chip = useHasPageShortcuts()
  return null
}

function PageKeys() {
  useShortcutSection({ title: 'This list', items: [{ keys: ['j'], label: 'Next row' }] })
  return null
}

let showPage: (v: boolean) => void = () => {}
function Page() {
  const [on, setOn] = useState(false)
  showPage = setOn
  return on ? <PageKeys /> : null
}

describe('ShortcutsProvider registry', () => {
  it('a page registering a section re-renders the readers, not the other consumers', async () => {
    consumerRenders = 0
    render(<ShortcutsProvider><PlainConsumer /><ChipReader /><Page /></ShortcutsProvider>)
    const before = consumerRenders
    expect(chip).toBe(false)
    await act(async () => { showPage(true) })
    expect(chip).toBe(true)
    await act(async () => { showPage(false) })
    expect(chip).toBe(false)
    expect(consumerRenders).toBe(before)
  })
})

// SetBreadcrumbs serialises its props on every render (to skip re-registering
// an equal value), so a toJSON on one item counts the registrant's renders.
let registrantRenders = 0
const FIXED = [{ label: 'Fixed', toJSON: () => { registrantRenders++; return { label: 'Fixed' } } }]

let trailItems: string | undefined
function TrailReader() {
  trailItems = useBreadcrumbRegistrations('/dashboard/x').items?.map((c) => c.label).join(' / ')
  return null
}

let showCrumbs: (v: boolean) => void = () => {}
function CrumbPage() {
  const [on, setOn] = useState(false)
  showCrumbs = setOn
  return on ? <SetBreadcrumbs items={[{ label: 'Module' }, { label: 'Lesson' }]} /> : null
}

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard/x' }))

describe('BreadcrumbProvider registry', () => {
  it('a page registering crumbs re-renders the trail, not the other consumers', async () => {
    // A registrant consumes the context but never reads the registry.
    registrantRenders = 0
    render(<BreadcrumbProvider><TrailReader /><SetBreadcrumbs items={FIXED} /><CrumbPage /></BreadcrumbProvider>)
    const before = registrantRenders
    expect(trailItems).toBe('Fixed')
    await act(async () => { showCrumbs(true) })
    expect(trailItems).toBe('Module / Lesson')
    expect(registrantRenders).toBe(before)
  })
})
