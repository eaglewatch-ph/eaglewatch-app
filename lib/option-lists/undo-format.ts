import type { ChangeRow } from './types'

const records = (n: number) => (n === 1 ? '1 record' : `${n} records`)

export function undoMessage(o: { restored: number; skipped: number }): string {
  if (o.restored === 0 && o.skipped === 0) return 'Undone.'
  const head = `Undone — restored ${records(o.restored)}.`
  if (o.skipped === 0) return head
  return `${head} ${records(o.skipped)} ${o.skipped === 1 ? 'was' : 'were'} skipped because ${o.skipped === 1 ? 'it was' : 'they were'} edited since.`
}

export function describeChange(c: Pick<ChangeRow, 'action' | 'fromLabel' | 'toLabel' | 'undoOf'>): string {
  switch (c.action) {
    case 'rename': return `Renamed “${c.fromLabel}” to “${c.toLabel}”`
    case 'merge': return `Merged “${c.fromLabel}” into “${c.toLabel}”`
    case 'delete': return `Deleted “${c.fromLabel}”`
    case 'undo': return `Undid change #${c.undoOf}`
  }
}
