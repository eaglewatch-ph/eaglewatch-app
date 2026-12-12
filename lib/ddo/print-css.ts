// DDO print styling, shared by the AO page-2 (PrintView) and the standalone
// bulk DDO print page so the two never diverge.

/** The DDO-specific style rules (`.print-root .ddo ...`). */
export const DDO_CSS = `
  .print-root .ddo { page-break-before: always; padding: 6mm 4mm; font-size: 10px; }
  .print-root .ddo .ddo-banner { width: 100%; height: auto; display: block; }
  .print-root .ddo .ddo-email { text-align: center; font-size: 9px; color: #333; margin-top: 1px; margin-bottom: 2px; }
  .print-root .ddo .ddo-title { text-align: center; font-size: 14px; font-weight: bold; letter-spacing: .04em; margin-top: 6px; }
  .print-root .ddo .ddo-norow { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-top: 6px; font-size: 11px; }
  .print-root .ddo .ddo-norow > div { font-weight: bold; }
  .print-root .ddo .ddo-norow .lbl { font-weight: bold; }
  .print-root .ddo .ddo-sec { margin-top: 6px; }
  .print-root .ddo .ddo-sec .lbl { font-weight: bold; }
  .print-root .ddo table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 9px; }
  .print-root .ddo th, .print-root .ddo td { border: 1px solid #111; padding: 3px 4px; text-align: center; }
  .print-root .ddo .instr { margin-top: 8px; font-size: 9px; }
  .print-root .ddo .instr > div { margin-top: 3px; }
  .print-root .ddo .remark-quote { margin-top: 8px; font-size: 9px; font-weight: bold; text-align: center; }
  .print-root .ddo .ddo-sign-row { display: grid; grid-template-columns: 1fr 1fr; gap: 22px 28px; margin-top: 22px; }
  .print-root .ddo .ddo-sign { text-align: center; }
  .print-root .ddo .ddo-sign .sig-img-wrap { height: 36px; display: flex; align-items: flex-end; justify-content: center; }
  .print-root .ddo .ddo-sign .sig-img { max-height: 36px; max-width: 160px; }
  /* Operations Manager's signature scans small — render a bit larger; bottom-aligned so the baseline still sits on the name line. */
  .print-root .ddo .ddo-sign .sig-img.sig-img-lg { max-height: 44px; max-width: 175px; }
  .print-root .ddo .ddo-sign .name { font-weight: bold; border-top: 1px solid #111; padding-top: 2px; margin-top: 2px; }
  .print-root .ddo .ddo-sign .sub { font-size: 9px; color: #333; }
  .print-root .ddo .ddo-sign .sopn { font-size: 8px; color: #555; }
  .print-root .ddo .ddo-pagefoot { margin-top: 12px; text-align: right; font-size: 9px; color: #444; }
  @media screen { .print-root .ddo { background: white; border: 1px solid #ddd; border-radius: 4px; margin-bottom: 16px; } }
`

/** Base styles a STANDALONE DDO print page needs (the bulk route): the
 *  print-only visibility trick, @page, and the voided banner. The AO page
 *  already carries its own equivalents for its markup. */
export const DDO_BULK_BASE_CSS = `
  @page { size: A4 portrait; margin: 10mm; }
  html, body { background: white; }
  @media print {
    /* Isolation from the app chrome is the shared .print-root rule in
       app/globals.css; this is the DDO's own print geometry. */
    .print-root { max-width: 100% !important; margin: 0 !important; padding: 0 !important; }
    .print-root .toolbar { display: none !important; }
  }
  .print-root { font-family: Arial, Helvetica, sans-serif; color: black; }
  .print-root .ddo-voided-banner { color: #b91c1c; font-weight: bold; text-align: center; font-size: 18px; letter-spacing: .3em; padding: 8px; border: 2px solid #b91c1c; margin-bottom: 8px; }
  /* Void watermark stamped on each DDO page (matches the AO print). */
  .print-root .ddo { position: relative; }
  .print-root .void-stamp { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-26deg); font-size: 60px; font-weight: 900; letter-spacing: .12em; color: rgba(220, 38, 38, 0.16); border: 4px solid rgba(220, 38, 38, 0.20); border-radius: 10px; padding: 6px 26px; white-space: nowrap; pointer-events: none; z-index: 10; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @media screen { .print-root { max-width: 820px; margin: 0 auto; padding: 20px; background: #f6f6f6; } .print-root .toolbar { margin-bottom: 12px; } }
`
