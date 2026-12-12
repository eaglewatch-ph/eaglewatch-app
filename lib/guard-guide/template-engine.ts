/**
 * Template engine for the guard guide's text formats.
 *
 * A template is plain text, written exactly as the guard should send it.
 * Fill-in fields are detected from the text, so HR can edit a format in one
 * place and the fill-in form updates by itself:
 *
 *   Line ending in ":"      "Guard Name:"           -> field, value goes after the colon
 *   Line ending in "–"      "  Total Regular –"     -> field, value goes after the dash
 *   [Hint] anywhere         "SG [Surname] arrived"  -> field, value replaces the token
 *   [Label: A|B|C]          "[Shift: DS|NS]"        -> choice, one of A / B / C
 *   Anything else                                   -> fixed text, copied as-is
 *
 * Pure functions only: no DOM, no React. Safe to use on the server or in tests.
 */

// Values come from ./contacts only; guard-guide.ts is imported as types so the
// supervisor-only sections never reach the client bundle (see __tests__/imports.test.ts).
import { formatShortDatePHT, phtDateOf, phtNowLocal } from "@/lib/datetime/pht";
import type { Contact, ContactId, Phone } from "./contacts";
import type { Recipient } from "./guard-guide";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AutofillKey = "fullName" | "surname" | "detachment" | "contactNo" | "today" | "nowTime" | "prefix";

export interface Field {
  /** Stable within one template: "l<line>-<n>" */
  id: string;
  /** Shown above the input */
  label: string;
  /** For choice fields */
  options?: readonly string[];
  /** Pre-filled from the guard's profile or the clock */
  autofill?: AutofillKey;
  /** How the field reads in the blank template, e.g. "[Surname]" */
  blank: string;
}

type Segment = { kind: "text"; text: string } | { kind: "field"; field: Field; trailing: boolean };

export interface ParsedTemplate {
  lines: readonly (readonly Segment[])[];
  fields: readonly Field[];
}

/** What the app knows about the signed-in user. Everything is optional. */
export interface GuardProfile {
  fullName?: string;
  surname?: string;
  detachment?: string;
  contactNo?: string;
  /** "SG" / "LG", derived on the server from the viewer's own gender; the raw gender never reaches the client */
  prefix?: "SG" | "LG";
  supervisor?: { name: string; e164: string };
  sic?: { name: string; e164: string };
}

export type Values = Readonly<Record<string, string>>;

// ---------------------------------------------------------------------------
// Autofill
// ---------------------------------------------------------------------------

/** Field labels (lower-case) that can be pre-filled. Everything stays editable. */
const AUTOFILL_BY_LABEL: Readonly<Record<string, AutofillKey>> = {
  "full name": "fullName",
  "guard name": "fullName",
  "pangalan ng gwardiya": "fullName",
  "supervisor name": "fullName",
  "officer": "fullName",
  "supervisor / sic": "fullName",
  "reported by": "fullName",
  "surname": "surname",
  "detachment": "detachment",
  "unit": "detachment",
  "contact no.": "contactNo",
  "date": "today",
  "time": "nowTime",
};

export function autofillValue(key: AutofillKey, profile: GuardProfile, now: Date): string {
  switch (key) {
    case "fullName":
      return profile.fullName ?? "";
    case "surname":
      return profile.surname ?? "";
    case "detachment":
      return profile.detachment ?? "";
    case "contactNo":
      return profile.contactNo ?? "";
    case "prefix":
      return profile.prefix ?? "";
    case "today":
      // e.g. "Nov 6, 2026": the Philippine date, whatever the phone's timezone
      return formatShortDatePHT(phtDateOf(now.toISOString()), { year: true });
    case "nowTime":
      // Military time without the H, e.g. "0705" (templates add the H)
      // Philippine time, whatever the phone's timezone
      return phtNowLocal(now.getTime()).slice(11, 16).replace(":", "");
  }
}

