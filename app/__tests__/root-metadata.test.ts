// iOS Safari / WKWebView "data detectors" can turn phone numbers, dates and
// addresses in server HTML into <a> links before React hydrates — a #418
// mismatch. Defensive opt-out (the measured EWIAPP-2B iPhone cause was the
// WebKit "… at …" date+time format, fixed by the PR after this one). The root metadata must
// opt out of all four.
import { describe, expect, it, vi } from "vitest"
vi.mock("next/font/google", () => ({ Geist: () => ({ variable: "a" }), Geist_Mono: () => ({ variable: "b" }) }))
// layout.tsx side-effect-imports globals.css; the node project has no PostCSS/Tailwind pipeline.
vi.mock("../globals.css", () => ({}))
import { metadata } from "../layout"

describe("root metadata", () => {
  it("disables every iOS data detector", () => {
    expect(metadata.formatDetection).toEqual({ telephone: false, date: false, address: false, email: false })
  })
  it("keeps the translate opt-out", () => {
    expect(metadata.other).toMatchObject({ google: "notranslate" })
  })
})
