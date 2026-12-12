// The print stylesheet of one Assignment / Interview / OJT order. Shared by the single-AO controller and the
// one-window batch route, which renders it ONCE for N documents.
import { DDO_CSS } from '@/lib/ddo/print-css'

export const PRINT_CSS = `
        @page { size: A4 portrait; margin: 10mm; }
        html, body { background: white; }
        @media print {
          /* Isolation from the app chrome is the shared .print-root rule in
             app/globals.css; this is the order's own print geometry. */
          .print-root {
            max-width: 100% !important;
            margin: 0 !important; padding: 0 !important;
          }
          .print-root .toolbar { display: none !important; }
        }
        .print-root { font-family: Arial, Helvetica, sans-serif; color: black; }
        /* VOID watermark — a void (cancelled/withdrawn) order stays viewable for
           records but every copy + the DDO page is stamped so it can never be
           mistaken for an active order. print-color-adjust:exact forces the red
           tint to actually print (browsers strip colour from print by default). */
        .print-root .copy, .print-root .ddo { position: relative; }
        .print-root .void-stamp {
          position: absolute; top: 50%; left: 50%;
          transform: translate(-50%, -50%) rotate(-26deg);
          font-size: 60px; font-weight: 900; letter-spacing: .12em;
          color: rgba(220, 38, 38, 0.16);
          border: 4px solid rgba(220, 38, 38, 0.20);
          border-radius: 10px; padding: 6px 26px;
          white-space: nowrap; pointer-events: none; z-index: 10;
          -webkit-print-color-adjust: exact; print-color-adjust: exact;
        }
        .print-root .copy { padding: 6mm 4mm; border-bottom: 1px dashed #999; }
        .print-root .copy:last-child { border-bottom: none; }
        .print-root .copy:has(+ .ddo) { border-bottom: none; }
        .print-root .hdr { display: flex; align-items: center; justify-content: space-between; }
        .print-root .hdr-left { display: flex; align-items: center; gap: 8px; }
        .print-root .hdr-brand { font-size: 11px; font-weight: bold; }
        .print-root .hdr-brand-sub { font-size: 9px; color: #333; }
        .print-root .title { text-align: center; font-size: 16px; font-weight: bold; letter-spacing: .08em; margin-top: 4px; }
        .print-root .copy-label { text-align: right; font-size: 10px; color: #333; font-style: italic; }
        .print-root .ctl-line { text-align: right; font-size: 10px; margin-top: -2px; }
        .print-root .meta { display: grid; grid-template-columns: auto 1fr auto 1fr; gap: 2px 12px; font-size: 10px; margin-top: 6px; }
        .print-root .meta .lbl { font-weight: bold; color: #111; }
        .print-root .rpt-sup { border-top: 1px solid #111; border-bottom: 1px solid #111; padding: 3px 0; margin-top: 6px; text-align: center; font-size: 10px; }
        .print-root .rpt-on { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; border-bottom: 1px solid #111; padding: 3px 0; font-size: 10px; }
        .print-root .rpt-on .cell { display: flex; gap: 6px; }
        .print-root .rpt-on .cell .lbl { font-weight: bold; }
        .print-root .report-hdr { text-align: center; font-size: 10px; font-weight: bold; padding: 3px 0; border-bottom: 1px solid #111; }
        .print-root .sig-row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-top: 18px; }
        .print-root .sig { text-align: center; font-size: 10px; }
        .print-root .sig .name { font-weight: bold; border-top: 1px solid #111; padding-top: 2px; }
        .print-root .sig .sub { font-size: 9px; color: #333; }
        .print-root .sig .lbl-top { font-size: 10px; margin-bottom: 4px; }
        .print-root .sig .sig-img-wrap { height: 36px; display: flex; align-items: flex-end; justify-content: center; margin-bottom: 2px; }
        .print-root .sig .sig-img-wrap.empty { height: 36px; }
        .print-root .sig .sig-img { max-height: 36px; max-width: 140px; }
        .print-root .reminder { margin-top: 10px; font-size: 9px; border-top: 1px dashed #999; padding-top: 4px; }
        .print-root .reminder .title { font-size: 10px; font-weight: bold; text-align: left; letter-spacing: 0; }
        .print-root .reminder .sample { font-style: italic; color: #222; }
        .print-root .footer { margin-top: 6px; font-size: 8.5px; color: #333; white-space: pre-wrap; }
        .print-root .footer-title { font-weight: bold; font-size: 9px; color: #111; }
        ${DDO_CSS}
        @media screen { .print-root { max-width: 820px; margin: 0 auto; padding: 20px; background: #f6f6f6; } .print-root .toolbar { margin-bottom: 12px; } .print-root .copy { background: white; border: 1px solid #ddd; border-radius: 4px; margin-bottom: 16px; } }
      `
