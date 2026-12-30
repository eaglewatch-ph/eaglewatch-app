// The to-do row's REAL menu (SevenDayQueue.test.tsx stands it in): its items are drawn outside the row, yet their events still reach the row's
// tap handler through React. Choosing one must not tick the guard.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ToDoList } from '../duty/ToDoList'
import type { ToDoCase } from '../duty/model'

const day = { id: 'a', work_date: '2026-10-08', detachment_id: 'det1', detachment_name: 'Store One', day_number: 7, status: 'pending_sa' as const, version: 3, overdue: false } as ToDoCase['days'][number]
const item = {
  key: 'g1', days: [day], last: null, tooMany: false, block: 'fresh',
  group: { guard_id: 'g1', guard_full_name: 'Dela Cruz, Juan', guard_last_name: 'Dela Cruz', guard_first_name: 'Juan', guard_code: 'G-0001', streak_bounded: true, repeat_this_month: 1, days: [day] },
} as ToDoCase

afterEach(cleanup)

describe.each(['phone', 'laptop'] as const)('a menu choice on a tickable row (%s layout)', (layout) => {
  it.each(['Copy', 'History'])('%s, chosen by keyboard, leaves the tick alone', async (choice) => {
    const onTick = vi.fn()
    const actions = { onCopy: vi.fn(), onHistory: vi.fn(), onGive: vi.fn() }
    render(<ToDoList layout={layout} lists={{ confirm: [], fresh: [item], older: [], returned: [] }} canFile running={null} isOn={() => false}
      confirmCapped={false} onTick={onTick} onConfirm={vi.fn()} onGiveMany={vi.fn()} actions={actions} />)
    fireEvent.keyDown(screen.getByRole('button', { name: /^Action ··· for Dela Cruz/ }), { key: 'Enter' })
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: choice }), { key: 'Enter' })
    expect(choice === 'Copy' ? actions.onCopy : actions.onHistory).toHaveBeenCalledWith(item)
    expect(onTick).not.toHaveBeenCalled()
    // The row does take a tap: without this the checks above would pass with no handler at all.
    fireEvent.click(screen.getByText('Dela Cruz, Juan'))
    expect(onTick).toHaveBeenCalledWith([item], true)
  })
})
