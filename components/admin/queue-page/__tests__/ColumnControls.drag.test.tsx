import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import ColumnControls from '../ColumnControls'

afterEach(cleanup)

const columns = [{ id: 'name', label: 'Name' }, { id: 'status', label: 'Status' }]

function open() {
  const onChange = vi.fn()
  render(
    <ColumnControls
      columns={columns}
      value={{ hidden: [], order: [] }}
      onChange={onChange}
      dense={false}
      onDenseChange={() => {}}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: /Columns/ }))
  return { onChange }
}

describe('ColumnControls — drag to reorder', () => {
  it('drag start hands the browser a payload and a move effect (Firefox will not drag without setData)', () => {
    open()
    const row = screen.getByText('Status').closest('[draggable]') as HTMLElement
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'uninitialized' }
    fireEvent.dragStart(row, { dataTransfer })
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'status')
    expect(dataTransfer.effectAllowed).toBe('move')
  })

  it('still reorders by native drag', () => {
    const { onChange } = open()
    const rows = ['Name', 'Status'].map((l) => screen.getByText(l).closest('[draggable]') as HTMLElement)
    fireEvent.dragStart(rows[1])
    fireEvent.dragOver(rows[0])
    fireEvent.drop(rows[0])
    expect(onChange).toHaveBeenCalledWith({ hidden: [], order: ['status', 'name'] })
  })
})

describe('ColumnControls — hidden count', () => {
  const renderWith = (hidden: string[]) => render(
    <ColumnControls columns={columns} value={{ hidden, order: [] }} onChange={() => {}} dense={false} onDenseChange={() => {}} />,
  )
  it('ignores a saved hidden id whose column is not available (stale Group pref shows no "(1 hidden)")', () => {
    renderWith(['client_group'])
    expect(screen.getByRole('button', { name: 'Columns' })).toBeInTheDocument()
  })
  it('still counts a saved hidden id whose column is available', () => {
    renderWith(['status', 'client_group'])
    expect(screen.getByRole('button', { name: 'Columns (1 hidden)' })).toBeInTheDocument()
  })
})