/** Initial form values for a template: autofilled where possible, else empty. */
export function initialValues(parsed: ParsedTemplate, profile: GuardProfile, now: Date): Values {
  const out: Record<string, string> = {};
  for (const f of parsed.fields) {
    const v = f.autofill ? autofillValue(f.autofill, profile, now) : "";
    // A choice is only ever pre-selected with one of its own options.
    out[f.id] = f.options && !f.options.includes(v) ? "" : v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parsing and rendering
// ---------------------------------------------------------------------------

const TOKEN = /\[([^\]]+)\]/g;
const TRAILING = /^(.*\S)\s*(:|–)\s*$/;

function cleanLabel(raw: string): string {
  let label = raw.trim();
  // "1) Texted 5 W's ... — Time texted Supervisor" -> "Time texted Supervisor"
  // (the plain " - " is what the ASCII-only SMS bodies use)
  const dash = Math.max(label.lastIndexOf(" — "), label.lastIndexOf(" - "));
  if (dash >= 0) label = label.slice(dash + 3);
  // Drop list numbering: "1. Unit", "D. Violation Observed", "2) Called"
  label = label.replace(/^(\d+[.)]|[A-E][.)])\s+/, "");
  return label.trim();
}

function makeField(id: string, label: string, blank: string, options?: string[]): Field {
  const autofill = options ? undefined : AUTOFILL_BY_LABEL[label.toLowerCase()];
  return { id, label, blank, ...(options ? { options } : {}), ...(autofill ? { autofill } : {}) };
}

export function parseTemplate(body: string): ParsedTemplate {
  const fields: Field[] = [];
  const lines = body.split("\n").map((line, li): Segment[] => {
    const tokens = [...line.matchAll(TOKEN)];

    // Inline tokens: [Hint] or [Label: A|B]
    if (tokens.length > 0) {
      const segs: Segment[] = [];
      let last = 0;
      tokens.forEach((m, ti) => {
        const start = m.index ?? 0;
        if (start > last) segs.push({ kind: "text", text: line.slice(last, start) });
        const inner = m[1];
        let field: Field;
        if (inner.includes("|")) {
          const colon = inner.indexOf(":");
          const label = colon >= 0 ? inner.slice(0, colon).trim() : "Choose";
          const options = (colon >= 0 ? inner.slice(colon + 1) : inner).split("|").map((o) => o.trim());
          field = makeField(`l${li}-${ti}`, label, `[${options.join(" / ")}]`, options);
        } else {
          field = makeField(`l${li}-${ti}`, inner.trim(), m[0]);
        }
        fields.push(field);
        segs.push({ kind: "field", field, trailing: false });
        last = start + m[0].length;
      });
      if (last < line.length) segs.push({ kind: "text", text: line.slice(last) });
      // "[Prefix: SG|LG] [Surname]": the prefix belongs to the person the name is filled in for. It follows the viewer's own
      // gender only when that name is autofilled too; a line naming somebody else ("[Surname, First name]") gets no default.
      const lineFields = segs.flatMap((s) => (s.kind === "field" ? [s.field] : []));
      const namesViewer = lineFields.some((f) => f.autofill === "fullName" || f.autofill === "surname");
      if (namesViewer) {
        for (const f of lineFields) {
          if (f.options && f.label.toLowerCase() === "prefix") f.autofill = "prefix";
        }
      }
      return segs;
    }

    // "Label:" or "Label –" at the end of the line
    const t = line.match(TRAILING);
    if (t) {
      const field = makeField(`l${li}-0`, cleanLabel(t[1]), "");
      fields.push(field);
      return [
        { kind: "text", text: line.trimEnd() },
        { kind: "field", field, trailing: true },
      ];
    }

    return [{ kind: "text", text: line }];
  });
  return { lines, fields };
}

/** The template as guards copy it blank, with choices shown as "[A / B]". */
export function renderBlank(parsed: ParsedTemplate): string {
  return parsed.lines
    .map((segs) => segs.map((s) => (s.kind === "text" ? s.text : s.field.blank)).join(""))
    .join("\n");
}

