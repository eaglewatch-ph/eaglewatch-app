// The SA home "Manhours ended" card links to <client>/manpower#store-<id>; on a phone the visible element is store-<id>-m.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'
import { ManpowerCollapseProvider, useManpowerCollapse } from '@/components/reports/ManpowerCollapse'
import StoreHashJump, { parseStoreHash, visibleStoreElement } from '../StoreHashJump'

const scrolled: string[] = []

// jsdom has no layout: an element counts as rendered when it carries data-shown.
beforeEach(() => {
  scrolled.length = 0
  HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
    return (this.dataset.shown === 'yes' ? [{}] : []) as unknown as DOMRectList
  }
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.id) }
})
afterEach(() => { window.location.hash = '' })

function Section({ saKey, storeId, shown }: { saKey: string; storeId: string; shown: 'row' | 'card' }) {
  const { isOpen } = useManpowerCollapse()
  if (!isOpen(saKey)) return null
  return (
    <div>
      <table><tbody><tr id={`store-${storeId}`} data-shown={shown === 'row' ? 'yes' : 'no'} /></tbody></table>
      <div id={`store-${storeId}-m`} data-shown={shown === 'card' ? 'yes' : 'no'} />
    </div>
  )
}

const mount = (shown: 'row' | 'card', opts: { open?: boolean } = {}) =>
  render(
    <ManpowerCollapseProvider allSaKeys={['sa1']}>
      <OpenFirst open={opts.open ?? true} />
      <StoreHashJump ownerByStore={{ s1: 'sa1' }} />
      <Section saKey="sa1" storeId="s1" shown={shown} />
    </ManpowerCollapseProvider>,
  )
function OpenFirst({ open }: { open: boolean }) {
  const { open: openSa } = useManpowerCollapse()
  if (open) queueMicrotask(() => openSa('sa1'))
  return null
}

describe('parseStoreHash / visibleStoreElement', () => {
  it('accepts both id forms and nothing else', () => {
    expect(parseStoreHash('#store-abc-123')).toBe('abc-123')
    expect(parseStoreHash('#store-abc-123-m')).toBe('abc-123')
    expect(parseStoreHash('#group-7')).toBeNull()
    expect(parseStoreHash('')).toBeNull()
  })
  it('picks the rendered one of the two elements', () => {
    document.body.innerHTML = '<div id="store-x" data-shown="no"></div><div id="store-x-m" data-shown="yes"></div>'
    expect(visibleStoreElement(document, 'x')?.id).toBe('store-x-m')
    document.body.innerHTML = ''
  })
})

describe('StoreHashJump', () => {
  it('desktop width: lands on the table row', async () => {
    window.location.hash = '#store-s1'
    await act(async () => { mount('row') })
    expect(scrolled).toEqual(['store-s1'])
  })

  it('phone width: the same link lands on the card (store-<id>-m), not the hidden row', async () => {
    window.location.hash = '#store-s1'
    await act(async () => { mount('card') })
    expect(scrolled).toEqual(['store-s1-m'])
  })

  it('a collapsed SA section is opened first, then the visible element is scrolled to', async () => {
    window.location.hash = '#store-s1'
    await act(async () => { mount('card', { open: false }) })
    expect(scrolled).toEqual(['store-s1-m'])
    expect(document.getElementById('store-s1-m')).not.toBeNull()
  })

  it('a hashchange after load jumps too', async () => {
    await act(async () => { mount('card') })
    expect(scrolled).toEqual([])
    // jsdom fires hashchange itself when the hash is assigned
    await act(async () => { window.location.hash = '#store-s1'; await new Promise((r) => setTimeout(r, 20)) })
    expect(scrolled).toEqual(['store-s1-m'])
  })

  it('an unrelated hash does nothing', async () => {
    window.location.hash = '#group-1'
    await act(async () => { mount('card') })
    expect(scrolled).toEqual([])
  })
})
