/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  DENSITY_NOTCHES, DEFAULT_DENSITY_INDEX, DENSITY_STORAGE_KEY,
  parseDensityIndex, clampDensityIndex, readStoredDensity, writeStoredDensity,
} from './density'

describe('DENSITY_NOTCHES', () => {
  it('is the owner-locked 5-notch scale, chunkiest → clustering off', () => {
    expect(DENSITY_NOTCHES.map((n) => n.key)).toEqual(['grouped', 'balanced', 'dense', 'denser', 'all'])
    expect(DENSITY_NOTCHES.map((n) => n.maxClusterRadius)).toEqual([80, 50, 30, 15, 1])
  })
  it('defaults to Dense (30px)', () => {
    expect(DENSITY_NOTCHES[DEFAULT_DENSITY_INDEX].key).toBe('dense')
  })
  it('clustered notches uncluster at city zoom 13; All pins unclusters everywhere', () => {
    for (const n of DENSITY_NOTCHES.slice(0, 4)) expect(n.disableClusteringAtZoom).toBe(13)
    expect(DENSITY_NOTCHES[4].disableClusteringAtZoom).toBe(1)
  })
})

describe('parseDensityIndex', () => {
  it('maps a stored notch key to its index', () => {
    expect(parseDensityIndex('grouped')).toBe(0)
    expect(parseDensityIndex('all')).toBe(4)
  })
  it('falls back to the default on null / empty / unknown values', () => {
    expect(parseDensityIndex(null)).toBe(DEFAULT_DENSITY_INDEX)
    expect(parseDensityIndex('')).toBe(DEFAULT_DENSITY_INDEX)
    expect(parseDensityIndex('2')).toBe(DEFAULT_DENSITY_INDEX) // numeric form is never persisted — treat as garbage
    expect(parseDensityIndex('garbage')).toBe(DEFAULT_DENSITY_INDEX)
  })
})

describe('clampDensityIndex', () => {
  it('clamps out-of-range and rejects non-integers', () => {
    expect(clampDensityIndex(-1)).toBe(0)
    expect(clampDensityIndex(99)).toBe(4)
    expect(clampDensityIndex(3)).toBe(3)
    expect(clampDensityIndex(1.5)).toBe(DEFAULT_DENSITY_INDEX)
    expect(clampDensityIndex(NaN)).toBe(DEFAULT_DENSITY_INDEX)
  })
})

describe('localStorage round-trip (jsdom)', () => {
  beforeEach(() => localStorage.clear())
  it('writes the notch KEY (stable across reorders) and reads it back', () => {
    writeStoredDensity(0)
    expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe('grouped')
    expect(readStoredDensity()).toBe(0)
  })
  it('survives garbage in storage', () => {
    localStorage.setItem(DENSITY_STORAGE_KEY, 'bogus')
    expect(readStoredDensity()).toBe(DEFAULT_DENSITY_INDEX)
  })
  it('clamps out-of-range writes to a valid key (the write-side guard)', () => {
    writeStoredDensity(99)
    expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe('all') // integer 99 clamps to the last notch
    writeStoredDensity(NaN)
    expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe('dense') // non-integer falls back to the default
  })
})