/** The finished message. Empty inline fields keep their [Hint] so guards notice. */
export function renderFilled(parsed: ParsedTemplate, values: Values): string {
  return parsed.lines
    .map((segs) =>
      segs
        .map((s, i) => {
          if (s.kind === "text") return s.text;
          const v = (values[s.field.id] ?? "").trim();
          if (s.trailing) return v ? ` ${v}` : "";
          // "[Time]H" + a typed "0700H" would read "0700HH": the template adds the H.
          const next = segs[i + 1];
          const hFollows = next?.kind === "text" && /^[Hh]/.test(next.text);
          return (hFollows && /^\d{3,4}\s*[Hh]$/.test(v) ? v.replace(/\s*[Hh]$/, "") : v) || s.field.blank;
        })
        .join(""),
    )
    .join("\n");
}

/** What kind of input a fill-in field needs. */
export type FieldInputKind = "text" | "textarea" | "numeric";

const TEXTAREA_LABELS: ReadonlySet<string> = new Set([
  "why",
  "what",
  "reason",
  "other details",
  "how you are today",
  "violation observed",
  "supervisor recommendation",
]);

/**
 * Long answers get a two-line box and digits-only fields get the number
 * keypad: the inline [Time] token, head counts ("Total Regular") and the
 * contact number. Every other field can carry letters (an H, a date, "34 min",
 * "To follow", a cost with decimals), so it keeps the letter keyboard.
 */
export function fieldInputKind(label: string): FieldInputKind {
  const l = label.trim().toLowerCase().replace(/[:?.]+$/, "");
  if (TEXTAREA_LABELS.has(l)) return "textarea";
  if (l === "time" || l.startsWith("contact no")) return "numeric";
  if (l.startsWith("total") && !/\b(cost|time)\b/.test(l)) return "numeric";
  if (l.startsWith("no. of") && !l.includes("hours")) return "numeric";
  return "text";
}

/** Fields still empty, for a gentle "3 fields left" hint. */
export function emptyFields(parsed: ParsedTemplate, values: Values): Field[] {
  return parsed.fields.filter((f) => !(values[f.id] ?? "").trim());
}

// ---------------------------------------------------------------------------
// Recipients and links
// ---------------------------------------------------------------------------

export interface ResolvedRecipient {
  label: string;
  /** Missing when the guard's supervisor/SIC isn't known yet */
  phone?: Phone;
}

/**
 * `directory` is the contact entries to look a recipient up in: the saved copy's own (offline) or the bundled CONTACTS the online
 * page passes in. This module never imports the bundled directory itself, so the public offline reader stays free of it
 * (lib/guard-guide/__tests__/imports.test.ts); a contact id missing from `directory` resolves to its bare id, with no phone.
 */
export function resolveRecipient(r: Recipient, profile: GuardProfile, directory: readonly Contact[] = []): ResolvedRecipient {
  if (r === "supervisor" || r === "sic") {
    const p = profile[r];
    const label = r === "supervisor" ? "Supervisor" : "SIC";
    return p ? { label: `${label} (${p.name})`, phone: { display: formatPH(p.e164), e164: p.e164 } } : { label };
  }
  const c = directory.find((x) => x.id === (r as ContactId));
  return c ? { label: c.name, phone: c.phones[0] } : { label: r };
}

/** "+639001234567" -> "0900 123 4567" (anything else is returned as-is) */
export function formatPH(e164: string): string {
  const m = e164.match(/^\+63(\d{3})(\d{3})(\d{4})$/);
  return m ? `0${m[1]} ${m[2]} ${m[3]}` : e164;
}

/**
 * sms: link with the message pre-filled.
 * iOS and macOS expect "&body=", Android expects "?body=".
 */
export function smsHref(e164: string, body: string, userAgent = ""): string {
  const apple = /iPhone|iPad|iPod|Macintosh/.test(userAgent);
  return `sms:${e164}${apple ? "&" : "?"}body=${encodeURIComponent(body)}`;
}
