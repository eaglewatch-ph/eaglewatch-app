import { describe, it, expect } from 'vitest'
import { decideAlertAction } from './dedup'

describe('decideAlertAction', () => {
  it('ok→ok: nothing', () => {
    expect(decideAlertAction('ok', 'ok')).toEqual({ action: 'none', newState: 'ok' })
  })
  it('ok→stale: fire', () => {
    expect(decideAlertAction('ok', 'stale')).toEqual({ action: 'fire', newState: 'stale' })
  })
  it('ok→failing: fire', () => {
    expect(decideAlertAction('ok', 'failing')).toEqual({ action: 'fire', newState: 'failing' })
  })
  it('stale→stale: silent (ongoing episode)', () => {
    expect(decideAlertAction('stale', 'stale')).toEqual({ action: 'none', newState: 'stale' })
  })
  it('stale→ok: clear', () => {
    expect(decideAlertAction('stale', 'ok')).toEqual({ action: 'clear', newState: 'ok' })
  })
  it('stale→failing: re-fire (mode change)', () => {
    expect(decideAlertAction('stale', 'failing')).toEqual({ action: 'fire', newState: 'failing' })
  })
  it('failing→ok: clear', () => {
    expect(decideAlertAction('failing', 'ok')).toEqual({ action: 'clear', newState: 'ok' })
  })
  it('failing→stale: re-fire (mode change)', () => {
    expect(decideAlertAction('failing', 'stale')).toEqual({ action: 'fire', newState: 'stale' })
  })
  it('failing→failing: silent (ongoing episode)', () => {
    expect(decideAlertAction('failing', 'failing')).toEqual({ action: 'none', newState: 'failing' })
  })
  it('ok→missing: fire', () => {
    expect(decideAlertAction('ok', 'missing')).toEqual({ action: 'fire', newState: 'missing' })
  })
  it('missing→missing: silent (ongoing episode)', () => {
    expect(decideAlertAction('missing', 'missing')).toEqual({ action: 'none', newState: 'missing' })
  })
  it('missing→ok: clear', () => {
    expect(decideAlertAction('missing', 'ok')).toEqual({ action: 'clear', newState: 'ok' })
  })
  it('missing→stale: re-fire (mode change)', () => {
    expect(decideAlertAction('missing', 'stale')).toEqual({ action: 'fire', newState: 'stale' })
  })
  it('stale→missing: re-fire (mode change)', () => {
    expect(decideAlertAction('stale', 'missing')).toEqual({ action: 'fire', newState: 'missing' })
  })
  // Issue #82: the reading that proves the failure was unreadable this pass, so "ok" proves nothing.
  it('failing→ok with an unreadable cause: HOLD (no false "recovered"), the episode stays failing', () => {
    expect(decideAlertAction('failing', 'ok', { unreadable: true })).toEqual({ action: 'none', newState: 'failing' })
    expect(decideAlertAction('stale', 'ok', { unreadable: true })).toEqual({ action: 'none', newState: 'stale' })
    expect(decideAlertAction('missing', 'ok', { unreadable: true })).toEqual({ action: 'none', newState: 'missing' })
  })
  it('ok→ok with an unreadable cause: nothing, never a new alert', () => {
    expect(decideAlertAction('ok', 'ok', { unreadable: true })).toEqual({ action: 'none', newState: 'ok' })
  })
  it('failing→ok with a readable cause still clears', () => {
    expect(decideAlertAction('failing', 'ok', { unreadable: false })).toEqual({ action: 'clear', newState: 'ok' })
  })
})
