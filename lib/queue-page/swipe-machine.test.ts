import { describe, it, expect } from 'vitest'
import {
  resolveAxisLock,
  clampOffset,
  snapTarget,
  revealWidth,
  SWIPE_BTN_WIDTH,
  SWIPE_LOCK_THRESHOLD,
  SWIPE_SNAP_RATIO,
} from './swipe-machine'

describe('revealWidth', () => {
  it('multiplies button count by the fixed width; floors at 0', () => {
    expect(revealWidth(1)).toBe(SWIPE_BTN_WIDTH)
    expect(revealWidth(2)).toBe(SWIPE_BTN_WIDTH * 2)
    expect(revealWidth(0)).toBe(0)
    expect(revealWidth(-3)).toBe(0)
  })
})

describe('resolveAxisLock', () => {
  it('returns null until movement passes the lock threshold', () => {
    expect(resolveAxisLock(5, 3)).toBeNull()
    expect(resolveAxisLock(SWIPE_LOCK_THRESHOLD, SWIPE_LOCK_THRESHOLD)).toBeNull() // boundary: not past
  })
  it('locks horizontal when |dx| dominates past threshold', () => {
    expect(resolveAxisLock(-20, 4)).toBe('horizontal')
  })
  it('locks vertical when |dy| dominates past threshold (scroll wins)', () => {
    expect(resolveAxisLock(-4, 20)).toBe('vertical')
  })
})

describe('clampOffset', () => {
  const w = revealWidth(2) // 160
  it('pins a right-drag (positive proposed) at 0 = closed', () => {
    expect(clampOffset(40, w)).toBe(0)
  })
  it('clamps an over-left drag at -width', () => {
    expect(clampOffset(-500, w)).toBe(-w)
  })
  it('passes an in-range offset through unchanged', () => {
    expect(clampOffset(-50, w)).toBe(-50)
  })
})

describe('snapTarget', () => {
  const w = revealWidth(2) // 160; ratio 0.4 → threshold 64
  it('snaps closed below the snap ratio', () => {
    expect(snapTarget(-40, w)).toBe('closed')
  })
  it('snaps open at/above the snap ratio', () => {
    expect(snapTarget(-(w * SWIPE_SNAP_RATIO), w)).toBe('open')
    expect(snapTarget(-160, w)).toBe('open')
  })
  it('is always closed when there are no actions to reveal', () => {
    expect(snapTarget(-50, revealWidth(0))).toBe('closed')
  })
})
