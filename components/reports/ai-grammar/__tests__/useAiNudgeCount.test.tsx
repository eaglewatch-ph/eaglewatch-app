import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ReportTextProvider, useReportText } from '../ReportTextProvider'
import { useAiNudgeCount, useAiNudgeFields } from '../useAiNudgeCount'

const wrapper = ({ children }: { children: ReactNode }) => (
  <ReportTextProvider initialRev={1} initialValues={{ what_text: 'a' }}>{children}</ReportTextProvider>
)
const useBoth = (hint: boolean) => ({ nudge: useAiNudgeCount(hint), fields: useAiNudgeFields(hint), provider: useReportText()! })

describe('useAiNudgeCount (3a Codex C2)', () => {
  it('hint on: the provider count is what the nudge shows', async () => {
    const { result } = renderHook(() => useBoth(true), { wrapper })
    await act(async () => { result.current.provider.setPendingCount(2) })
    expect(result.current.nudge).toBe(2)
  })
  it('hint off: 0 even while the provider still holds a count', async () => {
    const { result } = renderHook(({ hint }) => useBoth(hint), { wrapper, initialProps: { hint: false } })
    await act(async () => { result.current.provider.setPendingCount(2) })   // a late reply lands while the panel is gone
    expect(result.current.nudge).toBe(0)
  })
  it('hint true -> false resets the provider count, so a later re-enable never flashes the old number', async () => {
    const { result, rerender } = renderHook(({ hint }) => useBoth(hint), { wrapper, initialProps: { hint: true } })
    await act(async () => { result.current.provider.setPendingCount(2) })
    expect(result.current.nudge).toBe(2)
    rerender({ hint: false })
    expect(result.current.nudge).toBe(0)
    expect(result.current.provider.pendingCount).toBe(0)
    rerender({ hint: true })
    expect(result.current.nudge).toBe(0)                     // not the stale 2
  })
  // MUTATION: drop the hint gate / the reset from useAiNudgeFields -> red.
  it('hint on: the nudge fields are the provider fields; hint off: [] and the provider list is reset with the count', async () => {
    const { result, rerender } = renderHook(({ hint }) => useBoth(hint), { wrapper, initialProps: { hint: true } })
    await act(async () => { result.current.provider.setPendingCount(2); result.current.provider.setPendingFields(['what_text', 'how_text']) })
    expect(result.current.fields).toEqual(['what_text', 'how_text'])
    rerender({ hint: false })
    expect(result.current.fields).toEqual([])
    expect(result.current.provider.pendingFields).toEqual([])
    rerender({ hint: true })
    expect(result.current.fields).toEqual([])                   // not the stale list
  })
  it('hint off: [] even while the provider still holds fields (a late publish after the panel went)', async () => {
    const { result } = renderHook(({ hint }) => useBoth(hint), { wrapper, initialProps: { hint: false } })
    await act(async () => { result.current.provider.setPendingFields(['what_text']) })
    expect(result.current.fields).toEqual([])
  })
  it('works without a provider (0, [])', () => {
    const { result } = renderHook(() => ({ n: useAiNudgeCount(true), f: useAiNudgeFields(true) }))
    expect(result.current.n).toBe(0)
    expect(result.current.f).toEqual([])
  })
})
