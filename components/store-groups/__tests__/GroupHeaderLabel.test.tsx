import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { Suspense, startTransition, use, useState } from 'react'

const h = vi.hoisted(() => ({ setName: vi.fn(), setReliever: vi.fn(), refresh: vi.fn() }))
// h34: the repaint is the hook's safe refresh (the hook itself is tested in lib/ui); `h.refresh` stands for the refresh it issues. A bare router.refresh() would find no router here.
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => () => { h.refresh(); return Promise.resolve('refreshed') } }))
vi.mock('@/lib/store-groups/actions', () => ({
  setStoreGroupName: (i: unknown) => h.setName(i),
  setStoreGroupReliever: (i: unknown) => h.setReliever(i),
}))

import GroupHeaderLabel from '../GroupHeaderLabel'

const group = {
  storeGroup: 22, name: 'Iloilo', anchorId: 'a1', memberIds: ['a1', 'hidden1'],
  members: [{ id: 'a1', name: 'PS Alpha' }, { id: 'hidden1', name: 'PS Hidden' }], relieverId: null,
}
beforeEach(() => { h.setName.mockReset(); h.setReliever.mockReset(); h.refresh.mockReset() })

describe('GroupHeaderLabel', () => {
  it('read-only: label only, no rename control', () => {
    render(<GroupHeaderLabel group={group} canEdit={false} variant="desktop" />)
    expect(screen.getByText(/Group 22/)).toBeTruthy()
    expect(screen.getByText(/Iloilo/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rename Group 22' })).toBeNull()
  })
  it('desktop: Enter saves with the anchor and the FULL membership, then paints + refreshes', async () => {
    h.setName.mockResolvedValue({ ok: true, data: { storeGroup: 22, name: 'Iloilo City' } })
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Iloilo City' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(h.setName).toHaveBeenCalledWith({ anchorId: 'a1', seenMembers: ['a1', 'hidden1'], name: 'Iloilo City' }))
    await waitFor(() => expect(screen.getByText(/Iloilo City/)).toBeTruthy())
    expect(h.refresh).toHaveBeenCalled()
  })
  it('desktop: blur does nothing; Escape cancels without saving', () => {
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Draft' } })
    fireEvent.blur(input)
    expect(screen.getByRole('textbox', { name: 'Name for Group 22' })).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Name for Group 22' })).toBeNull()
    expect(h.setName).not.toHaveBeenCalled()
  })
  it('an error is shown inline and the typed text is kept', async () => {
    h.setName.mockResolvedValue({ error: 'Group names can be at most 40 characters' })
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'x'.repeat(40) } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('at most 40'))
    expect((screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement).value).toBe('x'.repeat(40))
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('Save is disabled while the write is pending (no double submit)', async () => {
    let resolve!: (v: unknown) => void
    h.setName.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name for Group 22' }), { target: { value: 'Iloilo 2' } })
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true))
    resolve({ ok: true, data: { storeGroup: 22, name: 'Iloilo' } })
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())   // let the state update land inside the test
  })
  it('reliever picker (extra E4): choosing a branch calls ONLY the reliever action, with the full membership', async () => {
    h.setReliever.mockResolvedValue({ ok: true, data: { storeGroup: 22, relieverId: 'hidden1', prevRelieverId: null } })
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Reliever branch for Group 22' }), { target: { value: 'hidden1' } })
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect(h.setReliever).toHaveBeenCalledWith({ anchorId: 'a1', seenMembers: ['a1', 'hidden1'], detachmentId: 'hidden1' }))
    expect(h.setName).not.toHaveBeenCalled()
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
  })
  it('mobile: the pencil opens a sheet whose Clear sends an empty name', async () => {
    h.setName.mockResolvedValue({ ok: true, data: { storeGroup: 22, name: null } })
    render(<GroupHeaderLabel group={group} canEdit variant="mobile" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(h.setName).toHaveBeenCalledWith({ anchorId: 'a1', seenMembers: ['a1', 'hidden1'], name: '' }))
  })
  it('a REJECTED action (role refusal throws) shows an error, keeps the text and re-enables Save', async () => {
    h.setName.mockRejectedValue(new Error('Forbidden'))
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Draft name' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('try again'))
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement).value).toBe('Draft name')
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('partial save: name saved, reliever refused -> alert shown AND the page is refreshed', async () => {
    h.setName.mockResolvedValue({ ok: true, data: { storeGroup: 22, name: 'Iloilo City' } })
    h.setReliever.mockResolvedValue({ error: 'That branch is not in this group any more.' })
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name for Group 22' }), { target: { value: 'Iloilo City' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Reliever branch for Group 22' }), { target: { value: 'hidden1' } })
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('not in this group'))
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Name for Group 22' })).toBeTruthy()   // editor stays open
  })
  it('Save with nothing changed: no action calls, editor closes, no refresh', async () => {
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name for Group 22' })).toBeNull())
    expect(h.setName).not.toHaveBeenCalled()
    expect(h.setReliever).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('desktop: Escape cancels from the reliever select and from the buttons too', () => {
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Reliever branch for Group 22' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Name for Group 22' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Name for Group 22' })).toBeNull()
    expect(h.setName).not.toHaveBeenCalled()
  })
  it('desktop: Escape is ignored while a write is pending', async () => {
    let resolve!: (v: unknown) => void
    h.setName.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Iloilo 2' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
    expect(screen.getByRole('textbox', { name: 'Name for Group 22' })).toBeTruthy()
    resolve({ ok: true, data: { storeGroup: 22, name: 'Iloilo 2' } })
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
  })
  // Focus is restored by a passive effect AFTER the commit that closes the editor, so every
  // assertion awaits it (waitFor) instead of reading document.activeElement the instant the DOM changes.
  const pencil = () => screen.getByRole('button', { name: 'Rename Group 22' })
  it('desktop: focus returns to the pencil after Cancel', async () => {
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(pencil())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(pencil()))
  })
  it('desktop: focus returns to the pencil after Escape', async () => {
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(pencil())
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Name for Group 22' }), { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(pencil()))
  })
  it('desktop: focus returns to the pencil after a successful Save', async () => {
    h.setName.mockResolvedValue({ ok: true, data: { storeGroup: 22, name: 'Iloilo City' } })
    render(<GroupHeaderLabel group={group} canEdit variant="desktop" />)
    fireEvent.click(pencil())
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Iloilo City' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name for Group 22' })).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(pencil()))
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
  })
  it('mobile: dismissing the sheet mid-write is ignored; the late error lands with the text intact', async () => {
    let resolve!: (v: unknown) => void
    h.setName.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<GroupHeaderLabel group={group} canEdit variant="mobile" />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Group 22' }))
    const input = await screen.findByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Draft name' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.keyDown(input, { key: 'Escape' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('textbox', { name: 'Name for Group 22' })).toBeTruthy()
    resolve({ error: 'Group names can be at most 40 characters' })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('at most 40'))
    expect((screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement).value).toBe('Draft name')
  })

  // Fix round 1, item B. In the real app router.refresh() is itself a transition; started from inside
  // a transition it is entangled with it, so useTransition().pending stays true until the refreshed
  // page paints. This harness reproduces that: refresh() starts a transition that suspends on a
  // promise the test controls, so "the refresh has not landed yet" is a state the test can hold.
  const refreshGate: { resolve: (() => void) | null } = { resolve: null }
  function Suspender({ p }: { p: Promise<void> | null }) { if (p) use(p); return null }
  function SlowRefreshHarness({ variant, g = group }: { variant: 'desktop' | 'mobile'; g?: typeof group }) {
    const [p, setP] = useState<Promise<void> | null>(null)
    h.refresh.mockImplementation(() => {
      const promise = new Promise<void>((r) => { refreshGate.resolve = r })
      startTransition(() => setP(promise))
    })
    return (
      <>
        <GroupHeaderLabel group={g} canEdit variant={variant} />
        <Suspense fallback={null}><Suspender p={p} /></Suspense>
      </>
    )
  }
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)) })
  it('mobile: Clear right after Save works while the first refresh is still in flight (B)', async () => {
    h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: 'Iloilo City' } })
    h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: null } })
    render(<SlowRefreshHarness variant="mobile" />)
    fireEvent.click(pencil())
    const input = await screen.findByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Iloilo City' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settle()   // the write is done and the editor is closed; the refresh has NOT landed
    fireEvent.click(pencil())
    const clear = (await screen.findByRole('button', { name: 'Clear' })) as HTMLButtonElement
    expect(clear.disabled).toBe(false)
    fireEvent.click(clear)
    await waitFor(() => expect(h.setName).toHaveBeenCalledTimes(2))
    expect(h.setName).toHaveBeenLastCalledWith({ anchorId: 'a1', seenMembers: ['a1', 'hidden1'], name: '' })
    await act(async () => { refreshGate.resolve?.() })
  })
  it('desktop: re-opening the editor right after Save is usable while the refresh is in flight (B)', async () => {
    h.setName.mockResolvedValue({ ok: true, data: { storeGroup: 22, name: 'Iloilo City' } })
    render(<SlowRefreshHarness variant="desktop" />)
    fireEvent.click(pencil())
    const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
    fireEvent.change(input, { target: { value: 'Iloilo City' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settle()
    fireEvent.click(pencil())
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('textbox', { name: 'Name for Group 22' }) as HTMLInputElement).value).toBe('Iloilo City')
    await act(async () => { refreshGate.resolve?.() })
  })
  it('reliever: Save a reliever, then immediately set it back to the default - the second write is sent (B)', async () => {
    h.setReliever.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, relieverId: 'hidden1', prevRelieverId: null } })
    h.setReliever.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, relieverId: null, prevRelieverId: 'hidden1' } })
    render(<SlowRefreshHarness variant="desktop" />)
    const relSelect = () => screen.getByRole('combobox', { name: 'Reliever branch for Group 22' }) as HTMLSelectElement
    fireEvent.click(pencil())
    fireEvent.change(relSelect(), { target: { value: 'hidden1' } })
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settle()
    fireEvent.click(pencil())
    expect(relSelect().value).toBe('hidden1')   // the editor opens on what was just saved, not the stale prop
    fireEvent.change(relSelect(), { target: { value: '' } })
    fireEvent.submit(screen.getByRole('textbox', { name: 'Name for Group 22' }).closest('form')!)
    await waitFor(() => expect(h.setReliever).toHaveBeenCalledTimes(2))
    expect(h.setReliever).toHaveBeenLastCalledWith({ anchorId: 'a1', seenMembers: ['a1', 'hidden1'], detachmentId: null })
    await act(async () => { refreshGate.resolve?.() })
  })

  // Issue #1601: a refresh started by Save was rendered BEFORE Clear committed. Its payload (the old name) lands after
  // Clear painted, and used to overwrite it with no later refresh to correct it. The newer user edit must win.
  describe('a stale refresh landing after a newer edit (#1601)', () => {
    const unnamed = { ...group, name: null }
    const named = { ...group, name: 'E2E Cebu' }
    const saveThenClear = async () => {
      h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: 'E2E Cebu' } })
      h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: null } })
      const view = render(<GroupHeaderLabel group={unnamed} canEdit variant="mobile" />)
      fireEvent.click(pencil())
      const input = await screen.findByRole('textbox', { name: 'Name for Group 22' })
      fireEvent.change(input, { target: { value: 'E2E Cebu' } })
      fireEvent.submit(input.closest('form')!)
      await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))   // refresh 1 in flight, rendered before Clear
      await settle()
      fireEvent.click(pencil())
      fireEvent.click(await screen.findByRole('button', { name: 'Clear' }))
      await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(2))   // refresh 2 in flight, rendered after Clear
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      return view
    }
    it('refresh 1 lands (old name) before refresh 2: the old name is not painted, a corrective refresh is asked for', async () => {
      const view = await saveThenClear()
      const before = h.refresh.mock.calls.length
      view.rerender(<GroupHeaderLabel group={named} canEdit variant="mobile" />)   // refresh 1's stale payload
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      expect(h.refresh.mock.calls.length).toBe(before + 1)   // it asked the server again instead of trusting it
      view.rerender(<GroupHeaderLabel group={unnamed} canEdit variant="mobile" />) // refresh 2 / the corrective payload
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      expect(screen.getByText(/Group 22/)).toBeTruthy()
      expect(h.refresh.mock.calls.length).toBe(before + 1)   // confirmed: no further refresh
    })
    it('refresh 2 never lands on its own (the router answered it with refresh 1\'s payload): the stale payload is still corrected', async () => {
      const view = await saveThenClear()
      const before = h.refresh.mock.calls.length
      // The stale payload arrives twice, as a NEW object with the same old name each time: observed by identity, not by value.
      view.rerender(<GroupHeaderLabel group={named} canEdit variant="mobile" />)
      await settle()
      view.rerender(<GroupHeaderLabel group={{ ...named }} canEdit variant="mobile" />)
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      expect(h.refresh.mock.calls.length).toBe(before + 2)
      view.rerender(<GroupHeaderLabel group={unnamed} canEdit variant="mobile" />)          // the payload rendered after Clear
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
    })
    it('refresh 2 (confirming) lands BEFORE refresh 1 (stale): the late stale payload is still not painted', async () => {
      const view = await saveThenClear()
      view.rerender(<GroupHeaderLabel group={{ ...unnamed }} canEdit variant="mobile" />)   // refresh 2: confirms the Clear (a new payload object)
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      const before = h.refresh.mock.calls.length
      view.rerender(<GroupHeaderLabel group={named} canEdit variant="mobile" />)     // refresh 1, delivered late
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      expect(h.refresh.mock.calls.length).toBe(before + 1)   // it asked the server again instead of trusting it
      view.rerender(<GroupHeaderLabel group={{ ...unnamed }} canEdit variant="mobile" />)   // the corrective payload
      await settle()
      expect(screen.queryByText(/E2E Cebu/)).toBeNull()
      expect(screen.getByText(/Group 22/)).toBeTruthy()
    })
    it('two writes, one matching payload (the router dropped the other refresh), then a third-party value: shown after at most one corrective refresh', async () => {
      const view = await saveThenClear()
      view.rerender(<GroupHeaderLabel group={{ ...unnamed }} canEdit variant="mobile" />)   // the only payload that arrives: confirms Clear
      await settle()
      const before = h.refresh.mock.calls.length
      view.rerender(<GroupHeaderLabel group={{ ...group, name: 'Someone Else' }} canEdit variant="mobile" />)
      await settle()
      view.rerender(<GroupHeaderLabel group={{ ...group, name: 'Someone Else' }} canEdit variant="mobile" />)   // the corrective payload agrees
      await settle()
      expect(screen.getByText(/Someone Else/)).toBeTruthy()
      expect(h.refresh.mock.calls.length).toBeLessThanOrEqual(before + 1)
    })
    it('the server value is accepted once it matches what was saved, and a later change by someone else still shows', async () => {
      h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: 'E2E Cebu' } })
      const view = render(<GroupHeaderLabel group={unnamed} canEdit variant="desktop" />)
      fireEvent.click(pencil())
      const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
      fireEvent.change(input, { target: { value: 'E2E Cebu' } })
      fireEvent.submit(input.closest('form')!)
      await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
      await settle()   // same as the bounded-refresh case below (#3270)
      view.rerender(<GroupHeaderLabel group={named} canEdit variant="desktop" />)   // our own write, confirmed
      await settle()
      expect(screen.getByText(/E2E Cebu/)).toBeTruthy()
      expect(h.refresh).toHaveBeenCalledTimes(1)   // no corrective refresh when nothing was stale
      view.rerender(<GroupHeaderLabel group={{ ...group, name: 'Someone Else' }} canEdit variant="desktop" />)
      await settle()
      expect(screen.getByText(/Someone Else/)).toBeTruthy()
      expect(h.refresh).toHaveBeenCalledTimes(1)
    })
    it('a server that keeps returning another value is trusted after a bounded number of corrective refreshes', async () => {
      h.setName.mockResolvedValueOnce({ ok: true, data: { storeGroup: 22, name: 'E2E Cebu' } })
      const view = render(<GroupHeaderLabel group={unnamed} canEdit variant="desktop" />)
      fireEvent.click(pencil())
      const input = screen.getByRole('textbox', { name: 'Name for Group 22' })
      fireEvent.change(input, { target: { value: 'E2E Cebu' } })
      fireEvent.submit(input.closest('form')!)
      await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
      await settle()   // let the save's transition finish inside an awaited act, or the rerenders below can be left uncommitted (#3270)
      for (let i = 0; i < 6; i++) {
        view.rerender(<GroupHeaderLabel group={{ ...group, name: `Other ${i}` }} canEdit variant="desktop" />)
        await settle()
      }
      expect(h.refresh.mock.calls.length).toBeLessThanOrEqual(1 + 3)   // never an endless refresh loop
      expect(screen.getByText(/Other 5/)).toBeTruthy()                 // and the server's value wins in the end
    })
  })
})
